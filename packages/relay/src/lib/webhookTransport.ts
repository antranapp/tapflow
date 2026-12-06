import http from 'http'
import https from 'https'
import net from 'net'
import { isBlockedAddress } from './webhookUrl.js'
import { gatedLookup, BlockedDestinationError, type LookupFn } from './safeHttp.js'

// The destination rules moved to safeHttp.ts, shared with build import; re-exported so callers keep their imports.
export { BlockedDestinationError, type LookupFn }

// Minimal fetch shape so tests can inject a fake without pulling in DOM lib types.
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>

// Only drained, never read for meaning, so a receiver can't make the relay buffer a large reply.
const MAX_RESPONSE_BYTES = 64 * 1024

/**
 * Webhook delivery transport. Unlike global fetch it judges the addresses a hostname resolves to, and
 * the socket connects only to addresses that passed: the check runs inside the connection's own
 * `lookup`, so there is no second resolution for DNS rebinding to answer differently. It never
 * follows redirects — node's http client doesn't — so a 3xx comes back as a non-ok response instead of
 * a hop to wherever the receiver points.
 */
export function createSafeFetch(
  opts: { lookup?: LookupFn; isBlocked?: (ip: string) => boolean } = {}
): FetchLike {
  const isBlocked = opts.isBlocked ?? isBlockedAddress
  const lookup = gatedLookup(opts)

  return (url, init) =>
    new Promise((resolvePromise, reject) => {
      const u = new URL(url)
      const host = u.hostname.replace(/^\[|\]$/g, '')
      // net.connect skips `lookup` for an IP literal, so a literal is judged here.
      if (net.isIP(host) && isBlocked(host)) return reject(new BlockedDestinationError(host, host))
      // A row written before registration refused these must not leak them as an Authorization header.
      if (u.username || u.password) return reject(new Error('webhook URL must not contain credentials'))

      const client = u.protocol === 'https:' ? https : http
      const req = client.request(
        u,
        {
          method: init.method,
          // fetch sent a User-Agent and Accept on its own, and edge WAFs commonly refuse a request with no
          // User-Agent at all.
          headers: {
            'User-Agent': 'tapflow-webhook',
            Accept: '*/*',
            ...init.headers,
            'Content-Length': String(Buffer.byteLength(init.body)),
          },
          lookup,
          signal: init.signal,
          // A pooled socket would skip the lookup; every delivery resolves and is judged afresh.
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (c: Buffer) => {
            if (size < MAX_RESPONSE_BYTES) chunks.push(c)
            size += c.length
          })
          res.on('error', reject)
          res.on('end', () => {
            const status = res.statusCode ?? 0
            const body = Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString()
            resolvePromise({ ok: status >= 200 && status < 300, status, text: async () => body })
          })
        }
      )
      req.on('error', reject)
      req.end(init.body)
    })
}
