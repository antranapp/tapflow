import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import { WebSocket } from 'ws'
import { RelayServer } from '../RelayServer'
import { initDb, closeDb, getDb } from '../db'
import { makePasswordHash } from '../api/auth'
import { signJwt } from '../middleware/auth'
import { WS_RUNNER_REJECT_REASON } from '../lib/connectionAuth'
import { deleteBuildsWithDependents } from '../lib/buildDeletion'
import { makeAppTarGz } from './helpers/tarFixture'
import { assertArchiveTools } from './helpers/archivePrereqs'
import { waitForOpen, waitForType } from '@tapflowio/test-utils'
import type {
  AgentRegistered, AgentsListed, AppInstallError, DeviceBoot, DeviceLeased, DeviceLeaseRefused, RunnerRefused,
} from '@tapflowio/protocol'

// Runner accounts (2026-12-06): an automation client an Admin creates, which may reserve a runner-pool device, install
// and run its app, and nothing else. Every socket case runs twice — on loopback, where a client with no token is
// still anonymous and allowed, and through the tunnel port, which is remote by construction — because the user has
// one Mac to test on and the two paths must both hold the runner to its limits.

const USERS = { Admin: 1, QA: 2 } as const
const cookie = (role: keyof typeof USERS) => `tapflow_token=${signJwt({ userId: USERS[role], email: `${role}@example.com`, role })}`

interface Res { status: number; body: Record<string, unknown> & { items?: Array<Record<string, unknown>> } }

function call(port: number, method: string, urlPath: string, auth: { cookie?: string; bearer?: string }, body?: Buffer | object): Promise<Res> {
  const raw = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  const type = Buffer.isBuffer(body) ? 'multipart/form-data; boundary=B' : 'application/json'
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method,
      headers: {
        ...(auth.cookie ? { Cookie: auth.cookie } : {}),
        ...(auth.bearer ? { Authorization: `Bearer ${auth.bearer}` } : {}),
        ...(raw ? { 'Content-Type': type, 'Content-Length': raw.length } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        let parsed: Res['body'] = {}
        try { parsed = JSON.parse(text || '{}') as Res['body'] } catch { parsed = { raw: text } }
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on('error', reject)
    req.end(raw)
  })
}

function multipart(file: Buffer, fields: Record<string, string> = {}): Buffer {
  return Buffer.concat([
    ...Object.entries(fields).map(([k, v]) => Buffer.from(`--B\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
    Buffer.from('--B\r\nContent-Disposition: form-data; name="file"; filename="Scratch.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n'),
    file,
    Buffer.from('\r\n--B--\r\n'),
  ])
}

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.scratch</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleDisplayName</key><string>Scratch App</string>
</dict></plist>`

function closedWithin(ws: WebSocket, ms = 2000): Promise<{ code: number; reason: string } | null> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 0, reason: 'already closed' })
    const timer = setTimeout(() => { ws.off('close', onClose); resolve(null) }, ms)
    const onClose = (code: number, reason: Buffer) => { clearTimeout(timer); resolve({ code, reason: reason.toString() }) }
    ws.once('close', onClose)
  })
}

let tmpDir: string
beforeAll(() => {
  assertArchiveTools(['tar'])
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-runners-'))
  initDb(path.join(tmpDir, 'test.db'))
  for (const [role, id] of Object.entries(USERS)) {
    getDb().prepare('INSERT INTO users (id, email, display_name, role, password_hash) VALUES (?, ?, ?, ?, ?)')
      .run(id, `${role}@example.com`, role, role, makePasswordHash('password123'))
  }
})
afterAll(() => {
  closeDb()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('runner accounts', () => {
  let server: RelayServer
  let port: number
  let tunnelPort: number
  let uploadsDir: string
  const sockets: WebSocket[] = []

  beforeEach(async () => {
    getDb().exec(`DELETE FROM flow_runs; DELETE FROM builds; DELETE FROM app_bundle_ids; DELETE FROM apps;
                  DELETE FROM runner_tokens; DELETE FROM runners; DELETE FROM device_prefs`)
    uploadsDir = fs.mkdtempSync(path.join(tmpDir, 'up-'))
    server = new RelayServer({ port: 0, tunnelPort: 0, uploadsDir })
    await server.start()
    port = (server.address() as net.AddressInfo).port
    tunnelPort = (server.tunnelAddress() as net.AddressInfo).port
  })
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate()
    await server.stop()
  })

  const admin = { get cookie() { return cookie('Admin') } }

  async function createRunner(label: string): Promise<{ id: number; token: string }> {
    const r = await call(port, 'POST', '/api/v1/runners', admin, { label })
    expect(r.status).toBe(201)
    return { id: r.body.id as number, token: r.body.token as string }
  }

  async function open(via: 'loopback' | 'tunnel', opts: { token?: string; client?: string } = {}): Promise<WebSocket> {
    const p = via === 'loopback' ? port : tunnelPort
    const ws = new WebSocket(`ws://127.0.0.1:${p}${opts.client ? `?client=${opts.client}` : ''}`,
      opts.token ? { headers: { authorization: `Bearer ${opts.token}` } } : {})
    sockets.push(ws)
    await waitForOpen(ws)
    return ws
  }

  /** An agent on loopback with shut-down iOS devices. */
  async function agent(deviceIds: string[]): Promise<{ ws: WebSocket; session: Map<string, string> }> {
    const ws = await open('loopback')
    ws.send(JSON.stringify({
      type: 'agent:register', agentId: 'mac-1', agentName: 'mac-1-ios', platform: 'ios',
      devices: deviceIds.map((id) => ({ id, name: id, platform: 'ios', status: 'shutdown' })),
    }))
    const reply = await waitForType<AgentRegistered>(ws, 'agent:registered')
    return { ws, session: new Map(reply.registeredSessions.map((r) => [r.deviceId, r.sessionId])) }
  }

  const anApp = () => Number(getDb().prepare(`INSERT INTO apps (name, platform) VALUES ('X', 'ios')`).run().lastInsertRowid)

  const pool = (deviceId: string, runnerPool = true) =>
    call(port, 'PUT', '/api/v1/device-prefs', admin, { agent: 'mac-1', deviceId, runnerPool })

  // ── Admin API ────────────────────────────────────────────────────────────

  it('only an Admin manages runners, and a token is shown once', async () => {
    expect((await call(port, 'POST', '/api/v1/runners', { cookie: cookie('QA') }, { label: 'ci' })).status).toBe(403)
    const { id, token } = await createRunner('ci')
    expect(token).toMatch(/^tflw_run_[0-9a-f]{64}$/)
    const list = await call(port, 'GET', '/api/v1/runners', admin)
    expect(JSON.stringify(list.body)).not.toContain(token)
    expect((await call(port, 'POST', '/api/v1/runners', admin, { label: 'ci' })).status).toBe(409)
    const me = await call(port, 'GET', '/api/v1/runner', { bearer: token })
    expect(me).toMatchObject({ status: 200, body: { id, label: 'ci' } })
  })

  it('a runner token is not a PAT: people\'s routes answer it 401', async () => {
    const { token } = await createRunner('ci')
    expect((await call(port, 'GET', '/api/v1/apps', { bearer: token })).status).toBe(401)
    expect((await call(port, 'GET', '/api/v1/runs', { bearer: token })).status).toBe(401)
    expect((await call(port, 'GET', '/api/v1/runners', { bearer: token })).status).toBe(401)
  })

  it('rotating revokes the old token; disabling refuses the new one', async () => {
    const { id, token } = await createRunner('ci')
    const rotated = await call(port, 'POST', `/api/v1/runners/${id}/token`, admin, {})
    expect(rotated.status).toBe(200)
    expect((await call(port, 'GET', '/api/v1/runner', { bearer: token })).status).toBe(401)
    const fresh = rotated.body.token as string
    expect((await call(port, 'GET', '/api/v1/runner', { bearer: fresh })).status).toBe(200)
    expect((await call(port, 'PATCH', `/api/v1/runners/${id}`, admin, { disabled: true })).status).toBe(200)
    expect((await call(port, 'GET', '/api/v1/runner', { bearer: fresh })).status).toBe(401)
  })

  // ── device prefs (review P1-F1) ────────────────────────────────────────────

  it('runnerPool is kept on a device that is neither hidden nor renamed, and survives unhiding', async () => {
    expect((await pool('d1')).status).toBe(200)
    const row = () => getDb().prepare('SELECT hidden, runner_pool FROM device_prefs WHERE device_id = ?').get('d1')
    expect(row()).toEqual({ hidden: 0, runner_pool: 1 })
    await call(port, 'PUT', '/api/v1/device-prefs', admin, { agent: 'mac-1', deviceId: 'd1', hidden: true })
    await call(port, 'PUT', '/api/v1/device-prefs', admin, { agent: 'mac-1', deviceId: 'd1', hidden: false })
    expect(row()).toEqual({ hidden: 0, runner_pool: 1 })
    await pool('d1', false)
    expect(row()).toBeUndefined()
  })

  // ── builds ────────────────────────────────────────────────────────────────

  it('a runner\'s upload is a scratch build: a day, its own, out of people\'s lists', async () => {
    const a = await createRunner('a')
    const b = await createRunner('b')
    expect((await call(port, 'POST', '/api/v1/apps', admin, { name: 'Scratch', bundle_id_key: 'com.example.scratch', platform: 'ios' })).status).toBe(201)
    const tar = fs.readFileSync(makeAppTarGz(tmpDir, 'ScratchApp', PLIST))
    const up = await call(port, 'POST', '/api/v1/builds', { bearer: a.token }, multipart(tar))
    expect(up.status).toBe(201)
    const id = up.body.id as number
    const row = getDb().prepare(`SELECT scratch, runner_id, uploader_id,
      (delete_after > datetime('now', '+23 hours') AND delete_after <= datetime('now', '+1 day')) AS day FROM builds WHERE id = ?`).get(id)
    expect(row).toEqual({ scratch: 1, runner_id: a.id, uploader_id: null, day: 1 })

    expect((await call(port, 'GET', `/api/v1/builds/${id}`, { bearer: a.token })).status).toBe(200)
    expect((await call(port, 'GET', `/api/v1/builds/${id}`, { bearer: b.token })).status).toBe(404)
    expect((await call(port, 'GET', '/api/v1/builds', { bearer: a.token })).body.items!.map((i) => i.id)).toEqual([id])
    expect((await call(port, 'GET', '/api/v1/builds', { bearer: b.token })).body.items).toEqual([])
    expect((await call(port, 'GET', '/api/v1/builds', admin)).body.items).toEqual([])
    expect((await call(port, 'GET', '/api/v1/builds?scratch=1', admin)).body.items!.map((i) => i.id)).toEqual([id])
    expect((await call(port, 'GET', '/api/v1/builds?scratch=1', { cookie: cookie('QA') })).body.items).toEqual([])
    // The scratch build is not its app's latest.
    const apps = (await call(port, 'GET', '/api/v1/apps', admin)).body.items as Array<Record<string, unknown>>
    expect(apps.map((x) => [x.bundle_id_key, x.latest_build_id ?? null])).toEqual([['com.example.scratch', null]])
    // And a runner's list names nobody: a runner is not a teammate.
    getDb().prepare('UPDATE builds SET scratch = 0, uploader_id = ? WHERE id = ?').run(USERS.Admin, id)
    expect((await call(port, 'GET', '/api/v1/builds', { bearer: a.token })).body.items!.map((i) => i.uploader)).toEqual([null])
  })

  it('a runner\'s upload changes no app: app_id is ignored, and the owner keeps its IDs and platform (review F1)', async () => {
    const r = await createRunner('a')
    const mine = await call(port, 'POST', '/api/v1/apps', admin, { name: 'Mine', bundle_id_key: 'com.person.app', platform: 'ios' })
    expect(mine.status).toBe(201)
    const owner = await call(port, 'POST', '/api/v1/apps', admin, { name: 'Owner', bundle_id_key: 'com.example.scratch', platform: 'android' })
    const tar = fs.readFileSync(makeAppTarGz(tmpDir, 'ScratchApp', PLIST))
    const up = await call(port, 'POST', '/api/v1/builds', { bearer: r.token }, multipart(tar, { app_id: String(mine.body.id) }))
    expect(up.status).toBe(201)
    expect(getDb().prepare('SELECT app_id FROM builds WHERE id = ?').get(up.body.id)).toEqual({ app_id: owner.body.id })
    const apps = (await call(port, 'GET', '/api/v1/apps', admin)).body.items as Array<Record<string, unknown>>
    expect(apps.map((x) => [x.name, x.platform, x.bundle_ids]).sort()).toEqual([
      ['Mine', 'ios', { ios: 'com.person.app', android: null }],
      ['Owner', 'android', { ios: null, android: 'com.example.scratch' }],
    ])
  })

  it('a runner\'s upload of a bundle ID no app has is refused, leaving no app, no build and no file', async () => {
    const r = await createRunner('a')
    const tar = fs.readFileSync(makeAppTarGz(tmpDir, 'ScratchApp', PLIST))
    const up = await call(port, 'POST', '/api/v1/builds', { bearer: r.token }, multipart(tar, { app_id: String(anApp()) }))
    expect(up.status).toBe(404)
    expect(String(up.body.error)).toContain('No app has the bundle ID com.example.scratch')
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM builds').get()).toEqual({ n: 0 })
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM app_bundle_ids WHERE bundle_id = 'com.example.scratch'").get()).toEqual({ n: 0 })
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM apps').get()).toEqual({ n: 1 })
    const dir = path.join(uploadsDir, 'builds')
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([])
  })

  it('a runner\'s build with no readable bundle ID is refused, even when the app collecting those exists', async () => {
    const r = await createRunner('a')
    const unknown = anApp()
    getDb().prepare("INSERT INTO app_bundle_ids (app_id, platform, bundle_id) VALUES (?, 'ios', '__unknown__')").run(unknown)
    for (const [name, plist] of [
      ['NoId', PLIST.replace(/<key>CFBundleIdentifier<\/key><string>[^<]*<\/string>/, '')],
      ['Reserved', PLIST.replace('com.example.scratch', '__unknown__')],
    ] as const) {
      const up = await call(port, 'POST', '/api/v1/builds', { bearer: r.token }, multipart(fs.readFileSync(makeAppTarGz(tmpDir, name, plist))))
      expect(up.status, name).toBe(404)
      expect(String(up.body.error), name).toContain('could not be read')
    }
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM builds').get()).toEqual({ n: 0 })
    const dir = path.join(uploadsDir, 'builds')
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([])
  })

  // ── merge and split: a scratch build follows its bundle ID ─────────────────

  it('merge moves scratch builds with the bundle ID, whatever their platform, and leaves no app behind', async () => {
    const r = await createRunner('a')
    const db = getDb()
    // An app that uses one ID on both platforms but has only its iOS side registered; a runner uploaded its APK.
    const src = (await call(port, 'POST', '/api/v1/apps', admin, { name: 'Src', bundle_id_key: 'com.rn.app', platform: 'ios' })).body.id as number
    const dst = (await call(port, 'POST', '/api/v1/apps', admin, { name: 'Dst', bundle_id_key: 'com.dst.android', platform: 'android' })).body.id as number
    const scratchBuild = (platform: string, bundle: string, appId: number) => Number(db.prepare(
      `INSERT INTO builds (app_id, file_path, platform, bundle_id, scratch, runner_id) VALUES (?, '/x', ?, ?, 1, ?)`,
    ).run(appId, platform, bundle, r.id).lastInsertRowid)
    const apk = scratchBuild('android', 'com.rn.app', src)
    const ipa = scratchBuild('ios', 'com.rn.app', src)

    const m = await call(port, 'POST', `/api/v1/apps/${dst}/merge`, admin, { fromAppId: src, platform: 'ios' })
    expect(m.status).toBe(200)
    expect(m.body.removedAppId).toBe(src)
    const appOf = (id: number) => (db.prepare('SELECT app_id FROM builds WHERE id = ?').get(id) as { app_id: number }).app_id
    expect([appOf(apk), appOf(ipa)]).toEqual([dst, dst])
    expect(db.prepare('SELECT platform FROM apps WHERE id = ?').get(dst)).toEqual({ platform: 'both' })
  })

  it('split moves the scratch builds of the ID that leaves and keeps those of the ID that stays', async () => {
    const r = await createRunner('a')
    const db = getDb()
    const app = (await call(port, 'POST', '/api/v1/apps', admin, { name: 'Two', bundle_id_key: 'com.two.ios', platform: 'ios' })).body.id as number
    db.prepare("INSERT INTO app_bundle_ids (app_id, platform, bundle_id) VALUES (?, 'android', 'com.two.android')").run(app)
    db.prepare("UPDATE apps SET platform = 'both' WHERE id = ?").run(app)
    const add = (platform: string, bundle: string, scratch: 0 | 1) => Number(db.prepare(
      `INSERT INTO builds (app_id, file_path, platform, bundle_id, scratch, runner_id) VALUES (?, '/x', ?, ?, ?, ?)`,
    ).run(app, platform, bundle, scratch, scratch ? r.id : null).lastInsertRowid)
    const keptRelease = add('ios', 'com.two.ios', 0)
    const keptScratch = add('ios', 'com.two.ios', 1)
    const goneRelease = add('android', 'com.two.android', 0)
    const goneScratch = add('android', 'com.two.android', 1)
    // An APK a runner uploaded with the iOS ID (the owner lookup ignores the platform) stays with that ID.
    const strayScratch = add('android', 'com.two.ios', 1)

    const sp = await call(port, 'POST', `/api/v1/apps/${app}/split`, admin, { platform: 'android', name: 'Two Android' })
    expect(sp.status).toBe(200)
    const created = sp.body.appId as number
    const appOf = (id: number) => (db.prepare('SELECT app_id FROM builds WHERE id = ?').get(id) as { app_id: number }).app_id
    expect([keptRelease, keptScratch, strayScratch].map(appOf)).toEqual([app, app, app])
    expect([goneRelease, goneScratch].map(appOf)).toEqual([created, created])
  })

  it('a scratch build makes no platform: it neither widens an app nor lets one platform be split off', async () => {
    const r = await createRunner('a')
    const db = getDb()
    const app = (await call(port, 'POST', '/api/v1/apps', admin, { name: 'Ios', bundle_id_key: 'com.only.ios', platform: 'ios' })).body.id as number
    db.prepare(`INSERT INTO builds (app_id, file_path, platform, bundle_id, scratch, runner_id) VALUES (?, '/x', 'android', 'com.only.ios', 1, ?)`).run(app, r.id)
    const sp = await call(port, 'POST', `/api/v1/apps/${app}/split`, admin, { platform: 'android', name: 'Nope' })
    expect(sp).toMatchObject({ status: 400, body: { error: 'That app has nothing on android' } })
  })

  it('purging a scratch build keeps its runs, detached, for the buildless week (review P1-F3)', async () => {
    const r = await createRunner('a')
    const buildId = Number(getDb().prepare(`INSERT INTO builds (app_id, file_path, platform, scratch, runner_id) VALUES (?, '/nope', 'ios', 1, ?)`).run(anApp(), r.id).lastInsertRowid)
    getDb().prepare(`INSERT INTO flow_runs (id, build_id, holder_client, runner_id, flows_json, flows_total) VALUES ('run-1', ?, 'c', ?, '[]', 0)`).run(buildId, r.id)
    deleteBuildsWithDependents([buildId], { uploadsDir, recordingsDir: tmpDir, runScreenshotsDir: tmpDir, runVideosDir: tmpDir })
    const run = getDb().prepare(`SELECT build_id, delete_after > datetime('now', '+6 days') AS week FROM flow_runs WHERE id = 'run-1'`).get()
    expect(run).toEqual({ build_id: null, week: 1 })
  })

  // ── sockets, on both paths ─────────────────────────────────────────────────

  for (const via of ['loopback', 'tunnel'] as const) {
    describe(`over ${via}`, () => {
      it('an invalid runner token is refused, never treated as anonymous', async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${via === 'loopback' ? port : tunnelPort}`,
          { headers: { authorization: `Bearer tflw_run_${'0'.repeat(64)}` } })
        sockets.push(ws)
        expect(await closedWithin(ws)).toEqual({ code: 1008, reason: WS_RUNNER_REJECT_REASON })
      })

      it('a lease offers only runner-pool devices, and agents:list shows only what the runner holds', async () => {
        const { ws: agentWs, session } = await agent(['d1', 'd2'])
        const { token } = await createRunner('ci')
        const ws = await open(via, { token, client: 'w1' })

        ws.send(JSON.stringify({ type: 'device:lease', requestId: 'l0', payload: { platform: 'ios' } }))
        const none = await waitForType<DeviceLeaseRefused>(ws, 'device:lease-refused')
        expect(none).toMatchObject({ requestId: 'l0', reason: 'no-device' })

        await pool('d2')
        ws.send(JSON.stringify({ type: 'device:lease', requestId: 'l1', payload: { platform: 'ios' } }))
        const leased = await waitForType<DeviceLeased>(ws, 'device:leased')
        expect(leased).toMatchObject({ requestId: 'l1', deviceId: 'd2', sessionId: session.get('d2') })
        await waitForType<DeviceBoot>(agentWs, 'device:boot')

        ws.send(JSON.stringify({ type: 'agents:list' }))
        const listed = await waitForType<AgentsListed>(ws, 'agents:listed')
        expect(listed.sessions.flatMap((s) => s.devices.map((d) => d.id))).toEqual(['d2'])
      })

      it('a message outside the role is answered runner:refused and the socket stays open', async () => {
        const { session } = await agent(['d1'])
        const { token } = await createRunner('ci')
        const ws = await open(via, { token })
        for (const type of ['session:start', 'device:boot', 'watch:start', 'session:end']) {
          ws.send(JSON.stringify({ type, sessionId: session.get('d1'), requestId: `r-${type}`, payload: { deviceId: 'd1' } }))
          const r = await waitForType<RunnerRefused>(ws, 'runner:refused')
          expect(r).toMatchObject({ refusedType: type, sessionId: session.get('d1') })
        }
        expect(await closedWithin(ws, 200)).toBeNull()
        ws.send(JSON.stringify({ type: 'agents:list' }))
        await waitForType<AgentsListed>(ws, 'agents:listed')
      })

      it('an allowed message to a device the runner does not hold is refused', async () => {
        const { session } = await agent(['d1'])
        const { token } = await createRunner('ci')
        const ws = await open(via, { token })
        ws.send(JSON.stringify({ type: 'input:touch:end', sessionId: session.get('d1'), requestId: 'i1', payload: { x: 0.5, y: 0.5 } }))
        expect(await waitForType<RunnerRefused>(ws, 'runner:refused')).toMatchObject({ refusedType: 'input:touch:end', requestId: 'i1' })
        ws.send(JSON.stringify({ type: 'device:shutdown', sessionId: session.get('d1'), requestId: 's1', payload: { deviceId: 'd1' } }))
        expect(await waitForType<RunnerRefused>(ws, 'runner:refused')).toMatchObject({ refusedType: 'device:shutdown' })
      })

      it('another runner\'s scratch build is not found, on a device the runner holds (review P1-F2)', async () => {
        await agent(['d1'])
        await pool('d1')
        const mine = await createRunner('mine')
        const other = await createRunner('other')
        const foreign = Number(getDb().prepare(`INSERT INTO builds (app_id, file_path, platform, bundle_id, scratch, runner_id) VALUES (?, '/x', 'ios', 'com.x', 1, ?)`).run(anApp(), other.id).lastInsertRowid)
        const ws = await open(via, { token: mine.token })
        ws.send(JSON.stringify({ type: 'device:lease', requestId: 'l1', payload: { buildId: foreign } }))
        expect(await waitForType<DeviceLeaseRefused>(ws, 'device:lease-refused')).toMatchObject({ reason: 'bad-request' })
        ws.send(JSON.stringify({ type: 'device:lease', requestId: 'l2', payload: { platform: 'ios' } }))
        const { sessionId } = await waitForType<DeviceLeased>(ws, 'device:leased')
        ws.send(JSON.stringify({ type: 'app:install', sessionId, requestId: 'a1', buildId: foreign }))
        expect(await waitForType<AppInstallError>(ws, 'app:install-error')).toMatchObject({ requestId: 'a1', message: 'Build not found' })
      })

      it('a runner reads the screen only of a device it holds', async () => {
        const { session } = await agent(['d1'])
        const { token } = await createRunner('ci')
        const r = await call(port, 'GET', `/api/v1/sessions/${session.get('d1')}/ui-tree`, { bearer: token })
        expect(r.status).toBe(403)
      })

      it('disabling the runner closes its socket', async () => {
        const { id, token } = await createRunner('ci')
        const ws = await open(via, { token })
        const closed = closedWithin(ws)
        await call(port, 'PATCH', `/api/v1/runners/${id}`, admin, { disabled: true })
        expect((await closed)?.code).toBe(1008)
      })

      it('a runner\'s run is its own, lives while its socket is open, and ends with it', async () => {
        const { id, token } = await createRunner('ci')
        const ws = await open(via, { token, client: 'run-client' })
        const created = await call(port, 'POST', '/api/v1/runs', { bearer: token }, { client: 'run-client', flows: [{ name: 'login' }] })
        expect(created.status).toBe(201)
        const runId = created.body.id as string
        expect(getDb().prepare('SELECT created_by, runner_id, status FROM flow_runs WHERE id = ?').get(runId))
          .toEqual({ created_by: null, runner_id: id, status: 'running' })
        // Another runner may not write to it.
        const other = await createRunner('other')
        expect((await call(port, 'POST', `/api/v1/runs/${runId}/finish`, { bearer: other.token }, { status: 'passed' })).status).toBe(403)
        // The orphan sweep sees the runner's socket.
        getDb().prepare(`UPDATE flow_runs SET last_activity_at = datetime('now', '-1 hour') WHERE id = ?`).run(runId)
        await call(port, 'GET', '/api/v1/runs', admin)
        expect((getDb().prepare('SELECT status FROM flow_runs WHERE id = ?').get(runId) as { status: string }).status).toBe('running')
        const listed = await call(port, 'GET', `/api/v1/runs/${runId}`, admin)
        expect(listed.body).toMatchObject({ createdBy: 'runner: ci' })
        ws.close()
        await closedWithin(ws)
        await new Promise((r) => setTimeout(r, 100))
        expect((getDb().prepare('SELECT status FROM flow_runs WHERE id = ?').get(runId) as { status: string }).status).toBe('aborted')
      })
    })
  }

  it('a socket with no token on loopback is unchanged: anonymous, any eligible device', async () => {
    await agent(['d1'])
    const ws = await open('loopback')
    ws.send(JSON.stringify({ type: 'device:lease', requestId: 'l1', payload: { platform: 'ios' } }))
    expect(await waitForType<DeviceLeased>(ws, 'device:leased')).toMatchObject({ deviceId: 'd1' })
  })
})
