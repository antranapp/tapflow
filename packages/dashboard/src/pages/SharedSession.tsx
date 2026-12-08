import { useEffect, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import type { SessionTerminatedReason } from '@tapflowio/protocol'
import { useBreadcrumb } from '@/hooks/useBreadcrumb'
import { DeviceViewer } from '@/components/DeviceViewer'

/**
 * **A teammate's QA session, opened from the link they shared.** The same viewer the QA page uses, in attach mode: it
 * joins the running device as it is — no boot, no reset, no install — and drives it only once this person takes
 * control. First-time participants need the invitation token as well as a signed-in dashboard session.
 *
 * Deliberately not `useAgentSession`: that hook shuts the device down when the page closes, and closing this page
 * must only leave the session.
 */
export function SharedSession() {
  const { sessionId = '' } = useParams()
  const [params] = useSearchParams()
  const token = params.get('t') ?? undefined
  // Keyed by session: the viewer's records (the socket's share, the decoder) belong to one session.
  return <SharedView key={JSON.stringify([sessionId, token])} sessionId={sessionId} token={token} />
}

function SharedView({ sessionId, token }: { sessionId: string; token?: string }) {
  const [ended, setEnded] = useState<SessionTerminatedReason | 'busy-elsewhere' | 'mac-overloaded' | null>(null)
  const { setNode: setBreadcrumb } = useBreadcrumb()
  useEffect(() => {
    setBreadcrumb(<span className="text-sm font-medium">Shared session</span>)
    return () => setBreadcrumb(null)
  }, [setBreadcrumb])

  return (
    <div className="flex min-h-full items-center justify-center px-8 py-6">
      {ended ? (
        <p role="status" className="max-w-sm rounded-lg border bg-background p-6 text-center text-sm">The session ended.</p>
      ) : (
        <DeviceViewer sessionId={sessionId} deviceId="" attach={{ token }} onSessionEnded={setEnded} />
      )}
    </div>
  )
}
