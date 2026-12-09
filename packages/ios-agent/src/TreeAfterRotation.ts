import { setTimeout as sleep } from 'node:timers/promises'
import type { InteractionTree } from '@tapflowio/agent-core'

export interface TreeRotationClock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const treeRotationClock: TreeRotationClock = {
  now: () => performance.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
}

export interface TreeRotation {
  at: number
  aspect?: number
}

// On iOS 18.6 the first landscape snapshot could have an animating window even after chrome reported the turn.
const ANIMATION_MS = 350
const DEADLINE_MS = 900
const RETRY_MS = 60
const ASPECT_TOLERANCE = 0.005

export async function readTreeAfterRotation(
  read: () => Promise<InteractionTree>,
  rotation: TreeRotation | undefined,
  clock: TreeRotationClock,
  warn: () => void,
): Promise<InteractionTree> {
  if (!rotation) return read()
  const deadline = rotation.at + DEADLINE_MS
  const now = clock.now()
  if (now >= deadline) return read()

  const quiet = rotation.at + ANIMATION_MS - now
  if (quiet > 0) await clock.sleep(quiet)
  let last = await read()
  const aspect = rotation.aspect
  if (aspect === undefined) return last
  const matches = (tree: InteractionTree) =>
    tree.aspect !== undefined && Math.abs(tree.aspect / aspect - 1) < ASPECT_TOLERANCE
  if (matches(last)) return last

  const remaining = deadline - clock.now()
  if (remaining > 0) {
    const timer = new AbortController()
    const retry = async () => {
      while (!timer.signal.aborted && clock.now() < deadline) {
        await clock.sleep(Math.min(RETRY_MS, deadline - clock.now()))
        if (timer.signal.aborted || clock.now() >= deadline) return false
        // A window can disappear during rotation. The first usable sample still bounds all later retries.
        const candidate = await read().catch(() => undefined)
        if (timer.signal.aborted) return false
        if (!candidate) continue
        last = candidate
        if (matches(last)) return true
      }
      return false
    }
    try {
      // A slow retry must not keep an already sampled tree past the deadline.
      if (await Promise.race([retry(), clock.sleep(remaining, timer.signal).then(() => false)])) return last
    } finally {
      timer.abort()
    }
  }
  warn()
  return last
}
