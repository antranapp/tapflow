import { useId, useRef, useState } from 'react'
import { Share2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog'
import { joinPath, loadTeammateBases, type TeammateBases } from '@/lib/publicLink'
import { sharePath, shareRefusalText } from '@/lib/shareSession'
import type { ShareSession } from '@/hooks/useShareSession'

/**
 * **The web UI's control for sharing this session by link.** Pressing it asks the relay for the share (`share:open`)
 * and shows the link to copy; asking again returns the same link, so opening the dialog twice never makes a new one.
 * **Reset link** makes a new one and the old stops working; **Stop sharing** ends the session for everyone else and
 * keeps the device for the sharer.
 *
 * A dialog rather than a popover: the link is a value to copy, so it sits in a focusable read-only field (a plain-HTTP
 * page has no clipboard API), and the outcome is said inside the dialog, where a toast would not be heard.
 */
export function ShareButton({ sessionId, share }: { sessionId: string; share: ShareSession }) {
  const [open, setOpen] = useState(false)
  const [bases, setBases] = useState<TeammateBases | null>(null)
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null)
  const linkRef = useRef<HTMLInputElement>(null)
  const statusId = useId()
  const { link, refusal, presence } = share.state

  const url = link
    ? link.shareUrl ?? (bases ? joinPath(bases.linkBase, sharePath(sessionId, link.token)) : null)
    : null
  // The relay names an address only when it has one a teammate can reach; without it the link is this page's own.
  const localOnly = link !== null && link.shareUrl === undefined
  const people = presence?.participants.length ?? 0

  function onOpenChange(next: boolean) {
    setOpen(next)
    setCopied(null)
    if (!next) return
    // Asking again is safe: the relay returns the share already open rather than a new token.
    share.open()
    void loadTeammateBases().then(setBases)
  }

  async function copy() {
    if (!url) return
    try {
      if (!navigator.clipboard) throw new Error('no clipboard')
      await navigator.clipboard.writeText(url)
      setCopied('copied')
    } catch {
      linkRef.current?.select()
      setCopied('failed')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant={share.inShare ? 'secondary' : 'outline'} size="sm">
          <Share2 aria-hidden="true" />
          {share.inShare ? `Sharing · ${people}` : 'Share'}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share this session</DialogTitle>
          <DialogDescription>
            Teammates signed in to this dashboard can open the link and join this device as it is. Nothing is reset or
            reinstalled. One person drives at a time, and anyone can take control.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <Input
              ref={linkRef}
              readOnly
              aria-label="Share link"
              aria-describedby={statusId}
              value={url ?? ''}
              placeholder="Creating link…"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button onClick={() => void copy()} disabled={!url}>Copy link</Button>
          </div>
          <p id={statusId} role="status" className="text-sm text-muted-foreground">
            {refusal ? shareRefusalText(refusal.reason)
              : copied === 'copied' ? 'Copied.'
              : copied === 'failed' ? 'Could not copy. The link is selected: copy it with your keyboard.'
              : localOnly && url ? 'This link works only for teammates on this network: the relay has no public address.'
              : ''}
          </p>
          {presence && presence.participants.length > 0 && (
            <ul aria-label="People in this session" className="flex flex-col gap-1 text-sm">
              {presence.participants.map((p) => (
                <li key={p.id} className="flex items-center gap-2">
                  <span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: p.color }} />
                  {p.name}{p.id === presence.you ? ' (you)' : ''}{p.id === presence.driver ? ' · driving' : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
        {share.isSharer && (
          <DialogFooter>
            <Button variant="outline" onClick={share.rotate}>Reset link</Button>
            <Button variant="destructive" onClick={() => { share.close(); setOpen(false) }}>Stop sharing</Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
