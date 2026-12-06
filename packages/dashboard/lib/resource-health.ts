import type { AgentResources } from '@/lib/types'

export const RESOURCE_WARN_THRESHOLD = 70
export const RESOURCE_BLOCK_THRESHOLD = 80
/** A report older than this is treated as absent. One value for the QA Session cards and the Mac Resources
 *  live head, so a Mac is not live on one page and stale on the other. */
export const RESOURCE_STALE_MS = 30_000

export type ResourceHealth = 'unknown' | 'healthy' | 'warning' | 'overloaded'

export function getResourceHealth(
  res: AgentResources | undefined,
  isStale: boolean,
): ResourceHealth {
  if (!res || isStale) return 'unknown'
  const memPercent = (res.memUsedMB / res.memTotalMB) * 100
  if (res.cpuPercent > RESOURCE_BLOCK_THRESHOLD || memPercent > RESOURCE_BLOCK_THRESHOLD) return 'overloaded'
  if (res.cpuPercent >= RESOURCE_WARN_THRESHOLD || memPercent >= RESOURCE_WARN_THRESHOLD) return 'warning'
  return 'healthy'
}

/** The disk bar: how full the agent's home volume is, labelled by what is left, since a free amount is what says
 *  whether another simulator fits. Shown only, never part of the health above: a full disk is not what the relay
 *  admits on. Undefined for an agent that sends no reading. */
export function diskReading(res: AgentResources | undefined): { usedPercent: number; freeLabel: string } | undefined {
  if (!res || res.diskFreeMB === undefined || !res.diskTotalMB) return undefined
  const usedPercent = ((res.diskTotalMB - res.diskFreeMB) / res.diskTotalMB) * 100
  const freeGB = res.diskFreeMB / 1024
  const amount = freeGB >= 1024 ? `${(freeGB / 1024).toFixed(1)} TB` : `${freeGB >= 10 ? Math.round(freeGB) : freeGB.toFixed(1)} GB`
  return { usedPercent, freeLabel: `${amount} free` }
}
