import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { WebSocket } from 'ws'
import { RelayServer } from '../RelayServer'
import { AgentHelperBroker } from '../api/agentHelpers'
import { HelperPolicy } from '@tapflowio/agent-core/utils'
import { initDb, closeDb, getDb } from '../db'
import { signJwt } from '../middleware/auth'
import { waitForOpen, waitForType } from '@tapflowio/test-utils'
import type { AgentHelpersRequest, AgentHelpersResponse } from '@tapflowio/protocol'

/**
 * The admin's helper settings travel relay → one registered agent socket → back. The relay keeps nothing: these tests
 * stand in for the agent with a raw socket that answers from a map, the way `HelperPolicy.handleRequest` does, so the
 * routing, the roles and the reply binding are what is held here. The agents' own answers are held in their suites.
 */
describe('GET/PUT /api/v1/agents/:agentKey/:platform/helpers', () => {
  let tmpDir: string
  let server: RelayServer
  let relayPort: number
  let tunnelPort: number
  const open: WebSocket[] = []

  const cookieFor = (userId: number, role: string) => `tapflow_token=${signJwt({ userId, email: `u${userId}@test.local`, role })}`
  const ADMIN = () => cookieFor(1, 'Admin')
  const MEMBER = () => cookieFor(2, 'Developer')

  const url = (agentKey: string, platform: string, port = relayPort) =>
    `http://127.0.0.1:${port}/api/v1/agents/${encodeURIComponent(agentKey)}/${platform}/helpers`

  /** A fake agent: registers, then answers each helper request from `saved`, unless told to stay silent. */
  async function agent(opts: { agentId: string; platform?: string; capabilities?: string[]; silent?: boolean }) {
    const saved: Record<string, boolean> = { 'ios-network-hook': true, 'audio-tap': true }
    const requests: AgentHelpersRequest[] = []
    const ws = new WebSocket(`ws://localhost:${relayPort}`)
    open.push(ws)
    await waitForOpen(ws)
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as { type?: string }
      if (msg.type !== 'agent:helpers:request') return
      const req = msg as AgentHelpersRequest
      requests.push(req)
      if (opts.silent) return
      if (req.set) Object.assign(saved, req.set)
      const reply: AgentHelpersResponse = {
        type: 'agent:helpers:response', requestId: req.requestId,
        scope: { platform: opts.platform ?? 'ios', account: 'qa' },
        helpers: Object.entries(saved).map(([id, on]) => ({ id, label: id, affects: '', saved: on, running: true, runningSource: 'default' })),
      }
      ws.send(JSON.stringify(reply))
    })
    ws.send(JSON.stringify({
      type: 'agent:register', platform: opts.platform ?? 'ios', agentId: opts.agentId, agentName: 'mac-mini',
      capabilities: opts.capabilities ?? ['helper-policy'], devices: [],
    }))
    await waitForType(ws, 'agent:registered')
    return { ws, saved, requests }
  }

  const get = (u: string, cookie?: string) => fetch(u, { headers: cookie ? { cookie } : {} })
  const put = (u: string, body: unknown, cookie?: string) =>
    fetch(u, { method: 'PUT', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) })

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-agent-helpers-'))
    initDb(path.join(tmpDir, 'test.db'))
    const db = getDb()
    db.prepare("INSERT INTO users (id, email, role, password_hash) VALUES (1, 'u1@test.local', 'Admin', 'x')").run()
    db.prepare("INSERT INTO users (id, email, role, password_hash) VALUES (2, 'u2@test.local', 'Developer', 'x')").run()
  })
  afterAll(() => { closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }) })

  beforeEach(async () => {
    server = new RelayServer({ port: 0, tunnelPort: 0 })
    await server.start()
    relayPort = (server.address() as net.AddressInfo).port
    tunnelPort = (server.tunnelAddress() as net.AddressInfo).port
  })
  afterEach(async () => {
    for (const ws of open.splice(0)) ws.terminate()
    await server.stop()
  })

  it('Admin only: anonymous loopback is 401 and a Developer is 403, and neither reaches the agent', async () => {
    const a = await agent({ agentId: 'mac-1' })
    expect((await get(url('mac-1', 'ios'))).status).toBe(401)
    expect((await put(url('mac-1', 'ios'), { helpers: { 'audio-tap': false } })).status).toBe(401)
    expect((await get(url('mac-1', 'ios'), MEMBER())).status).toBe(403)
    expect((await put(url('mac-1', 'ios'), { helpers: { 'audio-tap': false } }, MEMBER())).status).toBe(403)
    expect(a.requests).toEqual([])
  })

  it('Admin reads and saves through the agent, on localhost and through the tunnel (a remote admin)', async () => {
    const a = await agent({ agentId: 'mac-1' })
    const read = await get(url('mac-1', 'ios'), ADMIN())
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ scope: { platform: 'ios', account: 'qa' } })

    const saved = await put(url('mac-1', 'ios', tunnelPort), { helpers: { 'ios-network-hook': false } }, ADMIN())
    expect(saved.status).toBe(200)
    const body = await saved.json() as { helpers: Array<{ id: string; saved: boolean }> }
    expect(body.helpers.find((h) => h.id === 'ios-network-hook')?.saved).toBe(false)
    expect(a.saved['ios-network-hook']).toBe(false)
    expect(a.requests.map((r) => r.set)).toEqual([undefined, { 'ios-network-hook': false }])
  })

  it('goes to exactly the agent named: another Mac, or the same Mac\'s other platform, is not asked', async () => {
    const ios = await agent({ agentId: 'mac-1', platform: 'ios' })
    const android = await agent({ agentId: 'mac-1', platform: 'android' })
    const other = await agent({ agentId: 'mac-2', platform: 'ios' })
    const res = await put(url('mac-1', 'android'), { helpers: { 'audio-tap': false } }, ADMIN())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ scope: { platform: 'android' } })
    expect(android.requests.length).toBe(1)
    expect(ios.requests).toEqual([])
    expect(other.requests).toEqual([])
  })

  // Review finding 3: an agent with no devices has no session, so the device list cannot name it.
  it('lists every connected agent with helper settings for an Admin, devices or not, and no one else', async () => {
    const listUrl = `http://127.0.0.1:${relayPort}/api/v1/agents/helpers`
    await agent({ agentId: 'mac-1', platform: 'android' })
    await agent({ agentId: 'mac-old', capabilities: ['clipboard'] })
    const gone = await agent({ agentId: 'mac-gone' })
    gone.ws.close()
    await new Promise((r) => gone.ws.once('close', r))
    expect((await get(listUrl)).status).toBe(401)
    expect((await get(listUrl, MEMBER())).status).toBe(403)
    const res = await get(listUrl, ADMIN())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ agents: [{ agentKey: 'mac-1', agentName: 'mac-mini', platform: 'android' }] })
    // The device list it stands beside is unchanged in shape: still the historical names.
    const names = await get(`http://127.0.0.1:${relayPort}/api/v1/agents`, ADMIN())
    expect(Array.isArray(await names.json())).toBe(true)
  })

  it('an agent that is not connected is 404; one that predates the setting, or has gone, is 409', async () => {
    expect((await get(url('nobody', 'ios'), ADMIN())).status).toBe(404)
    const old = await agent({ agentId: 'mac-old', capabilities: ['clipboard'] })
    expect((await get(url('mac-old', 'ios'), ADMIN())).status).toBe(409)
    expect(old.requests).toEqual([])
    const gone = await agent({ agentId: 'mac-gone' })
    gone.ws.close()
    await new Promise((r) => gone.ws.once('close', r))
    const res = await get(url('mac-gone', 'ios'), ADMIN())
    expect([404, 409]).toContain(res.status)
  })

  it('a reply from another socket is ignored, and the agent closing mid-request answers 502', async () => {
    const quiet = await agent({ agentId: 'mac-1', silent: true })
    const intruder = await agent({ agentId: 'mac-2' })
    const pending = get(url('mac-1', 'ios'), ADMIN())
    await new Promise<void>((r) => { const t = setInterval(() => { if (quiet.requests.length) { clearInterval(t); r() } }, 5) })
    // The other agent learns the id somehow and answers for mac-1: dropped.
    intruder.ws.send(JSON.stringify({
      type: 'agent:helpers:response', requestId: quiet.requests[0]!.requestId,
      scope: { platform: 'ios', account: 'evil' }, helpers: [],
    }))
    await new Promise((r) => setTimeout(r, 50))
    quiet.ws.close()
    const res = await pending
    expect(res.status).toBe(502)
  })

  it('persists through the agent\'s own policy file, and two admins saving at once both land', async () => {
    const policyPath = path.join(tmpDir, `helpers-ios-${Date.now()}.json`)
    const policy = new HelperPolicy({ platform: 'ios', helpers: ['ios-network-hook', 'audio-tap'], path: policyPath, env: {}, account: 'qa' })
    const ws = new WebSocket(`ws://localhost:${relayPort}`)
    open.push(ws)
    await waitForOpen(ws)
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as AgentHelpersRequest
      if (msg.type === 'agent:helpers:request') void policy.handleRequest(msg).then((r) => ws.send(JSON.stringify(r)))
    })
    ws.send(JSON.stringify({ type: 'agent:register', platform: 'ios', agentId: 'mac-real', agentName: 'mac', capabilities: ['helper-policy'], devices: [] }))
    await waitForType(ws, 'agent:registered')
    const [a, b] = await Promise.all([
      put(url('mac-real', 'ios'), { helpers: { 'ios-network-hook': true } }, ADMIN()),
      put(url('mac-real', 'ios', tunnelPort), { helpers: { 'audio-tap': true } }, ADMIN()),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    const file = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as { helpers: Record<string, { enabled: boolean }> }
    expect(file.helpers).toEqual({ 'ios-network-hook': { enabled: true }, 'audio-tap': { enabled: true } })
    // Saved, not running: both start off, the agent applies the save at its next start, and the reply says so.
    const read = await (await get(url('mac-real', 'ios'), ADMIN())).json() as { helpers: Array<{ id: string; saved: boolean; running: boolean }> }
    expect(read.helpers.map((h) => [h.id, h.saved, h.running])).toEqual([['ios-network-hook', true, false], ['audio-tap', true, false]])
    // An id this agent does not enforce is refused by the agent and nothing is written.
    const bad = await put(url('mac-real', 'ios'), { helpers: { 'android-thing': false } }, ADMIN())
    expect(bad.status).toBe(422)
    expect(Object.keys((JSON.parse(fs.readFileSync(policyPath, 'utf8')) as { helpers: object }).helpers)).toHaveLength(2)
  })

  it('rejects a body that is not a map of booleans before asking anyone', async () => {
    const a = await agent({ agentId: 'mac-1' })
    for (const body of [{}, { helpers: [] }, { helpers: {} }, { helpers: { 'audio-tap': 'off' } }]) {
      expect((await put(url('mac-1', 'ios'), body, ADMIN())).status).toBe(400)
    }
    expect(a.requests).toEqual([])
  })
})

describe('AgentHelperBroker', () => {
  const fakeSocket = () => {
    const listeners = new Map<string, () => void>()
    return {
      readyState: WebSocket.OPEN,
      once: (ev: string, fn: () => void) => { listeners.set(ev, fn) },
      off: (ev: string) => { listeners.delete(ev) },
      listeners,
    } as unknown as WebSocket & { listeners: Map<string, () => void> }
  }

  it('an agent that never answers is 504 after the timeout, and leaves no listener behind', async () => {
    const sent: AgentHelpersRequest[] = []
    const broker = new AgentHelperBroker((_ws, msg) => { sent.push(msg) }, 20)
    const ws = fakeSocket()
    await expect(broker.request({ ws, capabilities: ['helper-policy'] })).rejects.toMatchObject({ status: 504 })
    expect(sent.length).toBe(1)
    expect(ws.listeners.size).toBe(0)
  })

  it('concurrent requests are answered by their own requestId', async () => {
    const sent: AgentHelpersRequest[] = []
    const broker = new AgentHelperBroker((_ws, msg) => { sent.push(msg) }, 1000)
    const ws = fakeSocket()
    const a = broker.request({ ws, capabilities: ['helper-policy'] }, { 'audio-tap': false })
    const b = broker.request({ ws, capabilities: ['helper-policy'] }, { 'ios-network-hook': false })
    const reply = (req: AgentHelpersRequest, account: string): AgentHelpersResponse =>
      ({ type: 'agent:helpers:response', requestId: req.requestId, scope: { platform: 'ios', account }, helpers: [] })
    broker.accept(ws, reply(sent[1]!, 'b'))
    broker.accept(ws, reply(sent[0]!, 'a'))
    expect((await a).scope.account).toBe('a')
    expect((await b).scope.account).toBe('b')
  })

  it('stop() settles what is pending', async () => {
    const broker = new AgentHelperBroker(() => {}, 10_000)
    const p = broker.request({ ws: fakeSocket(), capabilities: ['helper-policy'] })
    broker.stop()
    await expect(p).rejects.toMatchObject({ status: 503 })
  })
})
