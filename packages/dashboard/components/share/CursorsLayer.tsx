import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { ShareParticipant } from '@tapflowio/protocol'
import type { PeerCursorStore } from '@/lib/shareCursors'

/**
 * **Teammates' pointers over the shared device, and this page's own sent to them.**
 *
 * Mounted through the screen's `overlay`, so it covers the same box on every participant's page — the whole frame on
 * iOS, the picture's box on Android — and a point in it (0..1 on each axis) lands on the same spot of the device for
 * everyone. Everyone sees the same device in the same turn: the turn is the device's own (iOS `streamRotation`,
 * Android `bodyRotation`), not a viewer's state.
 *
 * **The pointer is read from `window`, not from this box**, because a viewer's controls are `inert` while someone
 * else drives, and an inert subtree receives no pointer events. Takes no input itself (`pointer-events: none`).
 */
export function CursorsLayer({ store, peers, onLocalPointer }: {
  store: PeerCursorStore
  peers: ShareParticipant[]
  onLocalPointer: (at: { x: number; y: number } | null) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const cursors = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const report = useRef(onLocalPointer)
  useEffect(() => { report.current = onLocalPointer })

  useEffect(() => {
    let inside = false
    const onMove = (e: PointerEvent) => {
      const r = box.current?.getBoundingClientRect()
      if (!r || r.width === 0 || r.height === 0) return
      const x = (e.clientX - r.left) / r.width
      const y = (e.clientY - r.top) / r.height
      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) { inside = true; report.current({ x, y }) }
      else if (inside) { inside = false; report.current(null) }
    }
    const onLeave = () => { if (inside) { inside = false; report.current(null) } }
    window.addEventListener('pointermove', onMove)
    document.documentElement.addEventListener('pointerleave', onLeave)
    return () => {
      window.removeEventListener('pointermove', onMove)
      document.documentElement.removeEventListener('pointerleave', onLeave)
      if (inside) report.current(null)
    }
  }, [])

  return (
    <div ref={box} aria-hidden="true" data-testid="share-cursors" className="pointer-events-none absolute inset-0" style={{ zIndex: 7 }}>
      {peers.map((p) => {
        const at = cursors.get(p.id)
        if (!at) return null
        return (
          <div
            key={p.id}
            data-testid="peer-cursor"
            data-peer={p.id}
            className="absolute flex items-start gap-1"
            style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%`, transition: 'left 40ms linear, top 40ms linear' }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" style={{ filter: 'drop-shadow(0 1px 1px rgb(0 0 0 / 0.35))' }}>
              <path d="M1 1 L1 13 L4.5 9.5 L7 15 L9 14 L6.5 8.5 L11.5 8.5 Z" fill={p.color} stroke="white" strokeWidth="1" />
            </svg>
            <span className="mt-3 rounded px-1.5 py-0.5 text-[11px] font-medium leading-none text-white whitespace-nowrap" style={{ background: p.color }}>
              {p.name}
            </span>
          </div>
        )
      })}
    </div>
  )
}
