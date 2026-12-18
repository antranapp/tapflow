import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentHelperState, AgentHelpersRequest, AgentHelpersResponse, HelperPolicySource } from '@tapflowio/protocol'

/**
 * Optional host helpers, which a restrictive Mac may forbid: the iOS network library injected with
 * `DYLD_INSERT_LIBRARIES`, and the audio tap `.app`. An admin turns each off per agent; nothing here applies a change
 * while the agent runs.
 *
 * **One file per platform agent and per macOS account, and that agent is its only writer.** The file is read once when
 * the agent starts (the running policy) and again only to say what the next start will read (the saved policy). Two
 * platform agents on one Mac never share a file, so one's write cannot race or stand in for the other's.
 *
 * **A missing file is each helper's built-in default** (`HELPER_DEFAULT_ENABLED`: both off since the release that
 * stopped injecting by default; every install had both on before). **A file that exists and cannot
 * be read is every helper off**: a host that wrote "off" must not get the helper back because the file was damaged.
 */

export const IOS_NETWORK_HOOK_HELPER = 'ios-network-hook'
export const AUDIO_TAP_HELPER = 'audio-tap'

export interface HelperDescriptor {
  id: string
  label: string
  /** What stops working while it is off, for the admin deciding. */
  affects: string
}

export const HELPER_DESCRIPTORS: Readonly<Record<string, HelperDescriptor>> = {
  [IOS_NETWORK_HOOK_HELPER]: {
    id: IOS_NETWORK_HOOK_HELPER,
    label: 'iOS network library (DYLD_INSERT_LIBRARIES)',
    affects: 'Network on/off for iOS simulators, and Flow Capture\'s field values, soft-keyboard position and in-app touch '
      + 'reports. Video, touch, typing, installs and launches keep working.',
  },
  [AUDIO_TAP_HELPER]: {
    id: AUDIO_TAP_HELPER,
    label: 'Audio tap helper (audiotap-helper.app)',
    affects: 'iOS: simulator audio in the browser. Android: muting the emulator\'s output on this Mac; the emulator\'s '
      + 'audio still reaches the browser.',
  },
}

/**
 * What a helper runs with when nothing is saved for it. Both are off: the network library is injected into every
 * simulator process (`DYLD_INSERT_LIBRARIES`) and the audio tap asks macOS for audio-recording permission on first
 * use, and neither is possible on a locked-down host. An admin turns either on from the helpers page, which saves it
 * for the next start.
 */
export const HELPER_DEFAULT_ENABLED: Readonly<Record<string, boolean>> = {
  [IOS_NETWORK_HOOK_HELPER]: false,
  [AUDIO_TAP_HELPER]: false,
}

/** The on-host startup override: a comma-separated list of helper ids this process must run with off. */
export const DISABLE_HELPERS_ENV = 'TAPFLOW_DISABLE_HELPERS'

export function defaultHelperPolicyPath(platform: string): string {
  return join(homedir(), '.tapflow', `helpers-${platform}.json`)
}

interface PolicyFile { version: 1; helpers: Record<string, { enabled: boolean }> }

type SavedRead = { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'ok'; helpers: Record<string, boolean> }

export interface RunningHelper { enabled: boolean; source: HelperPolicySource }

export interface HelperPolicyOptions {
  platform: string
  /** Helper ids this platform's agent enforces, in display order. */
  helpers: readonly string[]
  path?: string
  env?: NodeJS.ProcessEnv
  /** The account the file belongs to, for the admin's reply. */
  account?: string
  /** What a helper runs with when nothing is saved for it; `HELPER_DEFAULT_ENABLED` when not given. Agents pass all-on
   *  under vitest, where their suites exercise the helpers' features against a policy file that does not exist. */
  defaults?: Readonly<Record<string, boolean>>
}

export class HelperPolicy {
  readonly platform: string
  readonly path: string
  private readonly ids: readonly string[]
  private readonly env: NodeJS.ProcessEnv
  private readonly account: string
  private readonly defaults: Readonly<Record<string, boolean>>
  private readonly running: ReadonlyMap<string, RunningHelper>
  private writes: Promise<unknown> = Promise.resolve()

  constructor(opts: HelperPolicyOptions) {
    this.platform = opts.platform
    this.ids = opts.helpers
    this.path = opts.path ?? defaultHelperPolicyPath(opts.platform)
    this.env = opts.env ?? process.env
    this.account = opts.account ?? safeAccount()
    this.defaults = opts.defaults ?? HELPER_DEFAULT_ENABLED
    // The snapshot is the point: what this process enforces is decided once, and a later write only changes what the
    // next start reads.
    const saved = this.readSaved()
    const forced = this.hostOverrides()
    this.running = new Map(this.ids.map((id): [string, RunningHelper] => {
      if (forced.has(id)) return [id, { enabled: false, source: 'host-override' }]
      if (saved.kind === 'unreadable') return [id, { enabled: false, source: 'unreadable' }]
      if (saved.kind === 'ok' && id in saved.helpers) return [id, { enabled: saved.helpers[id]!, source: 'saved' }]
      return [id, { enabled: this.defaultEnabled(id), source: 'default' }]
    }))
  }

  private defaultEnabled(id: string): boolean {
    return this.defaults[id] ?? true
  }

  /** What this process runs with. A helper id this platform does not enforce reads as on: it is not this agent's. */
  isEnabled(id: string): boolean {
    return this.running.get(id)?.enabled ?? true
  }

  runningOf(id: string): RunningHelper | undefined {
    return this.running.get(id)
  }

  /** The admin's view: saved and running for every helper this agent enforces. */
  states(): AgentHelperState[] {
    const saved = this.readSaved()
    return this.ids.map((id) => {
      const d = HELPER_DESCRIPTORS[id] ?? { id, label: id, affects: '' }
      const run = this.running.get(id)!
      const savedOn = saved.kind === 'unreadable' ? false : saved.kind === 'ok' && id in saved.helpers ? saved.helpers[id]! : this.defaultEnabled(id)
      return { id, label: d.label, affects: d.affects, saved: savedOn, running: run.enabled, runningSource: run.source }
    })
  }

  /**
   * Save values for the next start. Serialised, read-modify-write inside the queue, and written by rename, so two
   * admins saving different helpers at once both land and a reader never sees half a file. Ids not named keep what
   * the file had, including ids this version does not know.
   */
  save(changes: Record<string, boolean>): Promise<void> {
    const unknown = Object.keys(changes).filter((id) => !this.ids.includes(id))
    if (unknown.length) return Promise.reject(new Error(`unknown helper: ${unknown.join(', ')}`))
    const run = this.writes.then(() => this.writeLocked(changes))
    this.writes = run.catch(() => {})
    return run
  }

  /** Answer the relay. Never throws: a failed save is an `error` in the reply, with the policy as it stands. */
  async handleRequest(msg: AgentHelpersRequest): Promise<AgentHelpersResponse> {
    let error: string | undefined
    if (msg.set && Object.keys(msg.set).length > 0) {
      const bad = Object.entries(msg.set).some(([, v]) => typeof v !== 'boolean')
      if (bad) error = 'each helper value must be true or false'
      else await this.save(msg.set).catch((e: unknown) => { error = e instanceof Error ? e.message : String(e) })
    }
    return {
      type: 'agent:helpers:response', requestId: msg.requestId,
      scope: { platform: this.platform, account: this.account },
      helpers: this.states(),
      ...(error !== undefined ? { error } : {}),
    }
  }

  private writeLocked(changes: Record<string, boolean>): void {
    const saved = this.readSaved()
    // A damaged file is replaced rather than merged, since nothing in it can be trusted. The replacement starts from
    // what the admin was shown for it, every helper off, so saving one switch cannot turn the others back on.
    const base = saved.kind === 'ok' ? saved.helpers
      : saved.kind === 'unreadable' ? Object.fromEntries(this.ids.map((id) => [id, false]))
      : {}
    const merged: Record<string, boolean> = { ...base, ...changes }
    const body: PolicyFile = { version: 1, helpers: Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, { enabled: v }])) }
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, this.path)
    } catch (e) {
      rmSync(tmp, { force: true })
      throw e
    }
  }

  private readSaved(): SavedRead {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'unreadable' }
    }
    try {
      const parsed = JSON.parse(text) as unknown
      if (!isRecord(parsed) || parsed['version'] !== 1 || !isRecord(parsed['helpers'])) return { kind: 'unreadable' }
      const helpers: Record<string, boolean> = {}
      for (const [id, v] of Object.entries(parsed['helpers'])) {
        if (!isRecord(v) || typeof v['enabled'] !== 'boolean') return { kind: 'unreadable' }
        helpers[id] = v['enabled']
      }
      return { kind: 'ok', helpers }
    } catch {
      return { kind: 'unreadable' }
    }
  }

  private hostOverrides(): Set<string> {
    const ids = new Set((this.env[DISABLE_HELPERS_ENV] ?? '').split(',').map((s) => s.trim()).filter(Boolean))
    // `TAPFLOW_AUDIO=off` keeps everything it already did, which the agents still read themselves. It is reported here
    // too, because it also means the audio tap is never launched.
    if (this.env['TAPFLOW_AUDIO'] === 'off') ids.add(AUDIO_TAP_HELPER)
    return ids
  }
}

/**
 * Whether a platform's next start will allow a helper, for code that runs before any agent exists (the CLI priming the
 * audio permission). Same rules as the running snapshot.
 */
export function helperAllowedAtStart(platform: string, helperId: string, opts: { path?: string; env?: NodeJS.ProcessEnv } = {}): boolean {
  return new HelperPolicy({ platform, helpers: [helperId], ...opts }).isEnabled(helperId)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function safeAccount(): string {
  try { return userInfo().username } catch { return 'unknown' }
}
