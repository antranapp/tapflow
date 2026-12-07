import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { InputErrorReason, UIElement, UIElementRole } from '@tapflowio/protocol'
import { fromFramePoint, type InterfaceTurn } from '@tapflowio/protocol/screen'
import type { InteractionBackend, InteractionCapability, InteractionPoint, InteractionTree } from '../InteractionBackend.js'

export type AgentDeviceRunner = (args: readonly string[], timeoutMs: number) => Promise<{ stdout: string; exitCode: number }>

export const runAgentDevice: AgentDeviceRunner = (args, timeout) => new Promise((resolve, reject) => {
  const env = { ...process.env }
  delete env.AGENT_DEVICE_DAEMON_BASE_URL
  delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN
  env.AGENT_DEVICE_STATE_DIR ??= join(homedir(), '.tapflow-agent-device')
  execFile('agent-device', [...args], { env, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
    if (error && typeof error.code !== 'number') {
      const message = error.code === 'ENOENT' ? 'agent-device is not on PATH'
        : error.killed ? 'agent-device timed out' : 'agent-device could not run'
      reject(new AgentDeviceError(message, 'channel-unavailable'))
    } else resolve({ stdout, exitCode: typeof error?.code === 'number' ? error.code : 0 })
  })
})

export class AgentDeviceError extends Error {
  constructor(message: string, readonly reason: InputErrorReason) {
    super(message)
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

interface Viewport {
  width: number
  height: number
  turn: InterfaceTurn
}

export function agentDevicePoint(point: InteractionPoint, viewport: Viewport): [number, number] {
  const [x, y] = fromFramePoint(viewport.turn, [point.x, point.y])
  return [
    Math.min(viewport.width - 1, Math.max(0, Math.round(x * viewport.width))),
    Math.min(viewport.height - 1, Math.max(0, Math.round(y * viewport.height))),
  ]
}

const ROLES: Record<string, UIElementRole> = {
  button: 'button', link: 'button', statictext: 'text', text: 'text',
  textfield: 'input', securetextfield: 'input', searchfield: 'input', textview: 'input', input: 'input',
  image: 'image', checkbox: 'checkbox', switch: 'switch', slider: 'slider',
  collectionview: 'list', table: 'list', cell: 'cell', tab: 'tab', tabbar: 'list',
}

function readViewport(data: Record<string, unknown>, turn: InterfaceTurn): Viewport {
  const { width, height } = object(data['viewport'])
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0 ||
      typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
    throw new AgentDeviceError('agent-device snapshot has no measured viewport', 'channel-unavailable')
  }
  return { width, height, turn: width > height ? turn : turn === 180 ? turn : 0 }
}

export function parseAgentDeviceSnapshot(raw: unknown, turn: InterfaceTurn): InteractionTree {
  const data = object(raw)
  const viewport = readViewport(data, turn)
  if (!Array.isArray(data['nodes'])) throw new AgentDeviceError('agent-device snapshot omitted the nodes', 'dispatch-failed')
  const elements: UIElement[] = data['nodes'].flatMap((rawNode: unknown): UIElement[] => {
    const node = object(rawNode)
    const { x, y, width, height } = object(node['rect'])
    if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
      ![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return []
    const type = typeof node['type'] === 'string' ? node['type'] : ''
    const rawRole = type.toLowerCase()
    const role = Object.hasOwn(ROLES, rawRole) ? ROLES[rawRole]! : 'other'
    const secure = type === 'SecureTextField' || node['secure'] === true || node['password'] === true
    const label = typeof node['label'] === 'string' ? node['label'] : ''
    const value = typeof node['value'] === 'string' ? node['value'] : ''
    const placeholder = typeof node['placeholder'] === 'string' ? node['placeholder'] : undefined
    return [{
      role,
      label: secure ? '' : label || value,
      enabled: node['enabled'] !== false,
      frame: { x: x / viewport.width, y: y / viewport.height, width: width / viewport.width, height: height / viewport.height },
      ...(type ? { rawRole: type } : {}),
      ...(typeof node['identifier'] === 'string' ? { identifier: node['identifier'] } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(role === 'input' || secure ? { secure } : {}),
      ...(role === 'input' && node['focused'] === true ? { focused: true } : {}),
      ...(node['checked'] === true || (role === 'switch' && value === '1') ? { checked: true } : {}),
      ...(node['selected'] === true ? { selected: true } : {}),
    }]
  })
  return { elements, aspect: viewport.width / viewport.height, interfaceTurn: viewport.turn }
}

interface AgentDeviceOptions {
  udid: string
  bundleId: () => string | undefined
  turn: () => InterfaceTurn
  run?: AgentDeviceRunner
}

export class AgentDeviceBackend implements InteractionBackend {
  readonly capabilities = new Set<InteractionCapability>()
  private commands = new Set<string>()
  private readonly run: AgentDeviceRunner
  private readonly flags: string[]
  private boundApp?: string
  private viewport?: Viewport
  private queue: Promise<unknown> = Promise.resolve()
  private ready = false
  private stopped = false
  private prepared = false
  private attemptedOpen = false

  constructor(private readonly options: AgentDeviceOptions) {
    this.run = options.run ?? runAgentDevice
    this.flags = ['--platform', 'ios', '--udid', options.udid, '--session', `tapflow-${options.udid}`, '--json']
  }

  async probe(): Promise<void> {
    const data = await this.command(['doctor'])
    if (data['status'] !== 'pass') {
      throw new AgentDeviceError('agent-device doctor did not pass', 'channel-unavailable')
    }
  }

  async start(): Promise<void> {
    const data = await this.command(['capabilities'])
    if (!Array.isArray(data['availableCommands'])) throw new AgentDeviceError('agent-device capabilities unavailable', 'channel-unavailable')
    this.commands = new Set(data['availableCommands'].filter((command): command is string => typeof command === 'string'))
    if (this.commands.has('snapshot')) this.capabilities.add('ui-tree')
    if (this.commands.has('gesture')) this.capabilities.add('pinch')
    this.ready = true
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.ready = false
    await this.queue
    if (this.attemptedOpen || this.prepared) await this.command(['close'])
    this.boundApp = undefined
    this.prepared = false
  }

  inputState() {
    return this.ready ? 'ready' as const : this.stopped ? 'unavailable' as const : 'starting' as const
  }

  warm(): Promise<void> {
    return this.enqueue(() => this.prepare())
  }

  private async prepare(): Promise<void> {
    if (this.prepared || !this.commands.has('prepare')) return
    await this.command(['prepare', 'ios-runner'], 45_000)
    this.prepared = true
  }

  /** Called after Tapflow's launch, before releasing its ack to the client. */
  bind(): Promise<void> {
    return this.enqueue(() => this.ensureBound())
  }

  invalidateGeometry(): void {
    this.viewport = undefined
  }

  tap(point: InteractionPoint, holdMs = 0) {
    return this.gesture('press', (viewport) => [
      'press', ...agentDevicePoint(point, viewport).map(String),
      ...(holdMs > 0 ? ['--hold-ms', String(Math.round(holdMs))] : []),
    ])
  }

  swipe(from: InteractionPoint, to: InteractionPoint, durationMs: number) {
    return this.gesture('gesture', (viewport) => {
      const [x, y] = agentDevicePoint(from, viewport)
      const [endX, endY] = agentDevicePoint(to, viewport)
      // agent-device 0.21.41 accepts the stabilization flag on swipe, but rejects it on pan.
      return ['gesture', 'pan', ...[x, y, endX - x, endY - y, Math.max(1, Math.round(durationMs))].map(String)]
    })
  }

  pinch(scale: number, center: InteractionPoint) {
    return this.gesture('gesture', (viewport) => ['gesture', 'pinch', String(scale), ...agentDevicePoint(center, viewport).map(String)])
  }

  pressKey(code: string, modifiers: number) {
    if (modifiers !== 0 || (code !== 'Enter' && code !== 'ImeAction')) return 'unsupported'
    return this.input('keyboard', ['keyboard', 'enter'])
  }

  pressButton(name: string, phase?: 'down' | 'up') {
    // Only home is advertised for iOS simulators. hardware-button is refused by the CLI on this target.
    if (name !== 'home') return 'unsupported'
    if (phase === 'down') return 'delivered'
    return this.input('home', ['home'])
  }

  typeText(text: string) {
    return text.length === 0 ? 'delivered' : this.input('type', ['type', '--', text])
  }

  queryUITree(): Promise<InteractionTree> {
    return this.enqueue(async () => {
      this.requireCommand('snapshot')
      await this.ensureBound()
      const data = await this.command(['snapshot'])
      const turn = this.options.turn()
      this.viewport = readViewport(data, turn)
      return parseAgentDeviceSnapshot(data, turn)
    })
  }

  private gesture(name: string, build: (viewport: Viewport) => string[]) {
    return this.enqueue(async () => {
      this.requireCommand(name)
      await this.ensureBound()
      if (!this.viewport) this.viewport = readViewport(await this.command(['snapshot']), this.options.turn())
      await this.command(build(this.viewport))
      return 'delivered' as const
    })
  }

  private input(name: string, args: string[]) {
    return this.enqueue(async () => {
      this.requireCommand(name)
      await this.ensureBound()
      await this.command(args)
      return 'delivered' as const
    })
  }

  private requireCommand(name: string): void {
    if (!this.commands.has(name)) throw new AgentDeviceError(`agent-device does not support ${name} on this device`, 'unsupported')
  }

  private async ensureBound(): Promise<void> {
    const bundleId = this.options.bundleId()
    if (!bundleId) throw new AgentDeviceError('Launch an app before using agent-device', 'channel-unavailable')
    if (this.boundApp === bundleId) {
      await this.prepare()
      return
    }
    this.requireCommand('open')
    // A failed open may have claimed the device before giving an error; try close during teardown.
    this.attemptedOpen = true
    this.viewport = undefined
    await this.command(['open', bundleId, '--no-post-gesture-stabilization'], 45_000)
    this.boundApp = bundleId
    await this.prepare()
    if (this.commands.has('snapshot')) {
      this.viewport = readViewport(await this.command(['snapshot']), this.options.turn())
    }
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(() => {
      if (this.stopped) throw new AgentDeviceError('agent-device session released', 'channel-unavailable')
      return action()
    })
    this.queue = pending.catch(() => {})
    return pending
  }

  private async command(args: string[], timeout = 15_000): Promise<Record<string, unknown>> {
    // Put selectors before the verb so a literal text argument can follow the CLI's option delimiter.
    const result = await this.run([...this.flags, ...args], timeout)
    let raw: Record<string, unknown>
    try {
      raw = object(JSON.parse(result.stdout) as unknown)
    } catch {
      throw new AgentDeviceError('agent-device returned no structured response', 'dispatch-failed')
    }
    const error = object(raw['error'])
    if (raw['success'] !== true || result.exitCode !== 0) {
      const message = typeof error['message'] === 'string' ? error['message'] : 'agent-device command failed'
      const reason = error['code'] === 'DEVICE_IN_USE' || error['code'] === 'SESSION_NOT_FOUND' ? 'channel-unavailable'
        : error['code'] === 'UNSUPPORTED' ? 'unsupported' : 'dispatch-failed'
      throw new AgentDeviceError(message, reason)
    }
    return object(raw['data'])
  }
}
