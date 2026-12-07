import type { ClientKind, InputErrorReason, UIElement } from '@tapflowio/protocol'

export type InputOutcome = 'delivered' | InputErrorReason
export type InteractionPlatform = 'ios' | 'android'
export type InteractionCapability = 'pinch' | 'ui-tree'
export type InteractionResult = InputOutcome | Promise<InputOutcome>

/** A point in the normalized portrait framebuffer. */
export interface InteractionPoint {
  x: number
  y: number
}

export interface InteractionTree {
  elements: UIElement[]
  interfaceTurn?: 0 | 90 | 180 | 270
  aspect?: number
}

export interface UITreeSource {
  queryUITree(): Promise<InteractionTree>
}

export interface InteractionFingers {
  f0: InteractionPoint
  f1: InteractionPoint
}

export interface StreamingPinch {
  pinchStart(fingers: InteractionFingers, space?: 'frame'): void
  pinchMove(fingers: InteractionFingers, space?: 'frame'): void
  pinchEnd(): InteractionResult
}

export interface StreamingPointer {
  touchStart(point: InteractionPoint, space?: 'frame'): void
  touchMove(point: InteractionPoint, space?: 'frame'): void
  touchEnd(context?: { requestId: string; machine?: boolean }): InteractionResult
  touchCancel(): void
}

export interface InteractionBackend extends Partial<UITreeSource> {
  start(): void | Promise<void>
  stop(): void | Promise<void>
  inputState(): 'ready' | 'starting' | 'unavailable'
  readonly capabilities: ReadonlySet<InteractionCapability>
  tap(point: InteractionPoint, holdMs?: number): InteractionResult
  swipe(from: InteractionPoint, to: InteractionPoint, durationMs: number): InteractionResult
  pressKey(code: string, modifiers: number): InteractionResult
  pressButton(name: string, phase?: 'down' | 'up'): InteractionResult
  typeText(text: string): InteractionResult
  pinch?(scale: number, center: InteractionPoint): InteractionResult
  streaming?: StreamingPointer
  pinchStreaming?: StreamingPinch
}

interface Registration<Context> {
  factory: (context: Context) => InteractionBackend
  platforms: readonly InteractionPlatform[]
  canRun?: (context: Context) => boolean | Promise<boolean>
}

export class InteractionRegistry<Context> {
  private readonly entries = new Map<string, Registration<Context>>()

  register(name: string, factory: Registration<Context>['factory'], options: Omit<Registration<Context>, 'factory'>): void {
    this.entries.set(name, { factory, ...options })
  }

  async resolve(platform: InteractionPlatform, kind: ClientKind | undefined, configured: string, context: Context, warn: (message: string) => void) {
    const name = kind === 'mcp' ? configured : 'native'
    if (name !== 'native') {
      const entry = this.entries.get(name)
      try {
        if (!entry?.platforms.includes(platform)) throw new Error('unknown backend for platform')
        if (entry.canRun && !await entry.canRun(context)) throw new Error('backend unavailable')
        const backend = entry.factory(context)
        try {
          await backend.start()
        } catch (error) {
          await backend.stop()
          throw error
        }
        return { name, backend }
      } catch (error) {
        warn(`Interaction backend "${name}" for ${platform}: ${error instanceof Error ? error.message : String(error)}; falling back to native`)
      }
    }
    const native = this.entries.get('native')
    if (!native?.platforms.includes(platform)) throw new Error(`No native interaction backend for ${platform}`)
    const backend = native.factory(context)
    await backend.start()
    return { name: 'native', backend }
  }
}

/** Native streaming already implements its channel's contact and refusal semantics. */
export function streamingGestures(streaming: StreamingPointer, sleep: (ms: number) => Promise<void>, space?: 'frame') {
  return {
    async tap(point: InteractionPoint, holdMs = 0) {
      streaming.touchStart(point, space)
      if (holdMs > 0) await sleep(holdMs)
      return streaming.touchEnd()
    },
    async swipe(from: InteractionPoint, to: InteractionPoint, durationMs: number) {
      streaming.touchStart(from, space)
      const steps = Math.max(1, Math.ceil(durationMs / 16))
      for (let step = 1; step <= steps; step++) {
        await sleep(durationMs / steps)
        streaming.touchMove({
          x: from.x + (to.x - from.x) * step / steps,
          y: from.y + (to.y - from.y) * step / steps,
        }, space)
      }
      return streaming.touchEnd()
    },
  }
}
