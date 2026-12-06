import fs from 'fs'
import path from 'path'
import http from 'http'
import { randomUUID } from 'crypto'
import { PassThrough, pipeline } from 'stream'
import { safeGet, assertSafeUrl, BlockedDestinationError, type SafeDeps } from './safeHttp.js'
import { pipeUpload, unlinkSafe, StorageFullError } from './uploads.js'

/**
 * The relay fetching a build from a URL the caller names (`POST /api/v1/builds/import`). Only the download lives
 * here; what happens to the file once it is on disk is the upload's `ingestBuildFile`, so the two cannot drift.
 *
 * Every message this throws names the host at most. A pre-signed URL carries its signature in the query string and
 * the caller's `authorization` is a CI credential, and a response or a log line is no place for either.
 */

export const MAX_IMPORT_REDIRECTS = 5

export class ImportError extends Error {
  constructor(readonly status: 400 | 413 | 502 | 507, message: string) {
    super(message)
    this.name = 'ImportError'
  }
}

export interface DownloadOptions extends SafeDeps {
  url: string
  authorization?: string
  filename?: string
  /** `<uploadsDir>/builds`, where uploads are stored too. */
  destDir: string
  maxBytes: number
  stallMs: number
  totalMs: number
  /** The upload's file-kind check: an error message for a name it refuses, null to accept. */
  refuseName: (originalName: string) => string | null
  /** The caller's request closing. */
  signal?: AbortSignal
}

/** The name the file kind is read from: the caller's, then the source's `Content-Disposition`, then the URL path. */
export function resolveImportFilename(explicit: string | undefined, contentDisposition: string | undefined, finalUrl: URL): string {
  if (explicit) return path.basename(explicit)
  if (contentDisposition) {
    const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(contentDisposition)
    if (star) {
      try { return path.basename(decodeURIComponent(star[1].trim())) } catch { /* fall through to the plain form */ }
    }
    const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(contentDisposition)
    const name = plain ? (plain[2] ?? plain[1]).trim() : ''
    if (name) return path.basename(name)
  }
  const last = finalUrl.pathname.split('/').filter(Boolean).pop() ?? ''
  try { return decodeURIComponent(last) } catch { return last }
}

/**
 * The next hop of a redirect. Refuses https → http: the caller asked for an encrypted download, and a hop to cleartext
 * would let anyone on the path swap the build.
 */
export function resolveRedirect(current: URL, location: string, first: URL): URL {
  let next: URL
  try {
    next = new URL(location, current)
  } catch {
    throw new ImportError(502, `${current.host} redirected to an invalid URL`)
  }
  if (first.protocol === 'https:' && next.protocol === 'http:') {
    throw new ImportError(400, `${current.host} redirected from https to http`)
  }
  return next
}

type Abort = 'timeout' | 'stalled' | 'caller' | 'oversize'

export async function downloadBuild(o: DownloadOptions): Promise<{ savedPath: string; originalName: string }> {
  let current: URL
  try {
    current = new URL(o.url)
  } catch {
    throw new ImportError(400, 'url is not a valid URL')
  }
  try {
    assertSafeUrl(current, o)
  } catch (err) {
    throw refused(err)
  }
  const first = current
  const firstOrigin = current.origin

  const controller = new AbortController()
  let aborted: Abort | null = null
  const abort = (why: Abort) => { if (!aborted) { aborted = why; controller.abort() } }
  const total = setTimeout(() => abort('timeout'), o.totalMs)
  const onCaller = () => abort('caller')
  if (o.signal?.aborted) abort('caller')
  o.signal?.addEventListener('abort', onCaller)
  let stall: NodeJS.Timeout | undefined
  // Armed before each request too, not only once the body flows: a source that takes the connection and never sends
  // headers is as stalled as one that stops mid-body.
  const armStall = () => { clearTimeout(stall); stall = setTimeout(() => abort('stalled'), o.stallMs) }
  let savedPath = ''

  try {
    let res: http.IncomingMessage
    for (let hop = 0; ; hop++) {
      // Sent only to the origin the caller named: a redirect to blob storage carries its own signature, and a
      // credential for the CI must not reach whoever the CI points at.
      const headers: Record<string, string> = o.authorization && current.origin === firstOrigin ? { Authorization: o.authorization } : {}
      armStall()
      try {
        res = await safeGet(current, { headers, signal: controller.signal }, o)
      } catch (err) {
        if (err instanceof BlockedDestinationError || (err instanceof Error && !aborted && /^URL /.test(err.message))) throw refused(err)
        throw unreachable(aborted, current)
      }
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && res.headers.location) {
        // Destroyed, not drained: draining reads a body nobody wants, for as long as the source cares to send one.
        res.destroy()
        if (hop >= MAX_IMPORT_REDIRECTS) throw new ImportError(400, `Too many redirects (more than ${MAX_IMPORT_REDIRECTS})`)
        current = resolveRedirect(current, res.headers.location, first)
        continue
      }
      if (status < 200 || status >= 300) {
        res.destroy()
        throw new ImportError(502, `Source answered ${status} (${current.host})`)
      }
      break
    }

    const declared = Number(res.headers['content-length'])
    if (Number.isFinite(declared) && declared > o.maxBytes) {
      res.destroy()
      throw new ImportError(413, 'File exceeds the upload size limit')
    }
    const originalName = resolveImportFilename(o.filename, res.headers['content-disposition'], current)
    if (/[\x00-\x1f\x7f]/.test(originalName)) {
      res.destroy()
      throw new ImportError(400, 'filename must not contain control characters')
    }
    const kindError = o.refuseName(originalName)
    if (kindError) {
      res.destroy()
      throw new ImportError(400, `${kindError}. Pass "filename" when the URL does not end in the file name.`)
    }

    savedPath = path.join(o.destDir, `${Date.now()}-${randomUUID().slice(0, 8)}_${path.basename(originalName)}`)
    fs.mkdirSync(o.destDir, { recursive: true })
    const counted = new PassThrough()
    let bytes = 0
    armStall()
    counted.on('data', (c: Buffer) => {
      bytes += c.length
      armStall()
      if (bytes > o.maxBytes) abort('oversize')
    })
    // pipeline forwards the source's abort as an error, which `pipeUpload` answers by removing the file.
    pipeline(res, counted, () => {})
    try {
      await pipeUpload(counted, savedPath, 'failed build import')
    } catch (err) {
      if (err instanceof StorageFullError) throw new ImportError(507, err.message)
      throw unreachable(aborted, current)
    }
    if (aborted) throw unreachable(aborted, current)
    const result = { savedPath, originalName }
    savedPath = ''
    return result
  } catch (err) {
    if (savedPath) unlinkSafe(savedPath, 'failed build import')
    throw err
  } finally {
    // Every way out closes the source: after a refusal (disk full, a bad name) nothing else would, and the socket
    // would go on receiving with no timer left to stop it. After a finished download there is nothing left to abort.
    controller.abort()
    clearTimeout(total)
    clearTimeout(stall)
    o.signal?.removeEventListener('abort', onCaller)
  }
}

function refused(err: unknown): ImportError {
  return new ImportError(400, err instanceof Error ? err.message : 'URL is not allowed')
}

function unreachable(why: Abort | null, at: URL): ImportError {
  switch (why) {
    case 'oversize': return new ImportError(413, 'File exceeds the upload size limit')
    case 'stalled': return new ImportError(502, `Download from ${at.host} stalled`)
    case 'timeout': return new ImportError(502, `Download from ${at.host} took too long`)
    case 'caller': return new ImportError(502, 'Import cancelled: the request closed')
    default: return new ImportError(502, `Could not download from ${at.host}`)
  }
}
