import {
  AgentDeviceBackend, AgentDeviceError, InteractionRegistry,
  type InteractionBackend, type InteractionFingers, type InteractionPoint, type InteractionResult, type UITreeSource,
} from '@tapflowio/agent-core'
import type { InterfaceTurn } from '@tapflowio/protocol/screen'

export interface IOSInteractionContext {
  deviceId: string
  bundleId(): string | undefined
  turn(): InterfaceTurn
  multipanel(): boolean
  native(): InteractionBackend
}

type BufferedGesture =
  | { kind: 'touch'; start: InteractionPoint; last: InteractionPoint; at: number; lastMovement?: number }
  | { kind: 'pinch'; start: InteractionFingers; last: InteractionFingers }

const distance = (a: InteractionPoint, b: InteractionPoint) => Math.hypot(a.x - b.x, a.y - b.y)

export class IOSInteraction {
  private gesture?: BufferedGesture
  private readonly registry = new InteractionRegistry<IOSInteractionContext>()
  private readonly inputSelection: Promise<{ name: string; backend: InteractionBackend }>
  private readonly treeSelection: Promise<AgentDeviceBackend | undefined>
  private treeBinding?: Promise<UITreeSource | undefined>
  private released = false

  constructor(
    inputName: string,
    treeName: string,
    private readonly context: IOSInteractionContext,
    afterRelease: Promise<void> | undefined,
    private readonly now: () => number,
    private readonly warn: (message: string) => void,
  ) {
    this.registry.register('native', (ctx) => ctx.native(), { platforms: ['ios'] })
    const create = (ctx: IOSInteractionContext) => new AgentDeviceBackend({
      udid: ctx.deviceId, bundleId: ctx.bundleId, turn: ctx.turn,
    })
    this.registry.register('agent-device', create, {
      platforms: ['ios'],
      canRun: (ctx) => !ctx.multipanel(),
    })
    const resolve = (name: string, report: (message: string) => void) => Promise.resolve(afterRelease).then(() =>
      this.registry.resolve('ios', 'mcp', this.released ? 'native' : name, context, report))
    this.inputSelection = resolve(inputName, warn)
    if (treeName === 'native') {
      this.treeSelection = Promise.resolve(undefined)
    } else {
      const selection = treeName === 'input' || treeName === inputName
        ? this.inputSelection
        : resolve(treeName, (message) => warn(`UI tree source: ${message}`))
      this.treeSelection = selection.then(async ({ backend }) => {
        if (!(backend instanceof AgentDeviceBackend)) return
        if (backend.capabilities.has('ui-tree')) return backend
        await this.fallbackTree(backend, 'backend does not support snapshot')
      })
    }
  }

  async selected(): Promise<InteractionBackend | undefined> {
    this.checkHeld()
    const { name, backend } = await this.inputSelection
    this.checkHeld()
    return name === 'native' ? undefined : backend
  }

  async usesExternalTree(): Promise<boolean> {
    const source = await (this.treeBinding ?? this.treeSelection)
    return source !== undefined && !this.released
  }

  async warm(): Promise<void> {
    const backends = new Set([await this.selected(), await (this.treeBinding ?? this.treeSelection)])
    for (const backend of backends) {
      if (backend instanceof AgentDeviceBackend) await backend.warm()
    }
  }

  async bind(): Promise<void> {
    const backend = await this.selected()
    if (backend instanceof AgentDeviceBackend) await backend.bind()
  }

  async invalidateGeometry(): Promise<void> {
    const backends = new Set([await this.selected(), await (this.treeBinding ?? this.treeSelection)])
    for (const backend of backends) {
      if (backend instanceof AgentDeviceBackend) backend.invalidateGeometry()
    }
  }

  async stop(): Promise<void> {
    this.released = true
    this.gesture = undefined
    const { backend } = await this.inputSelection
    const tree = await this.treeSelection
    await Promise.all([...new Set([backend, tree])].map((source) => source?.stop()))
  }

  async treeSource(beforeBind: () => void): Promise<UITreeSource | undefined> {
    this.checkHeld()
    const backend = await this.treeSelection
    this.checkHeld()
    if (!backend) return
    if (!this.context.bundleId()) {
      throw new AgentDeviceError('no app launched — launch an app before querying the UI tree', 'channel-unavailable')
    }
    const source = await (this.treeBinding ??= this.bindTree(backend, beforeBind))
    this.checkHeld()
    return source
  }

  private async bindTree(backend: AgentDeviceBackend, beforeBind: () => void): Promise<UITreeSource | undefined> {
    beforeBind()
    try {
      await backend.bind()
      return backend
    } catch (error) {
      if (this.released) throw error
      await this.fallbackTree(backend, error instanceof Error ? error.message : String(error))
    }
  }

  private async fallbackTree(backend: AgentDeviceBackend, reason: string): Promise<void> {
    this.warn(`UI tree source "agent-device" for ios: ${reason}; falling back to native`)
    if (backend === (await this.inputSelection).backend) return
    await backend.stop().catch((error: unknown) =>
      this.warn(`Could not close UI tree source: ${error instanceof Error ? error.message : String(error)}`))
  }

  private checkHeld(): void {
    if (this.released) throw new AgentDeviceError('Interaction session released', 'channel-unavailable')
  }

  input(backend: InteractionBackend, type: string, payload: unknown): InteractionResult | undefined {
    switch (type) {
      case 'input:touch:start': {
        const point = payload as InteractionPoint
        this.gesture = { kind: 'touch', start: point, last: point, at: this.now() }
        return
      }
      case 'input:touch:move': {
        const point = payload as InteractionPoint
        if (this.gesture?.kind === 'touch' && distance(point, this.gesture.last) > 0) {
          this.gesture.last = point
          this.gesture.lastMovement = this.now()
        }
        return
      }
      case 'input:touch:cancel':
        this.gesture = undefined
        return
      case 'input:touch:end': {
        const gesture = this.gesture
        this.gesture = undefined
        if (gesture?.kind !== 'touch') return 'no-gesture'
        const point = (payload as InteractionPoint | undefined) ?? gesture.last
        if (distance(gesture.start, point) === 0 && gesture.lastMovement === undefined) {
          const holdMs = this.now() - gesture.at
          return backend.tap(point, holdMs >= 250 ? Math.min(holdMs, 10_000) : undefined)
        }
        // MCP emits eight moves, then waits one more interval before lifting. Exclude a trailing, stationary hold.
        const duration = gesture.lastMovement === undefined
          ? this.now() - gesture.at : (gesture.lastMovement - gesture.at) * 9 / 8
        return backend.swipe(gesture.start, point, Math.min(10_000, Math.max(1, duration)))
      }
      case 'input:pinch:start': {
        const fingers = payload as InteractionFingers
        this.gesture = { kind: 'pinch', start: fingers, last: fingers }
        return
      }
      case 'input:pinch:move':
        if (this.gesture?.kind === 'pinch') this.gesture.last = payload as InteractionFingers
        return
      case 'input:pinch:end': {
        const gesture = this.gesture
        this.gesture = undefined
        if (!backend.pinch || !backend.capabilities.has('pinch')) return 'unsupported'
        if (gesture?.kind !== 'pinch') return 'no-gesture'
        const { start, last } = gesture
        const span = distance(start.f0, start.f1)
        const end = distance(last.f0, last.f1)
        if (span === 0 || end === 0) return 'malformed'
        return backend.pinch(end / span, { x: (start.f0.x + start.f1.x) / 2, y: (start.f0.y + start.f1.y) / 2 })
      }
      case 'input:type': return backend.typeText((payload as { text?: string } | undefined)?.text ?? '')
      case 'input:key': {
        const { code, modifiers } = payload as { code: string; modifiers?: number }
        return backend.pressKey(code, modifiers ?? 0)
      }
      case 'input:button': {
        const { name, phase } = payload as { name: string; phase?: 'down' | 'up' }
        return backend.pressButton(name, phase)
      }
    }
  }
}
