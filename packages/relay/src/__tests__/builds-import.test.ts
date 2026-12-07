import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import http from 'http'
import net from 'net'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { RelayServer } from '../RelayServer'
import { initDb, getDb, closeDb } from '../db'
import { makePasswordHash } from '../api/auth'
import { signJwt, hashPat } from '../middleware/auth'
import { handleImportBuild, handleUploadBuild, ingestBuildFile } from '../api/builds'
import { isBlockedAddress } from '../lib/webhookUrl'
import type { LookupFn } from '../lib/safeHttp'
import { makeAppZip } from './helpers/zipFixture'
import { assertArchiveTools } from './helpers/archivePrereqs'
import { thinMacho, PLATFORM_IOS, PLATFORM_IOSSIMULATOR } from './helpers/machoFixture'

const XML_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.imported</string>
  <key>CFBundleShortVersionString</key><string>3.0.0</string>
  <key>CFBundleVersion</key><string>7</string>
  <key>CFBundleDisplayName</key><string>Imported App</string>
</dict></plist>`

const LOOPBACK: LookupFn = async () => [{ address: '127.0.0.1', family: 4 }]
const permitLoopback = (ip: string) => ip !== '127.0.0.1' && isBlockedAddress(ip)

const DEV_COOKIE = () => `tapflow_token=${signJwt({ userId: 1, email: 'dev@example.com', role: 'Developer' })}`
const VIEWER_COOKIE = () => `tapflow_token=${signJwt({ userId: 2, email: 'viewer@example.com', role: 'Viewer' })}`
const VIEW_PAT = 'tflw_pat_import_view_only'
const RUNNER_TOKEN = `tflw_run_${'a1'.repeat(32)}`

type Reply = { status: number; body: Record<string, unknown> }

function send(port: number, method: string, urlPath: string, headers: Record<string, string>, body: Buffer | string): Promise<Reply> {
  const data = typeof body === 'string' ? Buffer.from(body) : body
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: { ...headers, 'Content-Length': data.length } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown> }))
    })
    req.on('error', reject)
    req.end(data)
  })
}

const importJson = (port: number, headers: Record<string, string>, payload: unknown) =>
  send(port, 'POST', '/api/v1/builds/import', { 'Content-Type': 'application/json', ...headers }, JSON.stringify(payload))

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
}
const close = (s: http.Server) => { s.closeAllConnections(); return new Promise<void>((r) => s.close(() => r())) }

let dbDir: string
let fixtureDir: string
let uploadsDir: string
let zipBytes: Buffer

beforeAll(() => {
  assertArchiveTools(['unzip'])
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-import-db-'))
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-import-fix-'))
  initDb(path.join(dbDir, 'test.db'))
  const db = getDb()
  db.prepare('INSERT INTO users (id, email, display_name, role, password_hash) VALUES (?, ?, ?, ?, ?)')
    .run(1, 'dev@example.com', 'Dev', 'Developer', makePasswordHash('password123'))
  db.prepare('INSERT INTO users (id, email, display_name, role, password_hash) VALUES (?, ?, ?, ?, ?)')
    .run(2, 'viewer@example.com', 'Viewer', 'Viewer', makePasswordHash('password123'))
  db.prepare('INSERT INTO personal_access_tokens (user_id, name, token_hash, scope) VALUES (?, ?, ?, ?)')
    .run(1, 'view', hashPat(VIEW_PAT), 'view')
  db.prepare("INSERT INTO runners (id, label) VALUES (1, 'ci')").run()
  db.prepare('INSERT INTO runner_tokens (runner_id, token_hash) VALUES (1, ?)').run(hashPat(RUNNER_TOKEN))
  zipBytes = fs.readFileSync(makeAppZip(fixtureDir, 'ImportedApp', XML_PLIST, thinMacho({ platform: PLATFORM_IOSSIMULATOR })))
})

afterAll(() => {
  closeDb()
  if (dbDir) fs.rmSync(dbDir, { recursive: true, force: true })
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true })
})

beforeEach(() => { uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-import-up-')) })
afterEach(() => { fs.rmSync(uploadsDir, { recursive: true, force: true }) })

const storedFiles = () => {
  const dir = path.join(uploadsDir, 'builds')
  return fs.existsSync(dir) ? fs.readdirSync(dir) : []
}
const buildCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM builds').get() as { n: number }).n

describe('POST /api/v1/builds/import through RelayServer', () => {
  let server: RelayServer
  let port: number

  beforeEach(async () => {
    server = new RelayServer({ port: 0, uploadsDir })
    await server.start()
    port = (server.address() as { port: number }).port
  })
  afterEach(async () => { await server.stop() })

  it('is routed and judges the destination with the real rules', async () => {
    const r = await importJson(port, { Cookie: DEV_COOKIE() }, { url: 'http://169.254.169.254/MyApp.app.zip' })
    expect(r.status).toBe(400)
    expect(String(r.body.error)).toMatch(/metadata/)
  })

  it('missing url is 400', async () => {
    const r = await importJson(port, { Cookie: DEV_COOKIE() }, { filename: 'a.apk' })
    expect(r).toEqual({ status: 400, body: { error: 'url is required' } })
  })

  it.each([{ body: null }, { body: [] }, { body: 42 }])('reports a missing url for $body', async ({ body }) => {
    const r = await importJson(port, { Cookie: DEV_COOKIE() }, body)
    expect(r).toEqual({ status: 400, body: { error: 'url is required' } })
  })

  it('reports invalid JSON syntax separately', async () => {
    const r = await send(port, 'POST', '/api/v1/builds/import', {
      'Content-Type': 'application/json', Cookie: DEV_COOKIE(),
    }, '{')
    expect(r).toEqual({ status: 400, body: { error: 'Body must be JSON' } })
  })

  it('a Viewer gets 403', async () => {
    const r = await importJson(port, { Cookie: VIEWER_COOKIE() }, { url: 'https://example.com/a.apk' })
    expect(r.status).toBe(403)
  })

  it('a PAT without builds:write gets 403', async () => {
    const r = await importJson(port, { Authorization: `Bearer ${VIEW_PAT}` }, { url: 'https://example.com/a.apk' })
    expect(r.status).toBe(403)
  })

  it('no credential gets 401', async () => {
    const r = await importJson(port, {}, { url: 'https://example.com/a.apk' })
    expect(r.status).toBe(401)
  })
})

describe('handleImportBuild against a local source', () => {
  let relay: http.Server
  let relayPort: number
  let src: http.Server
  let srcPort: number
  let srcHandler: http.RequestListener

  beforeEach(async () => {
    relay = http.createServer((req, res) => {
      if (req.url === '/api/v1/builds/import') {
        void handleImportBuild(req, res, uploadsDir, { lookup: LOOPBACK, isBlocked: permitLoopback, stallMs: 2000, totalMs: 5000 })
      } else {
        handleUploadBuild(req, res, uploadsDir)
      }
    })
    relayPort = await listen(relay)
    srcHandler = (_q, res) => { res.writeHead(200, { 'Content-Length': zipBytes.length }); res.end(zipBytes) }
    src = http.createServer((q, res) => srcHandler(q, res))
    srcPort = await listen(src)
  })
  afterEach(async () => { await close(relay); await close(src) })

  it('returns the same 201 shape as an upload of the same file', async () => {
    const boundary = 'IMP'
    const multipart = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ImportedApp.app.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      zipBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const uploaded = await send(relayPort, 'POST', '/api/v1/builds', { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Cookie: DEV_COOKIE() }, multipart)
    const imported = await importJson(relayPort, { Cookie: DEV_COOKIE() }, {
      url: `http://ci.test:${srcPort}/artifacts/ImportedApp.app.zip?sig=x`, label: 'task-123', app_id: uploaded.body.app_id,
    })
    expect(uploaded.status).toBe(201)
    expect(imported.status).toBe(201)
    expect(Object.keys(imported.body).sort()).toEqual(Object.keys(uploaded.body).sort())
    expect(imported.body).toMatchObject({ bundle_id: 'com.example.imported', version_name: '3.0.0', build_number: '7', platform: 'ios', version_label: 'task-123', app_id: uploaded.body.app_id })
    const row = getDb().prepare('SELECT bundle_id FROM builds_effective WHERE id = ?').get(imported.body.id) as { bundle_id: string } | undefined
    expect(row?.bundle_id).toBe('com.example.imported')
  })

  it('rejects a device-only iOS archive with the upload validation error', async () => {
    const zipPath = makeAppZip(fixtureDir, 'DeviceApp', XML_PLIST, thinMacho({ platform: PLATFORM_IOS }))
    srcHandler = (_req, res) => res.end(fs.readFileSync(zipPath))
    const r = await importJson(relayPort, { Cookie: DEV_COOKIE() }, {
      url: `http://ci.test:${srcPort}/DeviceApp.app.zip`,
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/device-only slices/)
  })

  it('a runner\'s import of a bundle ID no app has is refused, leaving no app, no build and no file', async () => {
    getDb().exec("DELETE FROM builds; DELETE FROM app_bundle_ids WHERE bundle_id = 'com.example.imported'")
    const apps = () => (getDb().prepare('SELECT COUNT(*) AS n FROM apps').get() as { n: number }).n
    const before = apps()
    const r = await importJson(relayPort, { Authorization: `Bearer ${RUNNER_TOKEN}` }, { url: `http://ci.test:${srcPort}/ImportedApp.app.zip` })
    expect(r.status).toBe(404)
    expect(String(r.body.error)).toContain('No app has the bundle ID com.example.imported')
    expect(buildCount()).toBe(0)
    expect(apps()).toBe(before)
    expect(storedFiles()).toEqual([])
  })

  it('a runner\'s import is a scratch build of its own, and changes no app whatever app_id says', async () => {
    getDb().exec("DELETE FROM builds; DELETE FROM app_bundle_ids WHERE bundle_id = 'com.example.imported'")
    const owner = Number(getDb().prepare("INSERT INTO apps (name, platform) VALUES ('Owner', 'ios')").run().lastInsertRowid)
    getDb().prepare("INSERT INTO app_bundle_ids (app_id, platform, bundle_id) VALUES (?, 'ios', 'com.example.imported')").run(owner)
    const mine = Number(getDb().prepare("INSERT INTO apps (name, platform) VALUES ('Mine', 'android')").run().lastInsertRowid)
    const r = await importJson(relayPort, { Authorization: `Bearer ${RUNNER_TOKEN}` }, {
      url: `http://ci.test:${srcPort}/ImportedApp.app.zip`, app_id: mine,
    })
    expect(r.status).toBe(201)
    expect(r.body.app_id).toBe(owner)
    const row = getDb().prepare(`SELECT scratch, runner_id, uploader_id, delete_after IS NOT NULL AS expires FROM builds WHERE id = ?`).get(r.body.id)
    expect(row).toEqual({ scratch: 1, runner_id: 1, uploader_id: null, expires: 1 })
    expect(getDb().prepare('SELECT platform FROM apps WHERE id = ?').get(mine)).toEqual({ platform: 'android' })
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM app_bundle_ids WHERE app_id = ?').get(mine)).toEqual({ n: 0 })
  })

  it('a runner disabled while its import downloads gets 401, no build and no file', async () => {
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    srcHandler = (_q, res) => {
      res.writeHead(200, { 'Content-Length': zipBytes.length })
      const half = zipBytes.length >> 1
      res.write(zipBytes.subarray(0, half))
      void held.then(() => res.end(zipBytes.subarray(half)))
    }
    const before = buildCount()
    const pending = importJson(relayPort, { Authorization: `Bearer ${RUNNER_TOKEN}` }, { url: `http://ci.test:${srcPort}/ImportedApp.app.zip` })
    await new Promise((r) => setTimeout(r, 100))
    getDb().prepare("UPDATE runners SET disabled_at = datetime('now') WHERE id = 1").run()
    release()
    try {
      expect((await pending).status).toBe(401)
      expect(buildCount()).toBe(before)
      expect(storedFiles()).toEqual([])
    } finally {
      getDb().prepare('UPDATE runners SET disabled_at = NULL WHERE id = 1').run()
    }
  })

  it('a refused archive leaves no file and no row', async () => {
    srcHandler = (_q, res) => res.end('not a zip')
    const before = buildCount()
    const r = await importJson(relayPort, { Cookie: DEV_COOKIE() }, { url: `http://ci.test:${srcPort}/Broken.app.zip` })
    expect(r.status).toBe(400)
    expect(storedFiles()).toEqual([])
    expect(buildCount()).toBe(before)
  })

  it('client abort removes partial file', async () => {
    let hit!: () => void
    const sourceHit = new Promise<void>((r) => { hit = r })
    srcHandler = (_q, res) => { res.writeHead(200); res.write('x'.repeat(64)); hit() }
    const before = buildCount()
    const body = JSON.stringify({ url: `http://ci.test:${srcPort}/Slow.app.zip` })
    const req = http.request({ hostname: '127.0.0.1', port: relayPort, path: '/api/v1/builds/import', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Cookie: DEV_COOKIE() } })
    req.on('error', () => {})
    req.end(body)
    await sourceHit
    await new Promise((r) => setTimeout(r, 50))
    req.destroy()
    const deadline = Date.now() + 1000
    while (storedFiles().length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    expect(storedFiles()).toEqual([])
    expect(buildCount()).toBe(before)
  })
})

describe('ingestBuildFile', () => {
  it('removes the file when storing the build throws', async () => {
    const dir = path.join(uploadsDir, 'builds')
    fs.mkdirSync(dir, { recursive: true })
    const saved = path.join(dir, 'Throws.app.zip')
    fs.writeFileSync(saved, zipBytes)
    // No user 9999: the uploader foreign key makes the insert throw.
    await expect(ingestBuildFile(saved, 'Throws.app.zip', {}, 9999)).rejects.toThrow()
    expect(fs.existsSync(saved)).toBe(false)
  })
})
