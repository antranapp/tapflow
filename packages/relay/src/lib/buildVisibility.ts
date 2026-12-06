import { getDb } from '../db.js'

// What a runner account may see of the builds (2026-12-06): every release build, and its own scratch builds. Another
// runner's scratch build is not its to install, launch or read — the HTTP routes and the WebSocket paths that take a
// build id all ask this one place.

/** A `WHERE` fragment over a builds row aliased `alias`, with one `?` for the runner's id. */
export function runnerBuildFilter(alias: string): string {
  return `(${alias}.scratch = 0 OR ${alias}.runner_id = ?)`
}

/** May runner `runnerId` use build `buildId`? False for a build that does not exist, too. */
export function buildVisibleToRunner(buildId: number, runnerId: number): boolean {
  return getDb().prepare(`SELECT 1 FROM builds b WHERE b.id = ? AND ${runnerBuildFilter('b')}`).get(buildId, runnerId) !== undefined
}
