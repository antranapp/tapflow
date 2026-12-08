import type { ShareEndReason, ShareRefusal } from '@tapflowio/protocol'

/** The path a share link opens: the shared-session page, with the token the relay minted. */
export function sharePath(sessionId: string, token: string): string {
  return `/app-center/session/${encodeURIComponent(sessionId)}?t=${encodeURIComponent(token)}`
}

/** Why the relay refused a share request, in words a teammate can act on. */
export function shareRefusalText(reason: ShareRefusal): string {
  switch (reason) {
    case 'session-not-found': return 'This session has ended.'
    case 'not-permitted': return 'Only the person who shared this session can do that. Sign in to the dashboard to join a shared session.'
    case 'bad-token': return 'This link no longer works. Ask for a new one.'
    case 'not-shareable': return 'This session cannot be shared: it is held by an AI agent or a flow run.'
    case 'participants-full': return 'This session already has as many people as it allows. Try again later.'
    case 'busy-switching': return 'The device is starting up or installing. Try again in a moment.'
  }
}

/** Why a shared session ended for this page. */
export function shareEndText(reason: ShareEndReason): string {
  switch (reason) {
    case 'session-ended': return 'The session ended.'
    case 'share-closed': return 'The person who shared this session stopped sharing it.'
  }
}
