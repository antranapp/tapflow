import dns from 'dns'
import http from 'http'
import https from 'https'
import net from 'net'
import { isBlockedAddress } from './webhookUrl.js'

/**
 * Outbound requests to an address someone else chose: webhook deliveries and build imports. The destination rules
 * live here once, so both features refuse the same addresses (`isBlockedAddress`: loopback, link-local and the
 * cloud metadata service; private LAN is allowed, since self-hosted CI lives there).
 *
 * The check runs inside the connection's own `lookup`, so the socket connects only to an address that passed and
 * there is no second resolution for DNS rebinding to answer differently. Pooled sockets are off for the same reason:
 * a reused socket would skip the lookup.
 */

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>

export interface SafeDeps {
  lookup?: LookupFn
  isBlocked?: (ip: string) => boolean
}

const systemLookup: LookupFn = (hostname) => dns.promises.lookup(hostname, { all: true })

export class BlockedDestinationError extends Error {
  constructor(host: string, address: string) {
    super(`${host} resolves to ${address}, a loopback or metadata address`)
    this.name = 'BlockedDestinationError'
  }
}

type LookupCallback = (err: Error | null, address: string | dns.LookupAddress[], family?: number) => void

export function gatedLookup(deps: SafeDeps): net.LookupFunction {
  const resolve = deps.lookup ?? systemLookup
  const isBlocked = deps.isBlocked ?? isBlockedAddress
  const lookup = (hostname: string, options: dns.LookupOptions, callback: LookupCallback): void => {
    resolve(hostname).then(
      (answers) => {
        if (answers.length === 0) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }), '')
        // Blocked answers are dropped rather than failing the name: macOS answers a LAN host's `.local`
        // name with its fe80:: address next to its 192.168.x one, and that host is a destination this
        // feature exists for. Dropping is safe because only what survives is handed to the socket.
        const permitted = answers.filter((a) => !isBlocked(a.address))
        if (permitted.length === 0) return callback(new BlockedDestinationError(hostname, answers[0].address), '')
        const wanted = options.family === 4 || options.family === 6 ? permitted.filter((a) => a.family === options.family) : permitted
        if (wanted.length === 0) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }), '')
        if (options.all) return callback(null, wanted)
        callback(null, wanted[0].address, wanted[0].family)
      },
      (err: Error) => callback(err, '')
    )
  }
  return lookup as unknown as net.LookupFunction
}

/**
 * What can be judged from the URL alone. An IP literal is judged here because `net.connect` skips `lookup` for one;
 * a name is judged at connect time by `gatedLookup`.
 */
export function assertSafeUrl(u: URL, deps: SafeDeps): void {
  const isBlocked = deps.isBlocked ?? isBlockedAddress
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('URL must use http or https')
  // node's http client would turn userinfo into an Authorization header.
  if (u.username || u.password) throw new Error('URL must not contain credentials')
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  // RFC 6761 reserves localhost and every name under it for loopback, with no DNS involved.
  if (host === 'localhost' || host.endsWith('.localhost')) throw new BlockedDestinationError(host, 'loopback')
  if (net.isIP(host) && isBlocked(host)) throw new BlockedDestinationError(host, host)
}

/** One GET. Never follows a redirect: a 3xx comes back to the caller, which judges the next hop itself. */
export function safeGet(
  url: URL,
  init: { headers: Record<string, string>; signal: AbortSignal },
  deps: SafeDeps = {},
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    try {
      assertSafeUrl(url, deps)
    } catch (err) {
      return reject(err)
    }
    const client = url.protocol === 'https:' ? https : http
    const req = client.request(url, {
      method: 'GET',
      headers: { 'User-Agent': 'tapflow-build-import', Accept: '*/*', ...init.headers },
      lookup: gatedLookup(deps),
      signal: init.signal,
      agent: false,
    }, resolve)
    req.on('error', reject)
    req.end()
  })
}
