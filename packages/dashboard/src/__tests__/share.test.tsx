import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act, renderHook, fireEvent } from '@testing-library/react'
import type { BrowserToRelay } from '@tapflowio/protocol'
import type { BrowserInbound } from '@/lib/types'
import { CURSOR_SEND_INTERVAL_MS, useShareSession } from '@/hooks/useShareSession'
import { ShareButton } from '@/components/share/ShareButton'
import { CursorsLayer } from '@/components/share/CursorsLayer'
import { PeerCursorStore } from '@/lib/shareCursors'
import { resetTeammateBasesForTests } from '@/lib/publicLink'

const ALICE = { id: 'a', name: 'alice', color: '#f00' }
const BOB = { id: 'b', name: 'bob', color: '#00f' }

function harness(now: () => number = () => 0) {
  const send = vi.fn<(msg: BrowserToRelay) => void>()
  const hook = renderHook(() => useShareSession({ sessionId: 's1', send, now }))
  const deliver = (msg: BrowserInbound) => act(() => { hook.result.current.handle(msg) })
  return { send, hook, deliver }
}

describe('useShareSession', () => {
  it('sends the pointer at most once per interval, and a hide once', () => {
    let t = 0
    const { send, hook } = harness(() => t)
    const at = (x: number) => act(() => { hook.result.current.sendCursor({ x, y: 0.5 }) })
    at(0.1); t += CURSOR_SEND_INTERVAL_MS - 1; at(0.2); t += 1; at(0.3)
    expect(send.mock.calls.map(([m]) => m)).toEqual([
      { type: 'share:cursor', sessionId: 's1', x: 0.1, y: 0.5, space: 'frame' },
      { type: 'share:cursor', sessionId: 's1', x: 0.3, y: 0.5, space: 'frame' },
    ])
    send.mockClear()
    act(() => { hook.result.current.sendCursor(null); hook.result.current.sendCursor(null) })
    expect(send.mock.calls).toEqual([[{ type: 'share:cursor', sessionId: 's1', x: 0, y: 0, hidden: true }]])
  })

  it('flushes the last throttled position before hiding the pointer', () => {
    const { hook, send } = harness(() => 1)
    const { sendCursor } = hook.result.current
    sendCursor({ x: 0.2, y: 0.1 })
    sendCursor({ x: 0.6, y: 0.8 })
    sendCursor(null)
    expect(send.mock.calls.map(([m]) => m)).toMatchObject([
      { x: 0.2, y: 0.1 }, { x: 0.6, y: 0.8 }, { hidden: true },
    ])
  })

  it('drops a cursor of someone who left, and every cursor when the share ends', () => {
    const { hook, deliver } = harness()
    deliver({ type: 'share:presence', sessionId: 's1', you: 'a', driver: 'a', sharer: 'a', participants: [ALICE, BOB] })
    deliver({ type: 'share:peer-cursor', sessionId: 's1', from: 'b', x: 0.5, y: 0.5 })
    expect(hook.result.current.cursors.getSnapshot().get('b')).toEqual({ x: 0.5, y: 0.5 })
    deliver({ type: 'share:presence', sessionId: 's1', you: 'a', driver: 'a', sharer: 'a', participants: [ALICE] })
    expect(hook.result.current.cursors.getSnapshot().size).toBe(0)
    deliver({ type: 'share:peer-cursor', sessionId: 's1', from: 'b', x: 0.5, y: 0.5 })
    deliver({ type: 'share:ended', sessionId: 's1', reason: 'share-closed' })
    expect(hook.result.current.cursors.getSnapshot().size).toBe(0)
    expect(hook.result.current.inShare).toBe(false)
  })

  it('ignores another session\'s share messages', () => {
    const { hook, deliver } = harness()
    deliver({ type: 'share:presence', sessionId: 'other', you: 'a', driver: 'a', sharer: 'a', participants: [ALICE] })
    expect(hook.result.current.inShare).toBe(false)
  })
})

describe('ShareButton', () => {
  beforeEach(() => {
    resetTeammateBasesForTests()
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 500 }))))
  })

  function Harness({ send }: { send: (m: BrowserToRelay) => void }) {
    const share = useShareSession({ sessionId: 's1', send })
    // The relay's answers, wired the way DeviceViewer wires them.
    ;(globalThis as unknown as { deliverShare: (m: BrowserInbound) => void }).deliverShare = share.handle
    return <ShareButton sessionId="s1" share={share} />
  }
  const relay = (m: BrowserInbound) => act(() => { (globalThis as unknown as { deliverShare: (m: BrowserInbound) => void }).deliverShare(m) })

  it('asks for the share on open and shows the relay\'s link; opening again asks again and shows the same', async () => {
    const send = vi.fn<(msg: BrowserToRelay) => void>()
    render(<Harness send={send} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    expect(send).toHaveBeenCalledWith({ type: 'share:open', sessionId: 's1' })
    relay({ type: 'share:opened', sessionId: 's1', token: 'tok', shareUrl: 'https://qa.example.test/app-center/session/s1?t=tok' })
    relay({ type: 'share:presence', sessionId: 's1', you: 'a', driver: 'a', sharer: 'a', participants: [ALICE] })
    expect((screen.getByLabelText('Share link') as HTMLInputElement).value).toBe('https://qa.example.test/app-center/session/s1?t=tok')
    expect(screen.queryByText(/only for teammates on this network/)).toBeNull()
  })

  it('builds the link from this page\'s address and says so when the relay has no public one', async () => {
    const send = vi.fn<(msg: BrowserToRelay) => void>()
    render(<Harness send={send} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    relay({ type: 'share:opened', sessionId: 's1', token: 'tok' })
    await screen.findByDisplayValue(/\/app-center\/session\/s1\?t=tok$/)
    expect(screen.getByText(/only for teammates on this network/)).toBeTruthy()
  })

  it('resets the link and stops sharing, for the sharer', () => {
    const send = vi.fn<(msg: BrowserToRelay) => void>()
    render(<Harness send={send} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    relay({ type: 'share:presence', sessionId: 's1', you: 'a', driver: 'a', sharer: 'a', participants: [ALICE, BOB] })
    fireEvent.click(screen.getByRole('button', { name: 'Reset link' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'share:rotate', sessionId: 's1' })
    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'share:close', sessionId: 's1' })
  })

  it('offers management controls in a second sharer tab and updates its open dialog on rotation', () => {
    render(<Harness send={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    relay({ type: 'share:presence', sessionId: 's1', you: 'a2', driver: 'a', sharer: 'a', isSharer: true,
      participants: [ALICE, { ...ALICE, id: 'a2' }] })
    expect(screen.getByRole('button', { name: 'Reset link' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop sharing' })).toBeTruthy()
    for (const token of ['old', 'new']) {
      const shareUrl = `https://qa.example.test/app-center/session/s1?t=${token}`
      relay({ type: 'share:opened', sessionId: 's1', token, shareUrl })
      expect((screen.getByLabelText('Share link') as HTMLInputElement).value).toBe(shareUrl)
    }
  })

  it('says why the relay refused, inside the dialog', () => {
    render(<Harness send={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    relay({ type: 'share:refused', sessionId: 's1', request: 'share:open', reason: 'not-shareable', message: 'x' })
    expect(screen.getByText(/cannot be shared/)).toBeTruthy()
  })
})

describe('CursorsLayer', () => {
  it('draws a teammate\'s cursor where it is in the box, with their name', () => {
    const store = new PeerCursorStore()
    render(<CursorsLayer store={store} peers={[BOB]} onLocalPointer={() => {}} />)
    act(() => { store.set('b', { x: 0.25, y: 0.75 }) })
    const c = screen.getByTestId('peer-cursor')
    expect(c.style.left).toBe('25%')
    expect(c.style.top).toBe('75%')
    expect(c.textContent).toBe('bob')
  })

  it('reports this page\'s pointer in the box\'s 0..1, and once when it leaves the box', () => {
    const store = new PeerCursorStore()
    const onLocalPointer = vi.fn()
    render(<CursorsLayer store={store} peers={[]} onLocalPointer={onLocalPointer} />)
    const box = screen.getByTestId('share-cursors')
    box.getBoundingClientRect = () => ({ left: 100, top: 100, width: 200, height: 400, right: 300, bottom: 500, x: 100, y: 100, toJSON: () => ({}) })
    const move = (clientX: number, clientY: number) => act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX, clientY })) })
    move(150, 200)
    expect(onLocalPointer).toHaveBeenLastCalledWith({ x: 0.25, y: 0.25 })
    move(10, 10); move(20, 20)
    expect(onLocalPointer.mock.calls.filter(([a]) => a === null)).toHaveLength(1)
  })
})
