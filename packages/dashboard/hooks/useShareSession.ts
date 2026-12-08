import { useCallback, useRef, useState } from 'react'
import type { BrowserToRelay, ShareEndReason, ShareParticipant, SharePresence, ShareRefused } from '@tapflowio/protocol'
import type { BrowserInbound } from '@/lib/types'
import { PeerCursorStore } from '@/lib/shareCursors'

/** How often this page sends its own pointer: 25 a second, under the relay's limit of 30. */
export const CURSOR_SEND_INTERVAL_MS = 40

/** The share as this page knows it. `presence` is null until the relay has put this page in a share. */
export interface ShareState {
  presence: SharePresence | null
  /** The link, once this page opened the share or rotated it. */
  link: { token: string; shareUrl?: string } | null
  /** The last refusal, for the control that asked. Cleared by the next request. */
  refusal: ShareRefused | null
  ended: ShareEndReason | null
}

const INITIAL: ShareState = { presence: null, link: null, refusal: null, ended: null }

function isSharer(presence: SharePresence | null): boolean {
  return presence !== null && (presence.isSharer ?? presence.sharer === presence.you)
}

/**
 * **A person's session shared by link — the share's half of one viewer socket.**
 *
 * Not a socket of its own, unlike `useWatchSession`: the relay knows a participant by the socket it joined on, and
 * the driver's input goes out on that same socket. So `DeviceViewer` hands every inbound message to `handle` first,
 * and this hook sends through the viewer's own `send`.
 *
 * It never sends `session:start`, `device:boot`, `app:install` or `device:shutdown` — joining, taking control and
 * leaving are all `share:*`, and nothing about them touches the device. The relay refuses a viewer's input and any
 * wipe while others are in; this is the half that does not ask it to.
 */
export function useShareSession({ sessionId, send, now = () => performance.now() }: {
  sessionId: string
  send: (msg: BrowserToRelay) => void
  now?: () => number
}) {
  const [state, setState] = useState<ShareState>(INITIAL)
  const [cursors] = useState(() => new PeerCursorStore())
  const lastCursorAt = useRef(Number.NEGATIVE_INFINITY)
  const cursorShown = useRef(false)
  const pendingCursor = useRef<{ x: number; y: number } | null>(null)
  // The same presence, read synchronously: the viewer's message handler decides on it before React re-renders.
  const presenceRef = useRef<SharePresence | null>(null)

  /** Takes the share's messages; true when the message was one, so the viewer does nothing more with it. */
  const handle = useCallback((msg: BrowserInbound): boolean => {
    // Comparisons rather than a `switch`: `inboundDisposition.test.mjs` finds a handler by its `msg.type ===`.
    if (msg.type === 'share:opened') {
      if (msg.sessionId === sessionId) {
        setState((s) => ({ ...s, link: { token: msg.token, ...(msg.shareUrl ? { shareUrl: msg.shareUrl } : {}) }, refusal: null }))
      }
      return true
    }
    if (msg.type === 'share:joined' && msg.sessionId === sessionId) {
      setState((s) => ({ ...s, refusal: null }))
      return false
    }
    if (msg.type === 'share:presence') {
      if (msg.sessionId === sessionId) {
        presenceRef.current = msg
        cursors.retain(msg.participants.map((p) => p.id).filter((id) => id !== msg.you))
        setState((s) => ({ ...s, presence: msg, ended: null }))
      }
      return true
    }
    if (msg.type === 'share:peer-cursor') {
      if (msg.sessionId === sessionId) cursors.set(msg.from, msg.hidden ? null : { x: msg.x, y: msg.y })
      return true
    }
    if (msg.type === 'share:refused') {
      if (msg.sessionId === sessionId) setState((s) => ({ ...s, refusal: msg }))
      return true
    }
    if (msg.type === 'share:ended') {
      if (msg.sessionId === sessionId) {
        presenceRef.current = null
        cursors.clear()
        setState({ ...INITIAL, ended: msg.reason })
      }
      return true
    }
    return false
  }, [sessionId, cursors])

  const roleNow = useCallback((): { shared: boolean; driving: boolean; sharer: boolean } => {
    const p = presenceRef.current
    return { shared: p !== null, driving: p !== null && p.driver === p.you, sharer: isSharer(p) }
  }, [])

  const request = useCallback((type: 'share:open' | 'share:take' | 'share:rotate' | 'share:close') => {
    setState((s) => ({ ...s, refusal: null }))
    send({ type, sessionId })
  }, [send, sessionId])

  /**
   * This page's pointer over the device, in the overlay box's 0..1. Thinned to one every `CURSOR_SEND_INTERVAL_MS`;
   * a hide always goes, once, so a teammate's view does not keep a cursor where this pointer left the device.
   */
  const sendCursor = useCallback((at: { x: number; y: number } | null) => {
    if (!at) {
      if (pendingCursor.current) {
        send({ type: 'share:cursor', sessionId, ...pendingCursor.current, space: 'frame' })
        pendingCursor.current = null
      } else if (!cursorShown.current) return
      cursorShown.current = false
      send({ type: 'share:cursor', sessionId, x: 0, y: 0, hidden: true })
      return
    }
    const t = now()
    if (t - lastCursorAt.current < CURSOR_SEND_INTERVAL_MS) {
      pendingCursor.current = at
      return
    }
    pendingCursor.current = null
    lastCursorAt.current = t
    cursorShown.current = true
    send({ type: 'share:cursor', sessionId, x: at.x, y: at.y, space: 'frame' })
  }, [send, sessionId, now])

  const { presence } = state
  const inShare = presence !== null
  return {
    state,
    cursors,
    handle,
    inShare,
    isDriver: inShare && presence.driver === presence.you,
    isSharer: isSharer(presence),
    /** Everyone but this page, for drawing their cursors. */
    peers: inShare ? presence.participants.filter((p: ShareParticipant) => p.id !== presence.you) : [],
    open: () => request('share:open'),
    take: () => request('share:take'),
    rotate: () => request('share:rotate'),
    close: () => request('share:close'),
    sendCursor,
    /** In a share, driving it, and the one who shared it — as of the last message, not the last render. */
    roleNow,
  }
}

export type ShareSession = ReturnType<typeof useShareSession>
