import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { WebSocket } from 'ws'
import { RelayServer } from '../RelayServer'
import { initDb, closeDb, getDb } from '../db'
import { hashPat, signJwt } from '../middleware/auth'
import { barrier, waitForOpen, waitForType, waitForTypeOrNull } from '@tapflowio/test-utils'
import type {
  AgentRegistered, AgentsListed, AppClearStateError, AppInstallDone, AppInstallError, DeviceShutdownError, GenericError,
  InputError, SessionRebound, ShareEnded, ShareJoined, ShareOpened, SharePeerCursor, SharePresence, ShareRefused,
} from '@tapflowio/protocol'

/**
 * **A person's session shared by link, through the relay.** `sessionShare.test.ts` holds the rules in `SessionManager`;
 * this holds the wiring, and above all the promise the feature makes: **nothing anyone in a shared session does wipes
 * the app** — joining, taking control, an agent restarting, or a request that would reset it. Each such case asserts
 * what the agent actually received, not that some proxy message was absent.
 *
 * Browsers connect through the tunnel port with a session cookie: loopback sockets on the relay port are one anonymous
 * user, so "a teammate" could not be told apart from the sharer.
 */
const IDLE = 60_000

type Sent = { type: string; sessionId?: string; requestId?: string; payload?: Record<string, unknown>; keepIfInstalled?: boolean }

describe('a shared session, through the relay', () => {
  let tmpDir: string
  let uploadsDir: string
  let server: RelayServer
  let relayPort: number
  let tunnelPort: number
  let agent: WebSocket
  /** Everything the agent was sent since registering, in order. */
  let toAgent: Sent[]
  let sessionId: string
  let agentName: string
  let buildA: number
  let buildB: number
  let now: number
  let seq = 0
  const open: WebSocket[] = []

  const cookieFor = (userId: number) => `tapflow_token=${signJwt({ userId, email: `u${userId}@test.local`, role: 'QA' })}`

  async function browser(userId: number, tab: string): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${tunnelPort}/?client=${tab}-${seq}`, { headers: { cookie: cookieFor(userId) } })
    open.push(ws)
    await waitForOpen(ws)
    return ws
  }

  async function viewPatSocket(): Promise<WebSocket> {
    const raw = 'tflw_pat_' + seq.toString(16).padStart(32, '0')
    getDb().prepare('INSERT INTO personal_access_tokens (user_id, name, token_hash, scope) VALUES (?, ?, ?, ?)')
      .run(1, 'view-session', hashPat(raw), 'view')
    const ws = new WebSocket(`ws://127.0.0.1:${tunnelPort}/?client=alice-${seq}`, { headers: { authorization: `Bearer ${raw}` } })
    open.push(ws)
    await waitForOpen(ws)
    return ws
  }

  async function registerAgent(capabilities = ['touch-cancel', 'attach-running']): Promise<WebSocket> {
    const ws = new WebSocket(`ws://localhost:${relayPort}`)
    open.push(ws)
    await waitForOpen(ws)
    toAgent = []
    ws.on('message', (data, isBinary) => { if (!isBinary) toAgent.push(JSON.parse(data.toString()) as Sent) })
    ws.send(JSON.stringify({
      type: 'agent:register', platform: 'ios', agentName,
      capabilities,
      devices: [{ id: 'dev-1', name: 'iPhone 17 Pro', platform: 'ios', status: 'booted' }],
    }))
    sessionId = (await waitForType<AgentRegistered>(ws, 'agent:registered')).registeredSessions[0]!.sessionId
    return ws
  }

  /** Both barriers, trigger side first: ordering holds per connection only. Then what the agent got is final. */
  async function settled(...sockets: WebSocket[]): Promise<Sent[]> {
    for (const ws of sockets) await barrier(ws)
    await barrier(agent)
    return toAgent
  }

  /** Alice starts the session, boots the device, installs build A, and shares it. Returns her socket and the token. */
  async function aliceShares(): Promise<{ alice: WebSocket; token: string }> {
    const alice = await browser(1, 'alice')
    alice.send(JSON.stringify({ type: 'session:start', sessionId, clientKind: 'dashboard' }))
    await waitForType(alice, 'session:joined')
    alice.send(JSON.stringify({ type: 'device:boot', sessionId, requestId: 'boot-1', payload: { deviceId: 'dev-1', resetMode: 'app-only', acceptH264: true } }))
    await waitForType(agent, 'device:boot')
    agent.send(JSON.stringify({ type: 'device:ready', sessionId, requestId: 'boot-1', payload: { deviceId: 'dev-1', cold: false } }))
    await waitForType(alice, 'device:ready')
    alice.send(JSON.stringify({ type: 'app:install', sessionId, requestId: 'inst-1', buildId: buildA }))
    const sent = await waitForType<Sent>(agent, 'app:install')
    agent.send(JSON.stringify({ type: 'app:install-done', sessionId, requestId: sent.requestId }))
    await waitForType<AppInstallDone>(alice, 'app:install-done')
    alice.send(JSON.stringify({ type: 'share:open', sessionId }))
    const opened = await waitForType<ShareOpened>(alice, 'share:opened')
    await waitForType<SharePresence>(alice, 'share:presence')
    return { alice, token: opened.token }
  }

  async function bobJoins(token: string): Promise<WebSocket> {
    const bob = await browser(2, 'bob')
    bob.send(JSON.stringify({ type: 'share:join', sessionId, token }))
    await waitForType<ShareJoined>(bob, 'share:joined')
    await waitForType<SharePresence>(bob, 'share:presence')
    return bob
  }

  /** Read presence until `pred` holds: a presence is sent on every change, and the test waits for the one it means. */
  async function presenceUntil(ws: WebSocket, pred: (p: SharePresence) => boolean): Promise<SharePresence> {
    for (let i = 0; i < 10; i++) {
      const p = await waitForType<SharePresence>(ws, 'share:presence')
      if (pred(p)) return p
    }
    throw new Error('presence never matched')
  }

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-share-')))
    uploadsDir = path.join(tmpDir, 'uploads')
    fs.mkdirSync(path.join(uploadsDir, 'builds'), { recursive: true })
    initDb(path.join(tmpDir, 'test.db'))
    const db = getDb()
    for (const id of [1, 2, 3]) {
      db.prepare("INSERT INTO users (id, email, role, password_hash) VALUES (?, ?, 'QA', 'x')").run(id, `u${id}@test.local`)
    }
    db.prepare(`INSERT INTO apps (name, platform) VALUES ('Share', 'ios')`).run()
    const app = db.prepare('SELECT id FROM apps ORDER BY id DESC LIMIT 1').get() as { id: number }
    const addBuild = (name: string): number => {
      const file = path.join(uploadsDir, 'builds', name)
      fs.writeFileSync(file, name)
      return Number(db.prepare(
        `INSERT INTO builds (app_id, version_name, build_number, bundle_id, file_path) VALUES (?, '1.0.0', '1', 'com.example.share', ?)`,
      ).run(app.id, file).lastInsertRowid)
    }
    buildA = addBuild('a.app.zip')
    buildB = addBuild('b.app.zip')
  })

  afterAll(() => {
    closeDb()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    seq++
    agentName = `share-agent-${seq}`
    now = 1_000_000
    server = new RelayServer({ port: 0, tunnelPort: 0, uploadsDir, idleTimeoutMs: IDLE, agentGraceMs: 5_000, now: () => now })
    await server.start()
    relayPort = (server.address() as net.AddressInfo).port
    tunnelPort = (server.tunnelAddress() as net.AddressInfo).port
    agent = await registerAgent()
  })

  afterEach(async () => {
    for (const ws of open.splice(0)) ws.terminate()
    await server.stop()
  })

  it('advertises the feature, and opens a share only for the session\'s holder', async () => {
    const carol = await browser(3, 'carol')
    carol.send(JSON.stringify({ type: 'agents:list' }))
    expect((await waitForType<AgentsListed>(carol, 'agents:listed')).features).toContain('session-share')
    const { token } = await aliceShares()
    expect(token.length).toBeGreaterThanOrEqual(16)
    carol.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect((await waitForType<ShareRefused>(carol, 'share:refused')).reason).toBe('not-permitted')
  })

  it('addresses lifecycle commands to the device registered for the session', async () => {
    const alice = await browser(1, 'alice')
    alice.send(JSON.stringify({ type: 'session:start', sessionId }))
    await waitForType(alice, 'session:joined')
    for (const type of ['device:boot', 'device:shutdown']) {
      alice.send(JSON.stringify({ type, sessionId, requestId: type, payload: { deviceId: 'old-device-label' } }))
      expect.soft((await waitForType<Sent>(agent, type)).payload?.deviceId).toBe('dev-1')
    }
  })

  it.each(['app:clear-state', 'device:shutdown'] as const)('waits for outstanding %s replies before opening sharing', async (type) => {
    const { alice } = await aliceShares()
    alice.send(JSON.stringify({ type: 'share:close', sessionId }))
    await waitForType(alice, 'share:ended')
    for (const requestId of ['first', 'second']) {
      alice.send(JSON.stringify({ type, sessionId, requestId, payload: type === 'app:clear-state' ? { bundleId: 'com.example.share' } : { deviceId: 'dev-1' } }))
      await waitForType(agent, type)
    }
    for (const requestId of ['first', 'second']) {
      alice.send(JSON.stringify({ type: 'share:open', sessionId }))
      await barrier(alice)
      expect(await waitForTypeOrNull<ShareRefused>(alice, 'share:refused', 0)).toMatchObject({ reason: 'busy-switching' })
      agent.send(JSON.stringify({ type: type + '-error', sessionId, requestId, message: 'cancelled' }))
      await waitForType(alice, type + '-error')
    }
    alice.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect((await waitForType<ShareOpened>(alice, 'share:opened')).token).toBeTruthy()
  })

  async function holderWithPendingClear(): Promise<WebSocket> {
    const { alice } = await aliceShares()
    alice.send(JSON.stringify({ type: 'share:close', sessionId }))
    await waitForType(alice, 'share:ended')
    alice.send(JSON.stringify({ type: 'app:clear-state', sessionId, requestId: 'clear', payload: { bundleId: 'com.example.share' } }))
    await waitForType(agent, 'app:clear-state')
    return alice
  }

  it('forgets destructive operations from the previous agent and can share after rebind', async () => {
    const alice = await holderWithPendingClear()
    alice.send(JSON.stringify({ type: 'device:shutdown', sessionId, requestId: 'stop', payload: { deviceId: 'dev-1' } }))
    await waitForType(agent, 'device:shutdown')
    const originalId = sessionId
    const session = server['sessions'].get(sessionId)!
    expect(session.pendingDestructive?.size).toBe(2)
    const closed = new Promise<void>(resolve => session.agentSocket.once('close', () => resolve()))
    agent.terminate()
    await closed
    agent = await registerAgent()
    expect(sessionId).toBe(originalId)
    expect(session.pendingDestructive?.size ?? 0).toBe(0)
    alice.send(JSON.stringify({ type: 'device:boot', sessionId, requestId: 'rebound', payload: { deviceId: 'dev-1' } }))
    await waitForType(agent, 'device:boot')
    agent.send(JSON.stringify({ type: 'device:ready', sessionId, requestId: 'rebound', payload: { deviceId: 'dev-1', cold: false } }))
    await waitForType(alice, 'device:ready')
    alice.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect((await waitForType<ShareOpened>(alice, 'share:opened')).token).toBeTruthy()
  })

  it('expires lost destructive replies independently on the injected clock', async () => {
    const alice = await holderWithPendingClear()
    const session = server['sessions'].get(sessionId)!
    now += 59_999
    alice.send(JSON.stringify({ type: 'device:shutdown', sessionId, payload: { deviceId: 'dev-1' } }))
    await waitForType(agent, 'device:shutdown')
    server['runHeartbeat']([])
    expect(session.pendingDestructive?.size).toBe(2)
    now++
    server['runHeartbeat']([])
    expect(session.pendingDestructive?.size).toBe(1)
    alice.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect((await waitForType<ShareRefused>(alice, 'share:refused')).reason).toBe('busy-switching')
    now += 59_999
    alice.send(JSON.stringify({ type: 'share:open', sessionId }))
    await barrier(alice)
    expect(await waitForTypeOrNull<ShareOpened>(alice, 'share:opened', 0)).toMatchObject({ sessionId })
  })

  it('clears the remaining destructive operations when the session is removed', async () => {
    const alice = await holderWithPendingClear()
    const session = server['sessions'].get(sessionId)!
    expect(session.pendingDestructive?.size).toBe(1)
    alice.send(JSON.stringify({ type: 'session:end', sessionId }))
    await barrier(alice)
    expect(server['sessions'].get(sessionId)).toBeUndefined()
    expect(session.pendingDestructive?.size ?? 0).toBe(0)
  })

  it('checks the enrolled driver’s dashboard cookie when another socket opens the share', async () => {
    const pat = await viewPatSocket()
    const cookie = await browser(1, 'alice')
    pat.send(JSON.stringify({ type: 'session:start', sessionId }))
    await waitForType(pat, 'session:joined')
    pat.send(JSON.stringify({ type: 'device:boot', sessionId, requestId: 'ready', payload: { deviceId: 'dev-1' } }))
    await waitForType(agent, 'device:boot')
    agent.send(JSON.stringify({ type: 'device:ready', sessionId, requestId: 'ready', payload: { deviceId: 'dev-1', cold: false } }))
    await waitForType(pat, 'device:ready')

    cookie.send(JSON.stringify({ type: 'share:open', sessionId }))
    await barrier(cookie)
    expect(await waitForTypeOrNull<ShareRefused>(cookie, 'share:refused', 0)).toMatchObject({ reason: 'not-permitted' })
    expect(server['sessions'].participantsOf(sessionId)).toHaveLength(0)

    cookie.send(JSON.stringify({ type: 'session:start', sessionId }))
    await waitForType(cookie, 'session:joined')
    const otherCookieSocket = await browser(1, 'alice')
    otherCookieSocket.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect((await waitForType<ShareOpened>(otherCookieSocket, 'share:opened')).token).toBeTruthy()
    const p = await waitForType<SharePresence>(cookie, 'share:presence')
    expect(p.participants).toHaveLength(1)
    expect(p.driver).toBe(p.you)
  })

  it.each([false, true])('checks vacancy at rebind after idle expiry during agent absence (reoccupied=%s)', async (reoccupied) => {
    const { alice } = await aliceShares()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      alice.send(JSON.stringify({ type: 'share:leave', sessionId }))
      await barrier(alice)
      vi.advanceTimersByTime(IDLE - 1)
      const oldControl = server['sessions'].get(sessionId)!.agentSocket
      const closed = new Promise<void>(resolve => oldControl.once('close', () => resolve()))
      agent.terminate()
      await closed
      vi.advanceTimersByTime(1)
      if (reoccupied) {
        alice.send(JSON.stringify({ type: 'session:start', sessionId }))
        await waitForType(alice, 'session:joined')
      }
      agent = await registerAgent()
      const sent = await settled(alice)
      expect(sent.filter(m => m.type === 'device:shutdown').map(m => m.payload?.deviceId)).toEqual(reoccupied ? [] : ['dev-1'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('requires a dashboard cookie for sharing even on an authenticated view connection', async () => {
    const { alice, token } = await aliceShares()
    const viewer = await viewPatSocket()
    viewer.send(JSON.stringify({ type: 'agents:list' }))
    await waitForType(viewer, 'agents:listed')
    for (const request of ['share:join', 'share:take']) {
      viewer.send(JSON.stringify({ type: request, sessionId, token }))
      await barrier(viewer)
      expect.soft(await waitForTypeOrNull<ShareRefused>(viewer, 'share:refused', 0)).toMatchObject({ request, reason: 'not-permitted' })
    }
    alice.send(JSON.stringify({ type: 'share:close', sessionId }))
    await waitForType(alice, 'share:ended')
    alice.send(JSON.stringify({ type: 'session:leave', sessionId }))
    await barrier(alice)
    viewer.send(JSON.stringify({ type: 'session:start', sessionId }))
    await waitForType(viewer, 'session:joined')
    viewer.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect(await waitForType<ShareRefused>(viewer, 'share:refused')).toMatchObject({ request: 'share:open', reason: 'not-permitted' })
  })

  it.each(['share:rotate', 'share:close'] as const)('requires the sharer’s dashboard cookie for %s', async (request) => {
    const { alice, token } = await aliceShares()
    const pat = await viewPatSocket()
    pat.send(JSON.stringify({ type: request, sessionId }))
    await barrier(pat)
    expect(await waitForTypeOrNull<ShareRefused>(pat, 'share:refused', 0)).toMatchObject({ request, reason: 'not-permitted' })
    const teammate = await bobJoins(token)
    alice.send(JSON.stringify({ type: request, sessionId }))
    if (request === 'share:rotate') {
      expect((await waitForType<ShareOpened>(alice, 'share:opened')).token).not.toBe(token)
    } else {
      expect(await waitForType<ShareEnded>(teammate, 'share:ended')).toMatchObject({ reason: 'share-closed' })
    }
  })

  it('requires a signed-in holder before opening a share', async () => {
    const local = new WebSocket(`ws://localhost:${relayPort}`)
    open.push(local)
    await waitForOpen(local)
    local.send(JSON.stringify({ type: 'session:start', sessionId, clientKind: 'dashboard' }))
    await waitForType(local, 'session:joined')
    local.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect(await waitForType<ShareRefused>(local, 'share:refused')).toMatchObject({ reason: 'not-permitted' })
  })

  it('keeps two participant sockets from the same client separate', async () => {
    const { alice, token } = await aliceShares()
    const viewer = await browser(1, 'alice')
    viewer.send(JSON.stringify({ type: 'share:join', sessionId, token }))
    await waitForType(viewer, 'share:joined')
    viewer.send(JSON.stringify({ type: 'input:key', sessionId, requestId: 'view', payload: { code: 'KeyA', modifiers: 0 } }))
    expect((await waitForType<InputError>(viewer, 'input:error')).reason).toBe('not-session-owner')
    viewer.send(JSON.stringify({ type: 'device:shutdown', sessionId, payload: { deviceId: 'dev-1' } }))
    const p = await presenceUntil(alice, (p) => p.participants.length === 1 && p.driver === p.you)
    expect(p.driver).toBe(p.you)
    alice.send(JSON.stringify({ type: 'input:key', sessionId, requestId: 'drive', payload: { code: 'KeyA', modifiers: 0 } }))
    expect(await waitForType<Sent>(agent, 'input:key')).toMatchObject({ requestId: 'drive' })
  })

  it('refuses a wrong token, and an unauthenticated loopback socket even with the right one', async () => {
    const { token } = await aliceShares()
    const carol = await browser(3, 'carol')
    carol.send(JSON.stringify({ type: 'share:join', sessionId, token: 'wrong' }))
    expect((await waitForType<ShareRefused>(carol, 'share:refused')).reason).toBe('bad-token')
    const anon = new WebSocket(`ws://localhost:${relayPort}`)
    open.push(anon)
    await waitForOpen(anon)
    anon.send(JSON.stringify({ type: 'share:join', sessionId, token }))
    expect((await waitForType<ShareRefused>(anon, 'share:refused')).reason).toBe('not-permitted')
  })

  it('protects an open share while the sharer waits for the first teammate', async () => {
    const { alice } = await aliceShares()
    alice.send(JSON.stringify({ type: 'app:install', sessionId, requestId: 'switch', buildId: buildB }))
    expect((await waitForType<AppInstallError>(alice, 'app:install-error')).message).toMatch(/Stop sharing first/)
  })

  it.each(['session:leave', 'session:end'])('%s leaves the other participant in the session', async (type) => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    alice.send(JSON.stringify({ type, sessionId }))
    const remaining = await presenceUntil(bob, (p) => p.participants.length === 1)
    expect(remaining.driver).toBeNull()
    bob.send(JSON.stringify({ type: 'share:take', sessionId }))
    await presenceUntil(bob, (p) => p.driver === p.you)
  })

  it('downgrades a boot queued before sharing opened', async () => {
    const { alice } = await aliceShares()
    alice.send(JSON.stringify({ type: 'share:close', sessionId }))
    await waitForType(alice, 'share:ended')
    const pressure = (memoryPressure: 'normal' | 'critical') => agent.send(JSON.stringify({
      type: 'agent:resources', resources: { cpuPercent: 20, memUsedMB: 3000, memTotalMB: 16000,
        slotsAvailable: 1, slotsTotal: 2, reportedAt: 1000000, memoryPressure },
    }))
    pressure('critical')
    await barrier(agent)
    alice.send(JSON.stringify({ type: 'device:boot', sessionId, requestId: 'queued',
      payload: { deviceId: 'dev-1', resetMode: 'full-erase', runReset: { uninstall: ['com.example.share'], clear: [] } } }))
    await waitForType(alice, 'device:boot-waiting')
    alice.send(JSON.stringify({ type: 'share:open', sessionId }))
    await waitForType(alice, 'share:opened')
    pressure('normal')
    const boot = await waitForType<Sent>(agent, 'device:boot')
    expect(boot).toMatchObject({ requestId: 'queued', payload: { resetMode: 'app-only', attachRunning: true } })
    expect(boot.payload).not.toHaveProperty('runReset')
  })

  it('explains a rebind to an older agent without sending a regular boot', async () => {
    const { token } = await aliceShares()
    const bob = await bobJoins(token)
    agent = await registerAgent(['touch-cancel'])
    expect(await waitForType(bob, 'device:boot-error')).toMatchObject({ message: expect.stringMatching(/Update the device agent/) })
    expect((await settled(bob)).map((m) => m.type)).not.toContain('device:boot')
  })

  it('lifts the driver’s touch when they leave before releasing it', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    alice.send(JSON.stringify({ type: 'input:touch:start', sessionId, payload: { x: 0.1, y: 0.2 } }))
    await waitForType(agent, 'input:touch:start')
    alice.send(JSON.stringify({ type: 'share:leave', sessionId }))
    await presenceUntil(bob, (p) => p.driver === null)
    expect(await waitForType<Sent>(agent, 'input:touch:end')).toMatchObject({ payload: { x: 0.1, y: 0.2 } })
  })

  it('restores the shared stream when a driver is present at rebind', async () => {
    const { token } = await aliceShares()
    const bob = await bobJoins(token)
    agent = await registerAgent()
    await waitForType(bob, 'session:rebound')
    const boot = await waitForType<Sent>(agent, 'device:boot')
    expect(boot.payload).toMatchObject({ resetMode: 'app-only', attachRunning: true })
  })

  it('joins without touching the device, and replays the screen to the joiner', async () => {
    const { alice, token } = await aliceShares()
    const before = toAgent.length
    const bob = await browser(2, 'bob')
    bob.send(JSON.stringify({ type: 'share:join', sessionId, token }))
    const joined = await waitForType<ShareJoined>(bob, 'share:joined')
    expect(joined).toMatchObject({ deviceId: 'dev-1', buildId: buildA })
    await waitForType(bob, 'device:ready')
    const p = await waitForType<SharePresence>(bob, 'share:presence')
    expect(p.participants).toHaveLength(2)
    expect(p.driver).not.toBe(p.you)
    const sent = (await settled(alice, bob)).slice(before).map((m) => m.type)
    // A keyframe for the joiner (and the listing broadcast every socket gets), and nothing that boots, installs, resets or clears.
    expect(sent.filter((t) => t !== 'stream:request-idr' && t !== 'agents:listed')).toEqual([])
  })

  it('refuses the current participant starting its own shared session', async () => {
    const { alice } = await aliceShares()
    alice.send(JSON.stringify({ type: 'session:start', sessionId }))
    expect(await waitForType<GenericError>(alice, 'error')).toMatchObject({ reason: 'session-busy' })
  })

  it('refuses a viewer\'s input at the door', async () => {
    const { token } = await aliceShares()
    const bob = await bobJoins(token)
    bob.send(JSON.stringify({ type: 'input:key', sessionId, requestId: 'k1', payload: { code: 'KeyA', modifiers: 0 } }))
    expect((await waitForType<InputError>(bob, 'input:error')).reason).toBe('not-session-owner')
  })

  it('hands control over without a boot, an install or a keyboard reset — and the new driver cannot wipe the app', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const before = toAgent.length
    bob.send(JSON.stringify({ type: 'share:take', sessionId }))
    const p = await presenceUntil(bob, (x) => x.driver === x.you)
    expect(p.driver).toBe(p.you)

    // What a driver's viewer does after a reconnect, plus what an old tab or a hostile one might send.
    bob.send(JSON.stringify({ type: 'device:boot', sessionId, requestId: 'boot-b', payload: { deviceId: 'dev-1', resetMode: 'full-erase', runReset: { uninstall: ['com.example.share'], clear: [] } } }))
    bob.send(JSON.stringify({ type: 'app:install', sessionId, requestId: 'same', buildId: buildA }))
    expect(await waitForType<AppInstallDone>(bob, 'app:install-done')).toMatchObject({ requestId: 'same' })
    bob.send(JSON.stringify({ type: 'app:install', sessionId, requestId: 'other', buildId: buildB }))
    expect((await waitForType<AppInstallError>(bob, 'app:install-error')).message).toMatch(/Stop sharing first/)
    bob.send(JSON.stringify({ type: 'app:clear-state', sessionId, requestId: 'clr', payload: { bundleId: 'com.example.share' } }))
    expect((await waitForType<AppClearStateError>(bob, 'app:clear-state-error')).message).toMatch(/Stop sharing first/)

    const sent = (await settled(alice, bob)).slice(before)
    const boots = sent.filter((m) => m.type === 'device:boot')
    expect(boots).toHaveLength(1)
    expect(boots[0]!.payload).toMatchObject({ resetMode: 'app-only' })
    expect(boots[0]!.payload).not.toHaveProperty('runReset')
    expect(sent.map((m) => m.type)).not.toContain('app:install')
    expect(sent.map((m) => m.type)).not.toContain('app:clear-state')
    expect(sent.map((m) => m.type)).not.toContain('device:run-reset')
    expect(sent.map((m) => m.type)).not.toContain('device:keyboard-reset')
  })

  it('keeps the device on when the driver leaves, and refuses an outsider\'s shutdown of it', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    alice.terminate()
    await presenceUntil(bob, (x) => x.driver === null)
    const carol = await browser(3, 'carol')
    carol.send(JSON.stringify({ type: 'device:shutdown', sessionId, requestId: 'sd', payload: { deviceId: 'dev-1' } }))
    expect((await waitForType<DeviceShutdownError>(carol, 'device:shutdown-error')).message).toMatch(/shared/)
    carol.send(JSON.stringify({ type: 'session:start', sessionId, clientKind: 'dashboard' }))
    expect((await waitForType<GenericError>(carol, 'error')).reason).toBe('session-busy')
    const mcp = await browser(3, 'mcp')
    mcp.send(JSON.stringify({ type: 'session:start', sessionId, clientKind: 'mcp' }))
    expect((await waitForType<GenericError>(mcp, 'error')).reason).toBe('session-busy')
    const sent = await settled(bob, carol, mcp)
    expect(sent.map((m) => m.type)).not.toContain('device:shutdown')
  })

  it('gives a sharer who left and came back by link the same link, though someone else drives', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    bob.send(JSON.stringify({ type: 'share:take', sessionId }))
    await presenceUntil(bob, (x) => x.driver === x.you)
    alice.terminate()
    await presenceUntil(bob, (x) => x.participants.length === 1)
    const back = await browser(1, 'alice-again')
    back.send(JSON.stringify({ type: 'share:join', sessionId }))
    await waitForType<ShareJoined>(back, 'share:joined')
    back.send(JSON.stringify({ type: 'share:open', sessionId }))
    expect((await waitForType<ShareOpened>(back, 'share:opened')).token).toBe(token)
    back.send(JSON.stringify({ type: 'share:rotate', sessionId }))
    await waitForType(back, 'share:opened')
    bob.send(JSON.stringify({ type: 'share:open', sessionId }))
    await barrier(bob)
    expect(await waitForTypeOrNull<ShareRefused>(bob, 'share:refused', 0)).toMatchObject({ reason: 'not-permitted' })
    bob.send(JSON.stringify({ type: 'share:close', sessionId }))
    expect((await waitForType<ShareRefused>(bob, 'share:refused')).reason).toBe('not-permitted')
  })

  it('turns the sharer\'s own Back into a leave, not a shutdown', async () => {
    const { token } = await aliceShares()
    const bob = await bobJoins(token)
    // The dashboard's teardown comes from another socket of the same tab, not the one in the session.
    const aliceTeardown = new WebSocket(`ws://127.0.0.1:${tunnelPort}/?client=alice-${seq}`, { headers: { cookie: cookieFor(1) } })
    open.push(aliceTeardown)
    await waitForOpen(aliceTeardown)
    aliceTeardown.send(JSON.stringify({ type: 'device:shutdown', sessionId, payload: { deviceId: 'dev-1' } }))
    const p = await presenceUntil(bob, (x) => x.participants.length === 1)
    expect(p.driver).toBeNull()
    const sent = await settled(aliceTeardown, bob)
    expect(sent.map((m) => m.type)).not.toContain('device:shutdown')
  })

  it('boots the device again itself after an agent restart while nobody drives — app-only, never a reset', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    alice.terminate()
    await presenceUntil(bob, (x) => x.driver === null)
    agent = await registerAgent()
    expect((await waitForType<SessionRebound>(bob, 'session:rebound')).sessionId).toBe(sessionId)
    const boot = await waitForType<Sent>(agent, 'device:boot')
    expect(boot.payload).toMatchObject({ deviceId: 'dev-1', resetMode: 'app-only', acceptH264: true })
    agent.send(JSON.stringify({ type: 'device:ready', sessionId, requestId: boot.requestId, payload: { deviceId: 'dev-1', cold: false } }))
    await waitForType(bob, 'device:ready')
    const sent = await settled(bob)
    expect(sent.map((m) => m.type)).not.toContain('app:install')
  })

  it('relays cursors to the others at a bounded rate, and never to the agent', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const got: SharePeerCursor[] = []
    alice.on('message', (d) => { const m = JSON.parse(d.toString()) as SharePeerCursor; if (m.type === 'share:peer-cursor') got.push(m) })
    for (let i = 0; i < 100; i++) bob.send(JSON.stringify({ type: 'share:cursor', sessionId, x: i / 100, y: 0.5 }))
    const sent = await settled(bob, alice)
    expect(got.length).toBe(30)
    expect(got[0]).toMatchObject({ x: 0, y: 0.5 })
    expect(sent.map((m) => m.type)).not.toContain('share:cursor')
  })

  it('delivers the last position and one hide after movement exhausts the bucket', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const got: SharePeerCursor[] = []
    alice.on('message', (d) => {
      const m = JSON.parse(d.toString()) as SharePeerCursor
      if (m.type === 'share:peer-cursor') got.push(m)
    })
    for (let i = 0; i <= 40; i++) bob.send(JSON.stringify({ type: 'share:cursor', sessionId, x: i / 40, y: 0.5 }))
    for (let i = 0; i < 2; i++) bob.send(JSON.stringify({ type: 'share:cursor', sessionId, x: 0, y: 0, hidden: true }))
    await settled(bob, alice)
    expect(got).toHaveLength(32)
    expect(got.slice(-2)).toMatchObject([{ x: 1, y: 0.5 }, { hidden: true }])
  })

  it('sends only the hide to a peer whose stream is backed up', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const holder = server['sessions'].get(sessionId)!.browserSocket!
    Object.defineProperty(holder, 'bufferedAmount', { value: 1 << 30 })
    const move = { type: 'share:cursor', sessionId, x: 0.7, y: 0.6 }
    for (let i = 0; i <= 30; i++) bob.send(JSON.stringify(move))
    await settled(bob, alice)
    expect(await waitForTypeOrNull(alice, 'share:peer-cursor', 0)).toBeNull()
    bob.send(JSON.stringify({ ...move, hidden: true }))
    expect(await waitForType<SharePeerCursor>(alice, 'share:peer-cursor')).toMatchObject({ hidden: true })
  })

  it('sends each admitted movement once across repeated pointer departures', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const frames: SharePeerCursor[] = []
    alice.on('message', data => {
      const msg = JSON.parse(data.toString()) as SharePeerCursor
      if (msg.type === 'share:peer-cursor') frames.push(msg)
    })
    for (let i = 0; i < 40; i++) {
      const move = { type: 'share:cursor', sessionId, x: i / 40, y: 0.5 }
      bob.send(JSON.stringify(move))
      bob.send(JSON.stringify({ ...move, hidden: true }))
    }
    await settled(bob, alice)
    expect(frames.filter(f => !f.hidden)).toHaveLength(30)
    expect(frames.filter(f => f.hidden)).toHaveLength(30)
  })

  it('delivers the final position once to a peer whose buffer drains before the hide', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const receiver = server['sessions'].get(sessionId)!.browserSocket!
    let buffered = 1 << 30
    Object.defineProperty(receiver, 'bufferedAmount', { get: () => buffered })
    const frames: SharePeerCursor[] = []
    alice.on('message', data => {
      const msg = JSON.parse(data.toString()) as SharePeerCursor
      if (msg.type === 'share:peer-cursor') frames.push(msg)
    })
    const move = { type: 'share:cursor', sessionId, x: 0.7, y: 0.6 }
    bob.send(JSON.stringify(move))
    await settled(bob, alice)
    expect(frames).toEqual([])
    buffered = 0
    bob.send(JSON.stringify({ ...move, hidden: true }))
    await settled(bob, alice)
    expect(frames.map(f => f.hidden ? 'hide' : f.x)).toEqual([0.7, 'hide'])
  })

  it('identifies a second sharer tab by its account permission', async () => {
    await aliceShares()
    const second = await browser(1, 'second')
    second.send(JSON.stringify({ type: 'share:join', sessionId }))
    const presence = await waitForType<SharePresence>(second, 'share:presence')
    expect(presence.you).not.toBe(presence.sharer)
    expect(presence).toMatchObject({ isSharer: true })
  })

  it('pushes a rotated link to other sharer tabs and keeps it out of viewer sockets', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    const second = await browser(1, 'second')
    second.send(JSON.stringify({ type: 'share:join', sessionId }))
    await waitForType(second, 'share:joined')
    const received = new Map<WebSocket, string[]>()
    for (const socket of [second, bob]) {
      const tokens: string[] = []
      received.set(socket, tokens)
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as ShareOpened
        if (message.type === 'share:opened') tokens.push(message.token)
      })
    }
    alice.send(JSON.stringify({ type: 'share:rotate', sessionId }))
    const fresh = await waitForType<ShareOpened>(alice, 'share:opened')
    await settled(alice, second, bob)
    expect(received.get(second)).toEqual([fresh.token])
    expect(received.get(bob)).toEqual([])
  })

  it('rotates the link without dropping anyone, and only for the sharer', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    bob.send(JSON.stringify({ type: 'share:rotate', sessionId }))
    expect((await waitForType<ShareRefused>(bob, 'share:refused')).reason).toBe('not-permitted')
    alice.send(JSON.stringify({ type: 'share:rotate', sessionId }))
    const fresh = await waitForType<ShareOpened>(alice, 'share:opened')
    expect(fresh.token).not.toBe(token)
    const carol = await browser(3, 'carol')
    carol.send(JSON.stringify({ type: 'share:join', sessionId, token }))
    expect((await waitForType<ShareRefused>(carol, 'share:refused')).reason).toBe('bad-token')
    expect(await waitForTypeOrNull(bob, 'share:ended', 50)).toBeNull()
  })

  it('stops sharing: the sharer takes the seat back and the others are told', async () => {
    const { alice, token } = await aliceShares()
    const bob = await bobJoins(token)
    bob.send(JSON.stringify({ type: 'share:take', sessionId }))
    await presenceUntil(bob, (x) => x.driver === x.you)
    alice.send(JSON.stringify({ type: 'share:close', sessionId }))
    expect((await waitForType<ShareEnded>(bob, 'share:ended')).reason).toBe('share-closed')
    // Alice is told as well, so her page stops showing a share; she keeps the device.
    expect(await waitForType<ShareEnded>(alice, 'share:ended')).toMatchObject({ reason: 'share-closed', kept: true })
    // Alice drives again: her input reaches the device.
    alice.send(JSON.stringify({ type: 'input:key', sessionId, requestId: 'k2', payload: { code: 'KeyA', modifiers: 0 } }))
    expect(await waitForType<Sent>(agent, 'input:key')).toMatchObject({ requestId: 'k2' })
  })
})
