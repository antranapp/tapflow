import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'
import type { BrowserToRelay, SharePresence } from '@tapflowio/protocol'
import type { BrowserInbound } from '@/lib/types'

// **A session shared by link.** The promise is that joining, taking control, an agent restart and leaving never wipe
// the app — so these tests read what the viewer *sent*: no `session:start`, `device:boot` or `app:install` where a
// shared page must not send one. The relay enforces the same (sessionShare.relay.test.ts); this is the half that does
// not ask it to. Harness as in `DeviceViewer.keepInstalled.test.tsx`, with `connected` switchable for a reconnect.
const send = vi.fn<(msg: BrowserToRelay) => void>()
let deliver: ((msg: BrowserInbound) => void) | null = null
let connected = true

vi.mock('@/hooks/useRelay', () => ({
  useRelay: (onMessage: (msg: BrowserInbound) => void) => {
    deliver = onMessage
    return { send, connected }
  },
}))
vi.mock('@/hooks/usePerfMode', () => ({ usePerfMode: () => ({ perfMode: false, visible: false }) }))
vi.mock('@/hooks/useAudioPlayback', () => ({ useAudioPlayback: () => ({ pushFrame: vi.fn() }) }))
vi.mock('@/lib/decoders/pickDecoder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/decoders/pickDecoder')>()),
  canDecodeH264: () => false,
}))
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: (...a: unknown[]) => toastError(...a), info: vi.fn() } }))

const { DeviceViewer } = await import('@/components/DeviceViewer')

const sent = () => send.mock.calls.map(([m]) => m)
const types = () => sent().map((m) => m.type)
// One act per message: they arrive in separate ticks, and the viewer's handler then sees what the last one changed.
const deliverAll = (...msgs: BrowserInbound[]) => { for (const m of msgs) act(() => { deliver!(m) }) }

const CHROME = {
  framePng: 'iVBORw0KGgo=', bezelWidth: 10, bezelHeight: 10,
  compositeWidth: 100, compositeHeight: 200,
  padding: { left: 0, right: 0, top: 0, bottom: 0 },
  screenRect: { x: 10, y: 20, width: 80, height: 160 },
  screenCornerRadius: 0, logicalWidth: 50, logicalHeight: 100, buttons: [],
}
const ALICE = { id: 'a', name: 'alice', color: '#f00' }
const BOB = { id: 'b', name: 'bob', color: '#00f' }
const presence = (you: string, driver: string | null, sharer = 'a'): BrowserInbound =>
  ({ type: 'share:presence', sessionId: 's1', you, driver, sharer, participants: [ALICE, BOB] } satisfies SharePresence)
const joinedBy = (buildId?: number): BrowserInbound =>
  ({ type: 'share:joined', sessionId: 's1', deviceId: 'dev-1', capabilities: [], ...(buildId !== undefined ? { buildId } : {}) })
const ready = (requestId?: string): BrowserInbound =>
  ({ type: 'device:ready', sessionId: 's1', ...(requestId ? { requestId } : {}), payload: { deviceId: 'dev-1' } })

/** Bob opens Alice's link, in the relay's order: joined, the replay of the screen and its ready, then the presence. */
function bobJoins() {
  const view = render(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'tok' }} />)
  deliverAll(joinedBy(7), { type: 'session:chrome', sessionId: 's1', payload: CHROME }, ready(), presence('b', 'a'))
  return view
}

describe('a viewer joined by a share link', () => {
  beforeEach(() => { send.mockClear(); toastError.mockClear(); deliver = null; connected = true })

  it('joins with the token, and sends nothing that starts, boots or installs', () => {
    bobJoins()
    expect(sent()[0]).toEqual({ type: 'share:join', sessionId: 's1', token: 'tok' })
    expect(types()).not.toContain('session:start')
    expect(types()).not.toContain('device:boot')
    expect(types()).not.toContain('app:install')
  })

  it('shows the app as installed, so Launch is there without an install of its own', () => {
    bobJoins()
    deliverAll(presence('b', 'b'))
    expect(screen.getByRole('button', { name: /launch/i })).toBeTruthy()
  })

  it('takes no input while someone else drives, and takes it once this page drives', () => {
    const { container } = bobJoins()
    expect(container.querySelector('[inert]')).not.toBeNull()
    deliverAll(presence('b', 'b'))
    expect(container.querySelector('[inert]')).toBeNull()
  })

  it('releases an outstanding Launch when another participant takes the device', () => {
    bobJoins()
    deliverAll(presence('b', 'b'))
    const launch = screen.getByRole('button', { name: 'Launch app' }) as HTMLButtonElement
    fireEvent.click(launch)
    expect(launch.disabled).toBe(true)
    deliverAll(presence('b', 'a'), presence('b', 'b'))
    expect(launch.disabled).toBe(false)
  })

  it('does not boot after an agent restart while someone else drives — the relay boots it, app-only', () => {
    bobJoins()
    send.mockClear()
    deliverAll({ type: 'session:rebound', sessionId: 's1', capabilities: [] })
    expect(types()).not.toContain('device:boot')
    // The relay's own boot answers with an id this page never sent; still no install.
    deliverAll({ type: 'device:booting', sessionId: 's1' }, ready('relay-minted'))
    expect(types()).not.toContain('app:install')
  })

  it('receives the relay’s rebind boot while driving and restores Launch without installing', () => {
    bobJoins()
    deliverAll(presence('b', 'b'))
    send.mockClear()
    deliverAll({ type: 'session:rebound', sessionId: 's1', capabilities: [] })
    expect(types()).not.toContain('device:boot')
    deliverAll({ type: 'device:booting', sessionId: 's1' }, ready('relay-rebind'))
    expect(types()).not.toContain('app:install')
    expect(screen.getByRole('button', { name: /launch/i })).toBeTruthy()
  })

  it('leaves the share when the page goes, and sends no shutdown', () => {
    const view = bobJoins()
    send.mockClear()
    view.unmount()
    expect(types()).toEqual(['share:leave'])
  })

  it('reports shared teardown ownership until this page keeps the ordinary session', () => {
    const onShareOwnership = vi.fn()
    render(<DeviceViewer sessionId="s1" deviceId="dev-1" onShareOwnership={onShareOwnership} />)
    deliverAll(presence('a', 'a'), { type: 'share:ended', sessionId: 's1', reason: 'share-closed', kept: true })
    expect(onShareOwnership.mock.calls).toEqual([['s1', true], ['s1', false]])
  })

  it('retries a full room after reconnect and clears the refusal on admission', () => {
    vi.useFakeTimers()
    try {
      const view = bobJoins()
      send.mockClear()
      connected = false
      view.rerender(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'tok' }} />)
      connected = true
      view.rerender(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'tok' }} />)
      expect(sent()).toEqual([{ type: 'share:join', sessionId: 's1' }])
      const refused = { type: 'share:refused', sessionId: 's1', request: 'share:join', reason: 'participants-full', message: 'full' } as const
      send.mockClear()
      deliverAll(refused)
      act(() => vi.advanceTimersByTime(5_000))
      expect(sent()).toEqual([{ type: 'share:join', sessionId: 's1' }])
      deliverAll(joinedBy(7), presence('b', 'a'))
      expect(screen.getByRole('button', { name: /take control/i })).toBeTruthy()
      deliverAll(refused)
      view.unmount()
      send.mockClear()
      act(() => vi.advanceTimersByTime(5_000))
      expect(sent()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains a first-time joiner’s token across full-room retries and stops on a permanent refusal', () => {
    vi.useFakeTimers()
    try {
      render(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'tok' }} />)
      send.mockClear()
      const refused = { type: 'share:refused', sessionId: 's1', request: 'share:join', message: 'refused' } as const
      deliverAll({ ...refused, reason: 'participants-full' })
      act(() => vi.advanceTimersByTime(5_000))
      expect(sent()).toEqual([{ type: 'share:join', sessionId: 's1', token: 'tok' }])
      deliverAll({ ...refused, reason: 'bad-token' })
      expect(sent().at(-1)).toEqual({ type: 'share:join', sessionId: 's1' })
      deliverAll({ ...refused, reason: 'bad-token' })
      send.mockClear()
      act(() => vi.advanceTimersByTime(5_000))
      expect(sent()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])('tries the signed-in account once after an expired invitation (returning=%s)', returning => {
    render(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'old' }} />)
    const rejected = { type: 'share:refused', sessionId: 's1', request: 'share:join', reason: 'bad-token', message: 'expired' } as const
    expect(sent()).toEqual([{ type: 'share:join', sessionId: 's1', token: 'old' }])
    deliverAll(rejected)
    expect(sent()).toEqual([
      { type: 'share:join', sessionId: 's1', token: 'old' },
      { type: 'share:join', sessionId: 's1' },
    ])
    expect(screen.queryByText(/no longer works/)).toBeNull()
    if (returning) {
      deliverAll(joinedBy(7), presence('b', 'a'))
      expect(screen.getByRole('button', { name: /take control/i })).toBeTruthy()
    } else {
      deliverAll(rejected)
      expect(screen.getByRole('status').textContent).toMatch(/no longer works/)
    }
    expect(types()).toEqual(['share:join', 'share:join'])
  })

  it('says the share was stopped, for a viewer', () => {
    bobJoins()
    deliverAll({ type: 'share:ended', sessionId: 's1', reason: 'share-closed' })
    expect(screen.getByText(/stopped sharing/)).toBeTruthy()
  })

  it('ends the previous driver’s page when the sharer takes the device back', () => {
    bobJoins()
    deliverAll(presence('b', 'b'), { type: 'share:ended', sessionId: 's1', reason: 'share-closed' })
    expect(screen.getByText(/stopped sharing/)).toBeTruthy()
  })

  it('keeps the device when the share is stopped while it drives, and a reconnect then starts the session', () => {
    const view = bobJoins()
    deliverAll(presence('b', 'b', 'b'), { type: 'share:ended', sessionId: 's1', reason: 'share-closed', kept: true })
    expect(screen.queryByText(/stopped sharing/)).toBeNull()
    send.mockClear()
    connected = false
    view.rerender(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'tok' }} />)
    connected = true
    view.rerender(<DeviceViewer sessionId="s1" deviceId="" attach={{ token: 'tok' }} />)
    expect(types()).toContain('session:start')
    expect(types()).not.toContain('share:join')
  })

  it('shows the share controls to the sharer who came back by link, and to nobody else there', () => {
    bobJoins()
    expect(screen.queryByRole('button', { name: /sharing|share/i })).toBeNull()
    deliverAll(presence('b', 'a', 'b'))
    expect(screen.getByRole('button', { name: /sharing/i })).toBeTruthy()
  })

  it('does not toast an input the relay refused because someone else took control', () => {
    bobJoins()
    deliverAll({ type: 'input:error', sessionId: 's1', requestId: 'r', reason: 'not-session-owner' })
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('the sharer\'s own viewer', () => {
  beforeEach(() => { send.mockClear(); deliver = null; connected = true })

  it('offers Share only when the relay understands it', () => {
    const view = render(<DeviceViewer sessionId="s1" deviceId="dev-1" buildId={7} />)
    deliverAll(ready())
    const install = sent().find((msg) => msg.type === 'app:install')!
    deliverAll({ type: 'app:install-done', sessionId: 's1', requestId: install.requestId })
    expect(screen.queryByRole('button', { name: /share/i })).toBeNull()
    view.rerender(<DeviceViewer sessionId="s1" deviceId="dev-1" buildId={7} shareSupported />)
    expect(screen.getByRole('button', { name: 'Share' })).toBeTruthy()
  })

  it('rejoins the share on a reconnect, not with session:start, and boots nothing on its own', () => {
    const view = render(<DeviceViewer sessionId="s1" deviceId="dev-1" buildId={7} shareSupported />)
    deliverAll({ type: 'session:joined', sessionId: 's1', capabilities: [] }, presence('a', 'b'))
    send.mockClear()
    connected = false
    view.rerender(<DeviceViewer sessionId="s1" deviceId="dev-1" buildId={7} shareSupported />)
    connected = true
    view.rerender(<DeviceViewer sessionId="s1" deviceId="dev-1" buildId={7} shareSupported />)
    expect(types()).toEqual(['share:join'])
  })

  it('hides Restart while shared: a shutdown in a share is a leave', () => {
    render(<DeviceViewer sessionId="s1" deviceId="dev-1" buildId={7} shareSupported />)
    deliverAll({ type: 'session:joined', sessionId: 's1', capabilities: [] }, { type: 'session:chrome', sessionId: 's1', payload: CHROME }, ready())
    expect(screen.queryByRole('button', { name: 'Restart the device' })).not.toBeNull()
    deliverAll(presence('a', 'a'))
    expect(screen.queryByRole('button', { name: 'Restart the device' })).toBeNull()
  })
})
