import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { helperAllowedAtStart } from '@tapflowio/agent-core/utils'
import { shouldPrimeAudio } from '../../lib/audio-priming.js'

// The real rule, against files in a temp directory rather than the developer's ~/.tapflow.
const dir = mkdtempSync(join(tmpdir(), 'tapflow-audio-priming-'))
const fileFor = (platform: string) => join(dir, `helpers-${platform}.json`)
const allowedIn = (offFor: string[]): typeof helperAllowedAtStart => (platform, id, opts) => {
  if (offFor.includes(platform)) writeFileSync(fileFor(platform), JSON.stringify({ version: 1, helpers: { 'audio-tap': { enabled: false } } }))
  return helperAllowedAtStart(platform, id, { ...opts, path: offFor.includes(platform) ? fileFor(platform) : join(dir, 'none.json') })
}
const supported = () => true

describe('shouldPrimeAudio', () => {
  it('default: primes for iOS or Android, as before', () => {
    expect(shouldPrimeAudio(['ios'], { env: {}, supported, allowed: allowedIn([]) })).toBe(true)
    expect(shouldPrimeAudio(['android'], { env: {}, supported, allowed: allowedIn([]) })).toBe(true)
  })
  it('TAPFLOW_AUDIO=off and an unsupported host still prime nothing', () => {
    expect(shouldPrimeAudio(['ios'], { env: { TAPFLOW_AUDIO: 'off' }, supported, allowed: allowedIn([]) })).toBe(false)
    expect(shouldPrimeAudio(['ios'], { env: {}, supported: () => false, allowed: allowedIn([]) })).toBe(false)
  })
  it('the audio tap saved off for every started platform: no helper is opened', () => {
    expect(shouldPrimeAudio(['ios', 'android'], { env: {}, supported, allowed: allowedIn(['ios', 'android']) })).toBe(false)
  })
  it('off for one platform only: the other still needs the permission', () => {
    expect(shouldPrimeAudio(['ios', 'android'], { env: {}, supported, allowed: allowedIn(['ios']) })).toBe(true)
  })
  it('the host override turns it off without a file', () => {
    expect(shouldPrimeAudio(['ios'], { env: { TAPFLOW_DISABLE_HELPERS: 'audio-tap' }, supported, allowed: allowedIn([]) })).toBe(false)
  })
  it('does not ask whether audio is supported when no platform wants the helper', () => {
    const probe = vi.fn(() => true)
    shouldPrimeAudio(['web'], { env: {}, supported: probe, allowed: allowedIn([]) })
    expect(probe).not.toHaveBeenCalled()
  })
})
