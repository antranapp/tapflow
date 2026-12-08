import type { SharePresence } from '@tapflowio/protocol'
import { Button } from '@/components/ui/button'

/**
 * **Who is in the shared session, who drives, and the way to take over.** One driver at a time; anyone else takes
 * control at once, with no request to the driver, and the driver becomes a viewer.
 */
export function PresenceBar({ presence, onTake }: { presence: SharePresence; onTake: () => void }) {
  const driving = presence.driver === presence.you
  const driver = presence.participants.find((p) => p.id === presence.driver)
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-background px-3 py-2 text-sm">
      <ul aria-label="People in this session" className="flex items-center -space-x-1.5">
        {presence.participants.map((p) => (
          <li key={p.id} className="relative">
            <span
              title={`${p.name}${p.id === presence.you ? ' (you)' : ''}${p.id === presence.driver ? ', driving' : ''}`}
              className="flex size-7 items-center justify-center rounded-full border-2 border-background text-xs font-semibold text-white"
              style={{ background: p.color, outline: p.id === presence.driver ? `2px solid ${p.color}` : undefined, outlineOffset: 1 }}
            >
              {p.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="sr-only">{p.name}{p.id === presence.you ? ' (you)' : ''}{p.id === presence.driver ? ', driving' : ''}</span>
          </li>
        ))}
      </ul>
      <p role="status" className="text-muted-foreground">
        {driving ? 'You are driving.' : driver ? `${driver.name} is driving.` : 'Nobody is driving.'}
      </p>
      {!driving && (
        <Button size="sm" onClick={onTake}>Take control</Button>
      )}
    </div>
  )
}
