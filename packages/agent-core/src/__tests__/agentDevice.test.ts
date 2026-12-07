import { describe, expect, it, vi } from 'vitest'
import { AgentDeviceBackend, agentDevicePoint, parseAgentDeviceSnapshot, type AgentDeviceRunner } from '../utils/agentDevice.js'
import snapshot from './fixtures/agent-device-ios.json'

const ok = (data: unknown) => ({ stdout: JSON.stringify({ success: true, data }), exitCode: 0 })
const build = () => {
  const run = vi.fn<AgentDeviceRunner>(async (args) => {
    switch (args[7]) {
      case 'doctor': return ok({ status: 'pass' })
      case 'capabilities': return ok({ availableCommands: ['open', 'prepare', 'press', 'gesture', 'snapshot', 'home', 'type', 'keyboard'] })
      case 'snapshot': return ok(snapshot)
      default: return ok({})
    }
  })
  const backend = new AgentDeviceBackend({ udid: 'reserved-simulator', bundleId: () => 'com.apple.Preferences', turn: () => 0, run })
  const command = (...args: string[]) => ['--platform', 'ios', '--udid', 'reserved-simulator', '--session', 'tapflow-reserved-simulator', '--json', ...args]
  return { backend, command, run }
}

describe('agent-device backend', () => {
  it('binds the launched app, converts points and pans with a duration', async () => {
    const { backend, command, run } = build()
    await backend.probe()
    await backend.start()
    expect(await backend.tap({ x: 0.5, y: 0.5 }, 600)).toBe('delivered')
    expect(await backend.swipe({ x: 0.5, y: 0.75 }, { x: 0.25, y: 0.5 }, 300)).toBe('delivered')
    expect(run).toHaveBeenCalledWith(command('open', 'com.apple.Preferences', '--no-post-gesture-stabilization'), 45_000)
    expect(run).toHaveBeenCalledWith(command('press', '201', '437', '--hold-ms', '600'), 15_000)
    expect(run).toHaveBeenCalledWith(command('gesture', 'pan', '201', '656', '-100', '-219', '300'), 15_000)
    await backend.stop()
    expect(run).toHaveBeenLastCalledWith(command('close'), 15_000)
  })

  it.each([
    { code: 'DEVICE_IN_USE', exitCode: 1, reason: 'channel-unavailable' },
    { code: 'COMMAND_FAILED', exitCode: 0, reason: 'dispatch-failed' },
    { code: 'COMMAND_FAILED', exitCode: 2, reason: 'dispatch-failed' },
  ])('reports $code with the CLI error and its protocol reason', async ({ code, exitCode, reason }) => {
    const { backend, run } = build()
    await backend.start()
    await backend.bind()
    run.mockResolvedValueOnce({ stdout: JSON.stringify({ success: false, error: { code, message: 'CLI error text' } }), exitCode })
    await expect(backend.pressButton('home')).rejects.toMatchObject({ reason, message: 'CLI error text' })
  })

  it('maps a real snapshot into normalized elements and maps a landscape framebuffer point back to its interface', () => {
    const tree = parseAgentDeviceSnapshot(snapshot, 0)
    expect(tree).toMatchObject({
      aspect: 402 / 874,
      interfaceTurn: 0,
      elements: expect.arrayContaining([
        { role: 'button', rawRole: 'Button', enabled: true, label: 'General', identifier: 'com.apple.settings.general',
          frame: { x: 20 / 402, y: 330 / 874, width: 362 / 402, height: 44 / 874 } },
        expect.objectContaining({ role: 'input', label: 'Search', secure: false }),
      ]),
    })
    expect(agentDevicePoint({ x: 0.25, y: 0.75 }, { width: 874, height: 402, turn: 270 })).toEqual([656, 302])
  })
})
