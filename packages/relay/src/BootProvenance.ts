import type { DeviceReport } from '@tapflowio/protocol'
import type { AgentIdentity, Session } from './SessionManager.js'
import { isAiClientKind } from './SessionManager.js'

const MAX_BOOT_RECORDS = 1024
type AutomatedBoot = { booterClass: 'automated'; at: number; bootId: string }

// Agent names may collide. An agent without a machine ID can still lease via the live session.
function namespace(agent: AgentIdentity): string | undefined {
  return agent.agentId ? JSON.stringify([agent.agentId, agent.agentPlatform]) + ':' : undefined
}

function deviceKey(session: Session): string | undefined {
  const prefix = namespace(session)
  return prefix ? prefix + session.deviceId : undefined
}

/** Outlives an evicted session, but only the current relay process. */
export class BootProvenance {
  private readonly records = new Map<string, AutomatedBoot>()

  remember(session: Session, bootId: string): void {
    const key = deviceKey(session)
    if (!key || !session.lastBoot || session.lastBootPending) return
    const boot: AutomatedBoot = { booterClass: 'automated', at: session.lastBoot.at, bootId }
    session.lastBoot = boot
    this.records.delete(key)
    this.records.set(key, boot)
    if (this.records.size > MAX_BOOT_RECORDS) {
      const oldest = this.records.keys().next()
      if (!oldest.done) this.records.delete(oldest.value)
    }
  }

  forget(session: Session): void {
    const key = deviceKey(session)
    if (key) this.records.delete(key)
    if (session.lastBoot?.bootId) session.lastBoot = undefined
    if (session.lastBootPending?.prev?.bootId) session.lastBootPending.prev = undefined
  }

  manualHold(session: Session): void {
    const key = deviceKey(session)
    const last = session.lastBootPending ? session.lastBootPending.prev : session.lastBoot
    const boot = last?.bootId ? last : key ? this.records.get(key) : undefined
    // The pending cold boot may have no preceding marker. Its own settlement still belongs to this takeover.
    if (session.lastBootPending && session.lastBoot) session.lastBoot = { ...session.lastBoot, booterClass: 'interactive' }
    if (session.lastBootExpired) session.lastBootExpired.booterClass = 'interactive'
    if (!boot) return
    this.forget(session)
    if (session.lastBootPending) session.lastBootPending.prev = { booterClass: 'interactive', at: boot.at }
    else session.lastBoot = { booterClass: 'interactive', at: boot.at }
  }

  suspend(session: Session): void {
    const key = deviceKey(session)
    const pending = session.lastBootPending
    const tracked = (key && this.records.has(key)) || session.lastBoot?.bootId || pending?.prev?.bootId
    // A warm ready must not put back a marker that the agent could not confirm.
    if (session.lastBoot?.bootId) session.lastBoot = undefined
    if (pending?.prev?.bootId) pending.prev = undefined
    if (tracked && !pending && session.deviceStatus === 'booted') session.deviceStatus = 'unknown'
  }

  retireChangedMarker(session: Session, bootId: string): void {
    const key = deviceKey(session)
    const previous = session.lastBoot?.bootId ?? session.lastBootPending?.prev?.bootId ?? (key ? this.records.get(key)?.bootId : undefined)
    if (previous && bootId !== previous) this.forget(session)
  }

  dropDeregistered(agent: AgentIdentity, devices: ReadonlyMap<string, DeviceReport>): void {
    const prefix = namespace(agent)
    if (!prefix) return
    for (const key of this.records.keys()) {
      if (key.startsWith(prefix) && !devices.has(key.slice(prefix.length))) this.records.delete(key)
    }
  }

  apply(session: Session, report: DeviceReport): void {
    const key = deviceKey(session)
    const record = key ? this.records.get(key) : undefined
    const pending = session.lastBootPending
    const tracked = record || session.lastBoot?.bootId || pending?.prev?.bootId
    if (report.status === 'unknown') {
      this.suspend(session)
      return
    }
    // The marker's disappearance can be the only report sent after an out-of-band shutdown.
    if (tracked && !pending && (report.status === 'shutdown' || (session.deviceStatus === 'unknown' && report.status === 'booted'))) {
      session.deviceStatus = report.status
    }
    const liveBootId = report.status === 'booted' ? report.bootId : undefined
    if (session.lastBoot?.bootId && session.lastBoot.bootId !== liveBootId) session.lastBoot = undefined
    if (pending?.prev?.bootId && pending.prev.bootId !== liveBootId) pending.prev = undefined
    if (key && record && record.bootId !== liveBootId) {
      this.records.delete(key)
      return
    }
    if (pending || session.lastBoot || !liveBootId) return
    if (session.owner !== null && !isAiClientKind(session.holderKind)) return
    session.lastBoot = record
  }
}
