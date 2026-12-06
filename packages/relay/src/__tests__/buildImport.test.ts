import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import http from 'http'
import net from 'net'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { isBlockedAddress } from '../lib/webhookUrl'
import type { LookupFn } from '../lib/safeHttp'
import { downloadBuild, resolveImportFilename, ImportError, MAX_IMPORT_REDIRECTS, type DownloadOptions } from '../lib/buildImport'

// Sources listen on 127.0.0.1, which the real policy blocks; names are pointed there through an injected lookup and
// the policy lets 127.0.0.1 through. Tests about blocking keep the metadata address blocked.
const LOOPBACK: LookupFn = async () => [{ address: '127.0.0.1', family: 4 }]
const permitLoopback = (ip: string) => ip !== '127.0.0.1' && isBlockedAddress(ip)
const refuseName = (n: string) => (/\.(zip|apk)$/.test(n) ? null : 'Only .app.zip / .tar.gz (iOS) or .apk (Android) files allowed')

const servers: http.Server[] = []
let destDir: string

beforeEach(() => { destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-import-')) })
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => { s.closeAllConnections(); return new Promise<void>((r) => s.close(() => r())) }))
  fs.rmSync(destDir, { recursive: true, force: true })
})

function source(handler: http.RequestListener): Promise<{ port: number; seen: http.IncomingHttpHeaders[]; paths: string[] }> {
  const seen: http.IncomingHttpHeaders[] = []
  const paths: string[] = []
  const server = http.createServer((req, res) => { seen.push(req.headers); paths.push(req.url ?? ''); handler(req, res) })
  servers.push(server)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, seen, paths })))
}

const opts = (url: string, extra: Partial<DownloadOptions> = {}): DownloadOptions => ({
  url, destDir, maxBytes: 1024, stallMs: 100, totalMs: 2000, refuseName,
  lookup: LOOPBACK, isBlocked: permitLoopback, ...extra,
})

async function rejection(p: Promise<unknown>): Promise<ImportError> {
  try { await p } catch (e) { if (e instanceof ImportError) return e; throw e }
  throw new Error('expected a rejection')
}

const leftFiles = () => fs.readdirSync(destDir)

describe('resolveImportFilename', () => {
  const u = new URL('https://bucket.example.com/builds/MyApp.app.zip?X-Amz-Signature=abc')
  it('prefers the explicit name, then Content-Disposition, then the last path segment', () => {
    expect(resolveImportFilename('given.apk', 'attachment; filename="cd.apk"', u)).toBe('given.apk')
    expect(resolveImportFilename(undefined, 'attachment; filename="cd.apk"', u)).toBe('cd.apk')
    expect(resolveImportFilename(undefined, "attachment; filename*=UTF-8''star%20name.apk", u)).toBe('star name.apk')
    expect(resolveImportFilename(undefined, undefined, u)).toBe('MyApp.app.zip')
    expect(resolveImportFilename('', undefined, u)).toBe('MyApp.app.zip')
  })
})

describe('downloadBuild', () => {
  it('downloads a 200 body into destDir', async () => {
    const { port } = await source((_q, res) => res.end('APKBYTES'))
    const out = await downloadBuild(opts(`http://ci.test:${port}/out/app-debug.apk`))
    expect(out.originalName).toBe('app-debug.apk')
    expect(path.dirname(out.savedPath)).toBe(destDir)
    expect(path.basename(out.savedPath)).toMatch(/^\d+-[0-9a-f]{8}_app-debug\.apk$/)
    expect(fs.readFileSync(out.savedPath, 'utf8')).toBe('APKBYTES')
  })

  it('unknown kind names the filename field and downloads nothing', async () => {
    const { port } = await source((_q, res) => res.end('x'.repeat(10)))
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/artifacts/1/download`)))
    expect(e.status).toBe(400)
    expect(e.message).toContain('"filename"')
    expect(leftFiles()).toEqual([])
  })

  it('follows a relative redirect', async () => {
    const { port } = await source((q, res) => {
      if (q.url === '/start') { res.writeHead(302, { Location: '/real/app.apk' }); return res.end() }
      res.end('OK')
    })
    const out = await downloadBuild(opts(`http://ci.test:${port}/start`))
    expect(out.originalName).toBe('app.apk')
  })

  it('refuses more than the redirect limit', async () => {
    const { port, paths } = await source((q, res) => {
      const n = Number(q.url?.slice(1) ?? '0')
      res.writeHead(302, { Location: `/${n + 1}` }); res.end()
    })
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/0`)))
    expect(e.status).toBe(400)
    expect(e.message).toMatch(/too many redirects/i)
    expect(paths.length).toBe(MAX_IMPORT_REDIRECTS + 1)
  })

  it('redirect to a blocked address is refused', async () => {
    const { port } = await source((_q, res) => { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' }); res.end() })
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/a.apk`)))
    expect(e.status).toBe(400)
  })

  it('keeps authorization on the same origin and drops it on another', async () => {
    const second = await source((_q, res) => res.end('OK'))
    const first = await source((q, res) => {
      if (q.url === '/a') { res.writeHead(302, { Location: '/b' }); return res.end() }
      res.writeHead(302, { Location: `http://other.test:${second.port}/app.apk` }); res.end()
    })
    await downloadBuild(opts(`http://ci.test:${first.port}/a`, { authorization: 'Bearer TOKEN' }))
    expect(first.seen.map((h) => h.authorization)).toEqual(['Bearer TOKEN', 'Bearer TOKEN'])
    expect(second.seen[0].authorization).toBeUndefined()
  })

  it('oversize by Content-Length is 413 and leaves nothing', async () => {
    const { port } = await source((_q, res) => { res.writeHead(200, { 'Content-Length': '1025' }); res.end('x'.repeat(1025)) })
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/a.apk`)))
    expect(e.status).toBe(413)
    expect(leftFiles()).toEqual([])
  })

  it('oversize by stream is 413 and leaves nothing', async () => {
    const { port } = await source((_q, res) => {
      res.writeHead(200) // chunked, no length
      res.write('x'.repeat(600)); setTimeout(() => res.end('x'.repeat(600)), 10)
    })
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/a.apk`)))
    expect(e.status).toBe(413)
    expect(leftFiles()).toEqual([])
  })

  it('a stalled source is 502 and leaves nothing', async () => {
    const { port } = await source((_q, res) => { res.writeHead(200); res.write('x') })
    const started = Date.now()
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/a.apk`)))
    expect(e.status).toBe(502)
    expect(e.message).toMatch(/stalled/i)
    expect(Date.now() - started).toBeLessThan(1500)
    expect(leftFiles()).toEqual([])
  })

  it('a non-2xx source is 502 naming the status', async () => {
    const { port } = await source((_q, res) => { res.writeHead(404); res.end('secret body') })
    const e = await rejection(downloadBuild(opts(`http://ci.test:${port}/a.apk`)))
    expect(e.status).toBe(502)
    expect(e.message).toContain('404')
    expect(e.message).not.toContain('secret body')
  })

  it('errors never echo the query string or authorization', async () => {
    const { port } = await source((_q, res) => { res.writeHead(403); res.end() })
    const refused = await rejection(downloadBuild(opts(`http://ci.test:${port}/a.apk?X-Amz-Signature=SECRET`, { authorization: 'Bearer TOKEN' })))
    const closed = await rejection(downloadBuild(opts('http://ci.test:1/a.apk?X-Amz-Signature=SECRET', { authorization: 'Bearer TOKEN' })))
    for (const e of [refused, closed]) {
      expect(e.status).toBe(502)
      expect(e.message).not.toContain('SECRET')
      expect(e.message).not.toContain('TOKEN')
    }
  })

  it("the caller's signal aborts the download and leaves nothing", async () => {
    const { port } = await source((_q, res) => { res.writeHead(200); res.write('x') })
    const caller = new AbortController()
    const p = downloadBuild(opts(`http://ci.test:${port}/a.apk`, { signal: caller.signal, stallMs: 5000 }))
    setTimeout(() => caller.abort(), 50)
    await expect(p).rejects.toBeInstanceOf(ImportError)
    expect(leftFiles()).toEqual([])
  })

  it('an invalid URL is 400', async () => {
    expect((await rejection(downloadBuild(opts('not a url')))).status).toBe(400)
    expect((await rejection(downloadBuild(opts('ftp://ci.test/a.apk')))).status).toBe(400)
  })
})
