import { describe, it, expect, afterEach } from 'vitest'
import http from 'http'
import net from 'net'
import { isBlockedAddress } from '../lib/webhookUrl'
import { assertSafeUrl, safeGet, BlockedDestinationError, type LookupFn } from '../lib/safeHttp'

// The only address a test can listen on is loopback, which the policy blocks. A permitted name is pointed at
// 127.0.0.1 through an injected lookup, and the policy lets 127.0.0.1 through for those tests only.
const LOOPBACK: LookupFn = async () => [{ address: '127.0.0.1', family: 4 }]
const permitLoopback = (ip: string) => ip !== '127.0.0.1' && isBlockedAddress(ip)

const servers: http.Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

function source(handler: http.RequestListener): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = []
  const server = http.createServer((req, res) => { hits.push(req.url ?? ''); handler(req, res) })
  servers.push(server)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, hits })))
}

const init = () => ({ headers: {}, signal: AbortSignal.timeout(2000) })

describe('safeGet', () => {
  it('rejects a blocked literal without connecting', async () => {
    await expect(safeGet(new URL('http://169.254.169.254/x'), init())).rejects.toBeInstanceOf(BlockedDestinationError)
  })

  it('rejects a name that resolves only to blocked addresses', async () => {
    const { port, hits } = await source((_q, res) => res.end('x'))
    await expect(safeGet(new URL(`http://artifacts.test:${port}/x`), init(), { lookup: LOOPBACK }))
      .rejects.toBeInstanceOf(BlockedDestinationError)
    expect(hits).toEqual([])
  })

  it('returns a 3xx without following it', async () => {
    const { port, hits } = await source((_q, res) => { res.writeHead(302, { Location: '/other' }); res.end() })
    const res = await safeGet(new URL(`http://artifacts.test:${port}/x`), init(), { lookup: LOOPBACK, isBlocked: permitLoopback })
    res.resume()
    expect(res.statusCode).toBe(302)
    expect(hits).toEqual(['/x'])
  })

  it('streams a 200 body', async () => {
    const { port } = await source((_q, res) => res.end('payload'))
    const res = await safeGet(new URL(`http://artifacts.test:${port}/x`), init(), { lookup: LOOPBACK, isBlocked: permitLoopback })
    const chunks: Buffer[] = []
    for await (const c of res) chunks.push(c as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe('payload')
  })
})

describe('assertSafeUrl', () => {
  it('rejects userinfo, non-http schemes and localhost names', () => {
    for (const raw of ['http://user:pass@ci.example.com/a', 'ftp://ci.example.com/a', 'http://localhost:4000/a', 'http://x.localhost/a']) {
      expect(() => assertSafeUrl(new URL(raw), {}), raw).toThrow()
    }
  })

  it('allows LAN and public hosts', () => {
    for (const raw of ['http://192.168.1.10/a.zip', 'https://bucket.s3.amazonaws.com/a.zip', 'http://ci.internal:8080/a']) {
      expect(() => assertSafeUrl(new URL(raw), {}), raw).not.toThrow()
    }
  })
})
