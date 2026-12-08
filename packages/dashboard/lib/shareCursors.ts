import type { Point } from '@tapflowio/protocol'

/** Where a teammate's pointer is over the shared device: a point in the overlay box, 0..1 on each axis. */
export type PeerCursor = Point

/**
 * **Teammates' pointers, outside React.** A pointer moves at the display's rate and up to four teammates share one
 * device, so keeping these in component state would re-render the viewer for every move of every one of them. The
 * layer that draws them subscribes here (`useSyncExternalStore`), and nothing else does — the same split as
 * `lib/touchMarks/store.ts`.
 */
export class PeerCursorStore {
  private cursors = new Map<string, PeerCursor>()
  private snapshot: ReadonlyMap<string, PeerCursor> = new Map()
  private listeners = new Set<() => void>()

  /** `null` hides the cursor: the teammate's pointer left the device. */
  set(id: string, at: PeerCursor | null): void {
    if (at) this.cursors.set(id, at)
    else if (!this.cursors.delete(id)) return
    this.emit()
  }

  /** Drops everyone not in `ids`: a teammate who left keeps no cursor on the screen. */
  retain(ids: readonly string[]): void {
    let changed = false
    for (const id of this.cursors.keys()) if (!ids.includes(id)) { this.cursors.delete(id); changed = true }
    if (changed) this.emit()
  }

  clear(): void {
    if (this.cursors.size === 0) return
    this.cursors.clear()
    this.emit()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): ReadonlyMap<string, PeerCursor> => this.snapshot

  private emit(): void {
    this.snapshot = new Map(this.cursors)
    for (const l of this.listeners) l()
  }
}
