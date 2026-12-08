import { AUDIO_TAP_HELPER, helperAllowedAtStart } from '@tapflowio/agent-core/utils'

/**
 * Whether starting these platforms should open the audio tap helper once to ask for the audio-capture permission.
 *
 * Only for a platform that will run the helper: iOS captures with it and Android mutes the emulator on this Mac with
 * it. An admin who turned the audio tap off for a platform (or `TAPFLOW_DISABLE_HELPERS` / `TAPFLOW_AUDIO=off` on this
 * Mac) means no helper process for it, the permission prompt included. Read from the same file and with the same rules
 * the agent reads at its start.
 */
export function shouldPrimeAudio(
  platforms: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; supported: () => boolean; allowed?: typeof helperAllowedAtStart },
): boolean {
  const env = opts.env ?? process.env
  if (env['TAPFLOW_AUDIO'] === 'off') return false
  const allowed = opts.allowed ?? helperAllowedAtStart
  const wants = platforms.filter((p) => p === 'ios' || p === 'android').some((p) => allowed(p, AUDIO_TAP_HELPER, { env }))
  return wants && opts.supported()
}
