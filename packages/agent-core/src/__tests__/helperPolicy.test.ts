import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelperPolicy, helperAllowedAtStart, IOS_NETWORK_HOOK_HELPER, AUDIO_TAP_HELPER } from '../utils/helperPolicy'

const IOS = [IOS_NETWORK_HOOK_HELPER, AUDIO_TAP_HELPER] as const

describe('HelperPolicy', () => {
  let dir: string
  let path: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tapflow-helper-policy-'))
    path = join(dir, 'sub', 'helpers-ios.json')
  })
  const make = (env: NodeJS.ProcessEnv = {}) => new HelperPolicy({ platform: 'ios', helpers: IOS, path, env, account: 'qa' })

  // Off unless an admin turns one on: the network library is injected into the simulator, the audio tap asks macOS
  // for audio-recording permission, and neither works on a locked-down host. Mutation: default either back to on.
  it('missing file: every helper off, from the default', () => {
    const p = make()
    expect(p.isEnabled(IOS_NETWORK_HOOK_HELPER)).toBe(false)
    expect(p.isEnabled(AUDIO_TAP_HELPER)).toBe(false)
    expect(p.states().map((s) => [s.id, s.saved, s.running, s.runningSource])).toEqual([
      [IOS_NETWORK_HOOK_HELPER, false, false, 'default'],
      [AUDIO_TAP_HELPER, false, false, 'default'],
    ])
    expect(existsSync(path)).toBe(false)
  })

  it('a caller\'s defaults replace the built-in ones, and a saved value still wins over them', async () => {
    const on = () => new HelperPolicy({ platform: 'ios', helpers: IOS, path, env: {}, account: 'qa', defaults: {} })
    expect(on().runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: true, source: 'default' })
    await make().save({ [AUDIO_TAP_HELPER]: false })
    expect(on().runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: false, source: 'saved' })
  })

  it('corrupt file: every helper off, reported unreadable — never back on by damage', async () => {
    await make().save({ [AUDIO_TAP_HELPER]: true })
    writeFileSync(path, '{ not json')
    const p = make()
    expect(p.isEnabled(IOS_NETWORK_HOOK_HELPER)).toBe(false)
    expect(p.isEnabled(AUDIO_TAP_HELPER)).toBe(false)
    expect(p.runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: false, source: 'unreadable' })
    expect(p.states().every((s) => !s.saved)).toBe(true)
  })

  it('saving one switch over a damaged file keeps every other helper off, as it was shown', async () => {
    await make().save({ [AUDIO_TAP_HELPER]: true })
    writeFileSync(path, '{ not json')
    await make().save({ [AUDIO_TAP_HELPER]: true })
    const next = make()
    expect(next.runningOf(IOS_NETWORK_HOOK_HELPER)).toEqual({ enabled: false, source: 'saved' })
    expect(next.runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: true, source: 'saved' })
  })

  it('a wrong-shaped file is unreadable too', () => {
    writeFileSync(path.replace('/sub', ''), JSON.stringify({ version: 1, helpers: { 'audio-tap': { enabled: 'no' } } }))
    const p = new HelperPolicy({ platform: 'ios', helpers: IOS, path: path.replace('/sub', ''), env: {} })
    expect(p.runningOf(AUDIO_TAP_HELPER)?.source).toBe('unreadable')
  })

  it('host override: TAPFLOW_DISABLE_HELPERS forces off over a saved on, and the saved value stays saved', async () => {
    await make().save({ [IOS_NETWORK_HOOK_HELPER]: true })
    const p = make({ TAPFLOW_DISABLE_HELPERS: ' ios-network-hook ,unknown-id' })
    expect(p.runningOf(IOS_NETWORK_HOOK_HELPER)).toEqual({ enabled: false, source: 'host-override' })
    expect(p.runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: false, source: 'default' })
    expect(p.states().find((s) => s.id === IOS_NETWORK_HOOK_HELPER)?.saved).toBe(true)
  })

  it('TAPFLOW_AUDIO=off reports the audio tap forced off', () => {
    expect(make({ TAPFLOW_AUDIO: 'off' }).runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: false, source: 'host-override' })
    // `on` forces nothing: with nothing saved the tap stays at its default, off.
    expect(make({ TAPFLOW_AUDIO: 'on' }).runningOf(AUDIO_TAP_HELPER)).toEqual({ enabled: false, source: 'default' })
  })

  it('running is the start-time snapshot: a later save changes saved only', async () => {
    const p = make()
    await p.save({ [IOS_NETWORK_HOOK_HELPER]: true })
    expect(p.isEnabled(IOS_NETWORK_HOOK_HELPER)).toBe(false)
    const s = p.states().find((x) => x.id === IOS_NETWORK_HOOK_HELPER)!
    expect([s.saved, s.running]).toEqual([true, false])
    // The next start reads it.
    expect(make().runningOf(IOS_NETWORK_HOOK_HELPER)).toEqual({ enabled: true, source: 'saved' })
  })

  it('concurrent saves serialise and both land; no temp file is left', async () => {
    const p = make()
    await Promise.all([p.save({ [IOS_NETWORK_HOOK_HELPER]: false }), p.save({ [AUDIO_TAP_HELPER]: false })])
    const file = JSON.parse(readFileSync(path, 'utf8')) as { helpers: Record<string, { enabled: boolean }> }
    expect(file.helpers).toEqual({ [IOS_NETWORK_HOOK_HELPER]: { enabled: false }, [AUDIO_TAP_HELPER]: { enabled: false } })
    expect(readdirSync(join(dir, 'sub')).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  it('a save keeps ids the file holds that this version does not know', async () => {
    writeFileSync(path.replace('/sub', ''), JSON.stringify({ version: 1, helpers: { future: { enabled: false } } }))
    const p = new HelperPolicy({ platform: 'ios', helpers: IOS, path: path.replace('/sub', ''), env: {} })
    await p.save({ [AUDIO_TAP_HELPER]: false })
    const file = JSON.parse(readFileSync(path.replace('/sub', ''), 'utf8')) as { helpers: Record<string, unknown> }
    expect(Object.keys(file.helpers).sort()).toEqual([AUDIO_TAP_HELPER, 'future'])
  })

  it('handleRequest: reads, saves, scopes to platform and account, and refuses an unknown id without writing', async () => {
    const p = make()
    const read = await p.handleRequest({ type: 'agent:helpers:request', requestId: 'r1' })
    expect(read).toMatchObject({ type: 'agent:helpers:response', requestId: 'r1', scope: { platform: 'ios', account: 'qa' } })
    expect(read.error).toBeUndefined()
    expect(read.helpers[0]).toMatchObject({ id: IOS_NETWORK_HOOK_HELPER, label: expect.any(String), affects: expect.stringMatching(/Network/) })

    const saved = await p.handleRequest({ type: 'agent:helpers:request', requestId: 'r2', set: { [AUDIO_TAP_HELPER]: true } })
    expect(saved.helpers.find((h) => h.id === AUDIO_TAP_HELPER)).toMatchObject({ saved: true, running: false })

    const bad = await p.handleRequest({ type: 'agent:helpers:request', requestId: 'r3', set: { 'android-thing': false } })
    expect(bad.error).toMatch(/unknown helper/)
    const file = JSON.parse(readFileSync(path, 'utf8')) as { helpers: Record<string, unknown> }
    expect(Object.keys(file.helpers)).toEqual([AUDIO_TAP_HELPER])
  })

  it('helperAllowedAtStart reads the same rules', async () => {
    expect(helperAllowedAtStart('ios', AUDIO_TAP_HELPER, { path, env: {} })).toBe(false)
    await make().save({ [AUDIO_TAP_HELPER]: true })
    expect(helperAllowedAtStart('ios', AUDIO_TAP_HELPER, { path, env: {} })).toBe(true)
    expect(helperAllowedAtStart('ios', AUDIO_TAP_HELPER, { path, env: { TAPFLOW_AUDIO: 'off' } })).toBe(false)
    expect(helperAllowedAtStart('ios', AUDIO_TAP_HELPER, { path: join(dir, 'none.json'), env: { TAPFLOW_AUDIO: 'off' } })).toBe(false)
  })
})
