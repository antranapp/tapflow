import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentDeviceBackend, agentDevicePoint, parseAgentDeviceSnapshot, type AgentDeviceRunner } from '../utils/agentDevice.js'
import snapshot from './fixtures/agent-device-ios.json'
import landscape from './fixtures/agent-device-ios-landscape.json'
import { toFramePoint } from '@tapflowio/protocol/screen'

const ok = (data: unknown) => ({ stdout: JSON.stringify({ success: true, data }), exitCode: 0 })
const backends: AgentDeviceBackend[] = []
const build = () => {
  const run = vi.fn<AgentDeviceRunner>(async (args) => {
    switch (args[args[3] === 'daemon' ? 3 : 9]) {
      case 'doctor': return ok({ status: 'pass' })
      case 'capabilities': return ok({ availableCommands: ['open', 'prepare', 'press', 'gesture', 'snapshot', 'home', 'type', 'keyboard'] })
      case 'snapshot': return ok(snapshot)
      case 'batch': return ok({ executed: 1, results: [{ ok: true }] })
      case 'daemon': return ok({ cleanupConfidence: 'known' })
      default: return ok({})
    }
  })
  const backend = new AgentDeviceBackend({ udid: 'reserved-simulator', bundleId: () => 'com.apple.Preferences', turn: () => 0, run })
  backends.push(backend)
  const stateFlags = () => ['--state-dir', run.mock.calls[0]?.[0][1], '--json']
  const command = (...args: string[]) => [...stateFlags(), '--platform', 'ios', '--udid', 'reserved-simulator', '--session', 'tapflow-reserved-simulator', ...args]
  return { backend, command, run, stateFlags }
}

describe('agent-device backend', () => {
  afterEach(async () => { await Promise.allSettled(backends.splice(0).map((backend) => backend.stop())) })

  it.each(['snapshot', 'open'])('starts no operational command after release during %s', async (verb) => {
    const { backend, run } = build()
    await backend.start()
    if (verb === 'snapshot') await backend.bind()
    let finish!: (result: Awaited<ReturnType<AgentDeviceRunner>>) => void
    const pending = new Promise<Awaited<ReturnType<AgentDeviceRunner>>>(resolve => { finish = resolve })
    run.mockImplementationOnce(() => pending)
    const input = verb === 'snapshot' ? backend.tap({ x: 0.5, y: 0.5 }) : backend.typeText('text')
    await vi.waitFor(() => expect(run.mock.lastCall?.[0][9]).toBe(verb))
    const stopped = backend.stop()
    const released = expect(input).rejects.toThrow('session released')
    finish(ok(snapshot))
    await released
    await stopped
    const commands = run.mock.calls.map(([args]) => args[9] ?? args[3])
    expect(commands.slice(commands.lastIndexOf(verb) + 1)).toEqual(['close', 'daemon'])
  })

  it('binds the launched app, converts points and pans with a duration', async () => {
    const { backend, command, run, stateFlags } = build()
    await backend.start()
    expect(await backend.tap({ x: 0.5, y: 0.5 }, 600)).toBe('delivered')
    expect(await backend.swipe({ x: 0.5, y: 0.75 }, { x: 0.25, y: 0.5 }, 300)).toBe('delivered')
    expect(run).toHaveBeenCalledWith(command('open', 'com.apple.Preferences', '--no-post-gesture-stabilization'), 45_000)
    expect(run).toHaveBeenCalledWith(command('press', '201', '437', '--hold-ms', '600'), 15_000)
    expect(run).toHaveBeenCalledWith(command('gesture', 'pan', '201', '656', '-100', '-219', '300'), 15_000)
    await backend.stop()
    expect(run.mock.calls.slice(-2)).toEqual([
      [command('close'), 15_000],
      [[...stateFlags(), 'daemon', 'stop', '--clean'], 30_000],
    ])
  })

  it('cleans its own daemon after a failed close and leaves the second backend on a separate daemon', async () => {
    const first = build()
    const second = build()
    await first.backend.start()
    await first.backend.bind()
    await second.backend.start()
    expect(new Set([first.stateFlags()[1], second.stateFlags()[1]]).size).toBe(2)
    first.run.mockResolvedValueOnce({ stdout: JSON.stringify({ success: false, error: { message: 'close refused' } }), exitCode: 1 })
    await expect(first.backend.stop()).rejects.toThrow('close refused')
    expect(first.run).toHaveBeenLastCalledWith([...first.stateFlags(), 'daemon', 'stop', '--clean'], 30_000)
    await second.backend.stop()
  })

  it('sends the append step through stdin and verifies the batch result', async () => {
    const { backend, command, run } = build()
    await backend.start()
    await backend.bind()
    const text = '--한글\nmore'
    expect(await backend.typeText(text)).toBe('delivered')
    expect(run).toHaveBeenLastCalledWith(
      command('batch', '--steps-file', '/dev/stdin', '--on-error', 'stop'),
      15_000,
      JSON.stringify([{ command: 'type', input: { text } }]),
    )
    run.mockResolvedValueOnce(ok({ executed: 1, results: [{ ok: false, error: { message: text } }] }))
    await expect(backend.typeText(text)).rejects.toThrow('agent-device could not type into the focused input')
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
      aspect: 874 / 402,
      interfaceTurn: 0,
      elements: expect.arrayContaining([
        { role: 'button', rawRole: 'Button', enabled: true, label: 'General', identifier: 'com.apple.settings.general',
          frame: { x: 20 / 402, y: 330 / 874, width: (382 - 20) / 402, height: 44 / 874 } },
        expect.objectContaining({ role: 'input', label: 'Search', secure: false }),
      ]),
    })
    expect(agentDevicePoint({ x: 0.25, y: 0.75 }, { width: 874, height: 402, turn: 270 })).toEqual([656, 302])
  })

  it('preserves landscape interface frames and maps their centres to the same points for input', () => {
    const tree = parseAgentDeviceSnapshot(landscape, 270)
    expect(tree).toMatchObject({ interfaceTurn: 270, aspect: 402 / 874 })
    expect(tree.elements.map(({ label }) => label)).toEqual(['Bookmarks', 'Clipped'])
    const { frame } = tree.elements[0]!
    const [x, y] = toFramePoint(tree.interfaceTurn, [frame.x + frame.width / 2, frame.y + frame.height / 2])
    expect(agentDevicePoint({ x, y }, { width: 874, height: 402, turn: 270 })).toEqual([168, 25])
    expect(tree.elements[1]!.frame).toEqual({ x: 0, y: 390 / 402, width: 40 / 874, height: 1 - 390 / 402 })
  })
})
