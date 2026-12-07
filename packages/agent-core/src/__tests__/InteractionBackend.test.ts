import { describe, expect, it, vi } from 'vitest'
import { InteractionRegistry, streamingGestures, type InteractionBackend } from '../InteractionBackend.js'

const create = (): InteractionBackend => ({
  start: vi.fn(),
  stop: vi.fn(),
  inputState: () => 'ready',
  capabilities: new Set(),
  tap: () => 'delivered',
  swipe: () => 'delivered',
  typeText: () => 'delivered',
  pressKey: () => 'delivered',
  pressButton: () => 'delivered',
})

describe('InteractionRegistry', () => {
  it('selects per holder on the same device', async () => {
    const registry = new InteractionRegistry<string>()
    const native = create()
    const external = create()
    const probe = vi.fn((device: string) => device === 'device')
    registry.register('native', () => native, { platforms: ['ios'] })
    registry.register('agent-device', () => external, { platforms: ['ios'], canRun: probe })
    const warn = vi.fn()
    expect(await registry.resolve('ios', 'dashboard', 'agent-device', 'device', warn)).toEqual({ name: 'native', backend: native })
    expect(await registry.resolve('ios', 'mcp', 'agent-device', 'device', warn)).toEqual({ name: 'agent-device', backend: external })
    expect(probe.mock.calls).toEqual([['device']])
  })

  it.each(['missing', 'unavailable', 'failed'])('logs and serves native when external is %s', async (kind) => {
    const registry = new InteractionRegistry<string>()
    const native = create()
    registry.register('native', () => native, { platforms: ['ios'] })
    if (kind !== 'missing') registry.register(kind, create, {
      platforms: ['ios'],
      canRun: () => {
        if (kind === 'failed') throw new Error('agent-device is not on PATH')
        return false
      },
    })
    const warn = vi.fn()
    const { backend } = await registry.resolve('ios', 'mcp', kind, 'device', warn)
    expect(await backend.tap({ x: 0.5, y: 0.5 })).toBe('delivered')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"${kind}" for ios:`))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('falling back to native'))
  })
})

describe('native streaming gestures', () => {
  it('streams a normalized swipe and returns the terminal dispatch refusal', async () => {
    const touchMove = vi.fn()
    const sleep = vi.fn(async () => {})
    const backend = streamingGestures({
      touchStart: vi.fn(),
      touchMove,
      touchEnd: () => 'channel-starting',
      touchCancel: vi.fn(),
    }, sleep)
    expect(await backend.swipe({ x: 0.1, y: 0.2 }, { x: 0.1, y: 0.6 }, 32)).toBe('channel-starting')
    expect(touchMove).toHaveBeenNthCalledWith(1, { x: 0.1, y: 0.4 }, undefined)
    expect(touchMove).toHaveBeenNthCalledWith(2, { x: 0.1, y: 0.6 }, undefined)
    expect(sleep).toHaveBeenCalledTimes(2)
  })
})
