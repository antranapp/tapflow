import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { getAgentHelpers, putAgentHelpers, queryKeys, type AgentHelpersView } from '@/lib/queries'
import type { AgentHelperState } from '@/lib/types'

const PLATFORM_LABEL: Record<string, string> = { ios: 'iOS agent', android: 'Android agent' }

/** Why a helper runs the way it does, in words. `saved` and `default` need none: the switch already says it. */
function sourceNote(h: AgentHelperState): string | null {
  if (h.runningSource === 'host-override') return 'Forced off on this Mac at start (TAPFLOW_DISABLE_HELPERS or TAPFLOW_AUDIO=off). Saving here does not lift it.'
  if (h.runningSource === 'unreadable') return 'The saved settings file on this Mac could not be read, so every helper started off. Saving here rewrites it.'
  return null
}

/**
 * The optional host helpers of one platform agent on one Mac: the iOS network library and the audio tap. Admin only.
 *
 * **Saved is not running.** The agent reads its settings when it starts, so a change here applies after that agent
 * restarts, and to a simulator only once it is booted again: a simulator booted earlier keeps the library in the
 * processes it already started. Both columns come from the agent itself.
 */
export function AgentHelpersCard({ agentKey, platform, agentName }: { agentKey: string; platform: string; agentName: string }) {
  const queryClient = useQueryClient()
  const key = queryKeys.agentHelpers(agentKey, platform)
  const query = useQuery({ queryKey: key, queryFn: () => getAgentHelpers(agentKey, platform), retry: false })
  const [saving, setSaving] = useState<string | null>(null)
  const title = `${PLATFORM_LABEL[platform] ?? `${platform} agent`} — optional helpers`

  async function toggle(id: string, enabled: boolean) {
    setSaving(id)
    try {
      const view = await putAgentHelpers(agentKey, platform, { [id]: enabled })
      queryClient.setQueryData<AgentHelpersView>(key, view)
      toast.success(`Saved. Restart the ${PLATFORM_LABEL[platform] ?? platform} on ${agentName} to apply it.`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save')
      void queryClient.invalidateQueries({ queryKey: key })
    } finally {
      setSaving(null)
    }
  }

  const view = query.data
  const pending = view?.helpers.filter((h) => h.saved !== h.running && h.runningSource !== 'host-override') ?? []

  return (
    <Card>
      <CardHeader><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-4">
        {query.isPending ? (
          <p className="text-sm text-muted-foreground">Asking the agent…</p>
        ) : query.isError ? (
          <p role="alert" className="text-sm text-muted-foreground">{query.error instanceof Error ? query.error.message : 'The agent did not answer.'}</p>
        ) : view ? (
          <>
            <p className="text-xs text-muted-foreground">
              Settings for the <span className="font-mono">{view.scope.account}</span> account on this Mac, kept by this
              agent only. Turning a helper off stops the features listed under it; video, touch, typing, installs and
              launches are not affected.
            </p>
            <ul className="flex flex-col gap-4">
              {view.helpers.map((h) => {
                const switchId = `helper-${platform}-${h.id}`
                const note = sourceNote(h)
                return (
                  <li key={h.id} className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-4">
                      <label htmlFor={switchId} className="text-sm font-medium">{h.label}</label>
                      <Switch
                        id={switchId}
                        checked={h.saved}
                        disabled={saving !== null}
                        onCheckedChange={(on) => void toggle(h.id, on)}
                        aria-describedby={`${switchId}-affects ${switchId}-state`}
                      />
                    </div>
                    <p id={`${switchId}-affects`} className="text-xs text-muted-foreground">When off: {h.affects}</p>
                    <p id={`${switchId}-state`} className="text-xs">
                      Saved: <strong>{h.saved ? 'on' : 'off'}</strong> · Running now: <strong>{h.running ? 'on' : 'off'}</strong>
                    </p>
                    {note && <p className="text-xs text-muted-foreground">{note}</p>}
                  </li>
                )
              })}
            </ul>
            {pending.length > 0 && (
              <div role="status" className="rounded-md border border-warning-border bg-warning p-3 text-xs">
                <p className="font-medium text-warning-foreground">Restart needed</p>
                <p className="mt-1">
                  Restart the {PLATFORM_LABEL[platform] ?? platform} on {agentName} to apply
                  {' '}{pending.map((h) => h.label).join(', ')}.
                  {platform === 'ios' && pending.some((h) => h.id === 'ios-network-hook') && (
                    <> Simulators booted before then keep the network library in the apps and processes already running; shut each one down and boot it again from tapflow.</>
                  )}
                  {pending.some((h) => h.id === 'audio-tap' && !h.saved) && (
                    <> An audio helper already running stops with its session.</>
                  )}
                </p>
              </div>
            )}
            <div className="flex justify-end">
              <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
                Refresh
              </Button>
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}
