import http from 'http'
import crypto from 'crypto'
import { getDb } from '../db.js'
import { hashPat, requireRole, runnerOnRequest, RUNNER_TOKEN_PREFIX } from '../middleware/auth.js'
import { json, readJson } from '../router.js'
import type { AuthChange } from '../lib/connectionAuth.js'
import { deleteBuildsWithDependents, type BuildFileDirs } from '../lib/buildDeletion.js'

// Runner accounts (2026-12-06). An Admin creates one and hands its token to an AI coding agent or a CI job, which may
// then reserve a runner-pool device, install its own builds and run flows — nothing else. Every route that manages a
// runner is Admin-only ("admins can do everything"), and every write that takes access away calls `onAuthChanged`
// so the runner's open sockets are closed at once rather than at the next heartbeat.

const MAX_LABEL = 100

interface RunnerListRow {
  id: number
  label: string
  created_at: string
  disabled_at: string | null
  created_by: string | null
  last_used_at: string | null
  token_expires_at: string | null
}

/** Mints a token for `runnerId`, storing only its hash. The raw value is returned once and never again. */
function mintToken(runnerId: number, expiresInDays: number): string {
  const raw = `${RUNNER_TOKEN_PREFIX}${crypto.randomBytes(32).toString('hex')}`
  const expiresAt = expiresInDays > 0 ? new Date(Date.now() + expiresInDays * 24 * 3600 * 1000).toISOString() : null
  getDb().prepare('INSERT INTO runner_tokens (runner_id, token_hash, expires_at) VALUES (?, ?, ?)')
    .run(runnerId, hashPat(raw), expiresAt)
  return raw
}

/** Same reading as the PAT route: omitted or 0 is no expiry, and only a number or a numeric string counts. */
function readExpiryDays(raw: unknown): number | null {
  const days = raw == null ? 0
    : typeof raw === 'number' ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw)
    : NaN
  if (!Number.isFinite(days) || days < 0) return null
  if (days > 0 && isNaN(new Date(Date.now() + days * 24 * 3600 * 1000).getTime())) return null
  return days
}

function runnerExists(id: number): boolean {
  return getDb().prepare('SELECT 1 FROM runners WHERE id = ?').get(id) !== undefined
}

/** `GET /api/v1/runners` — Admin. Tokens are never listed, only when each runner last used one. */
export function handleListRunners(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!requireRole(req, res, ['Admin'])) return
  const rows = getDb().prepare(`
    SELECT r.id, r.label, r.created_at, r.disabled_at,
           COALESCE(u.display_name, substr(u.email, 1, instr(u.email, '@') - 1)) AS created_by,
           (SELECT MAX(last_used_at) FROM runner_tokens WHERE runner_id = r.id) AS last_used_at,
           (SELECT expires_at FROM runner_tokens WHERE runner_id = r.id ORDER BY id DESC LIMIT 1) AS token_expires_at
    FROM runners r LEFT JOIN users u ON u.id = r.created_by
    ORDER BY r.id
  `).all() as RunnerListRow[]
  json(res, 200, rows.map((r) => ({
    id: r.id, label: r.label, createdAt: r.created_at, createdBy: r.created_by,
    disabled: r.disabled_at !== null, lastUsedAt: r.last_used_at, tokenExpiresAt: r.token_expires_at,
  })))
}

/** `POST /api/v1/runners` `{ label, expires_in_days? }` — Admin. Answers the token once. */
export async function handleCreateRunner(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!requireRole(req, res, ['Admin'])) return
  const body = await readJson<{ label?: unknown; expires_in_days?: unknown }>(req)
  // Checked again after the body, as `handleCreateToken` does: a demotion may land while the body is held back.
  const auth = requireRole(req, res, ['Admin'])
  if (!auth) return
  const label = typeof body?.label === 'string' ? body.label.trim() : ''
  if (!label || label.length > MAX_LABEL) return json(res, 400, { error: `label is required, at most ${MAX_LABEL} characters` })
  const days = readExpiryDays(body?.expires_in_days)
  if (days === null) return json(res, 400, { error: 'expires_in_days must be a number of days, 0 or more (omit it or send 0 for no expiry)' })
  const db = getDb()
  if (db.prepare('SELECT 1 FROM runners WHERE label = ?').get(label)) return json(res, 409, { error: 'A runner with this label exists' })
  let id = 0
  let token = ''
  db.transaction(() => {
    id = Number(db.prepare('INSERT INTO runners (label, created_by) VALUES (?, ?)').run(label, auth.userId).lastInsertRowid)
    token = mintToken(id, days)
  })()
  json(res, 201, { id, label, token })
}

/** `POST /api/v1/runners/:id/token` `{ expires_in_days? }` — Admin. Revokes every token of the runner and answers a
 *  new one, so a leaked token is replaced in one step. */
export async function handleRotateRunnerToken(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: Record<string, string>,
  onAuthChanged: (affected?: AuthChange) => void,
): Promise<void> {
  if (!requireRole(req, res, ['Admin'])) return
  const body = await readJson<{ expires_in_days?: unknown }>(req)
  if (!requireRole(req, res, ['Admin'])) return
  const id = Number(params.id)
  if (!runnerExists(id)) return json(res, 404, { error: 'Runner not found' })
  const days = readExpiryDays(body?.expires_in_days)
  if (days === null) return json(res, 400, { error: 'expires_in_days must be a number of days, 0 or more (omit it or send 0 for no expiry)' })
  const db = getDb()
  let token = ''
  db.transaction(() => {
    db.prepare('DELETE FROM runner_tokens WHERE runner_id = ?').run(id)
    token = mintToken(id, days)
  })()
  onAuthChanged({ runnerId: id, scope: 'runner' })
  json(res, 200, { id, token })
}

/** `PATCH /api/v1/runners/:id` `{ disabled?, label? }` — Admin. */
export async function handleUpdateRunner(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: Record<string, string>,
  onAuthChanged: (affected?: AuthChange) => void,
): Promise<void> {
  if (!requireRole(req, res, ['Admin'])) return
  const body = await readJson<{ disabled?: unknown; label?: unknown }>(req)
  if (!requireRole(req, res, ['Admin'])) return
  const id = Number(params.id)
  if (!runnerExists(id)) return json(res, 404, { error: 'Runner not found' })
  if (body?.disabled !== undefined && typeof body.disabled !== 'boolean') return json(res, 400, { error: 'disabled must be a boolean' })
  let label: string | undefined
  if (body?.label !== undefined) {
    label = typeof body.label === 'string' ? body.label.trim() : ''
    if (!label || label.length > MAX_LABEL) return json(res, 400, { error: `label must be 1–${MAX_LABEL} characters` })
    if (getDb().prepare('SELECT 1 FROM runners WHERE label = ? AND id <> ?').get(label, id)) {
      return json(res, 409, { error: 'A runner with this label exists' })
    }
  }
  const db = getDb()
  if (label !== undefined) db.prepare('UPDATE runners SET label = ? WHERE id = ?').run(label, id)
  if (body?.disabled === true) {
    db.prepare(`UPDATE runners SET disabled_at = COALESCE(disabled_at, datetime('now')) WHERE id = ?`).run(id)
    onAuthChanged({ runnerId: id, scope: 'runner' })
  } else if (body?.disabled === false) {
    db.prepare('UPDATE runners SET disabled_at = NULL WHERE id = ?').run(id)
  }
  const row = db.prepare('SELECT id, label, disabled_at FROM runners WHERE id = ?').get(id) as { id: number; label: string; disabled_at: string | null }
  json(res, 200, { id: row.id, label: row.label, disabled: row.disabled_at !== null })
}

/** `DELETE /api/v1/runners/:id` — Admin. Its scratch builds go with it, files included; its runs stay, unattributed. */
export function handleDeleteRunner(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: Record<string, string>,
  dirs: BuildFileDirs,
  onAuthChanged: (affected?: AuthChange) => void,
): void {
  if (!requireRole(req, res, ['Admin'])) return
  const id = Number(params.id)
  if (!runnerExists(id)) return json(res, 404, { error: 'Runner not found' })
  const db = getDb()
  const scratch = (db.prepare('SELECT id FROM builds WHERE runner_id = ?').all(id) as { id: number }[]).map((b) => b.id)
  deleteBuildsWithDependents(scratch, dirs, () => {
    db.prepare('DELETE FROM runners WHERE id = ?').run(id)
  })
  onAuthChanged({ runnerId: id, scope: 'runner' })
  json(res, 200, { ok: true })
}

/** `GET /api/v1/runner` — the runner a token belongs to. What `tapflow token set` checks a runner token with. */
export function handleWhoAmIRunner(req: http.IncomingMessage, res: http.ServerResponse): void {
  const runner = runnerOnRequest(req, res)
  if (runner === null) return
  if (runner === undefined) return json(res, 401, { error: 'Unauthorized: this route takes a runner token' })
  json(res, 200, { id: runner.runnerId, label: runner.label })
}
