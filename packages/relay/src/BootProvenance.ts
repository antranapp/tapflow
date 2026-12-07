import type { DeviceReport } from '@tapflowio/protocol'
import type { AgentIdentity, Session } from './SessionManager.js'

const MAX_BOOT_RECORDS = 1024
type AutomatedBoot = { booterClass: 'automated'; at: number; bootId: string }

// Agent names may collide. An agent without a machine ID can still lease via the live session.
function namespace(agent: AgentIdentity): string | undefined {
  return agent.agentId ? JSON.stringify([agent.agentId, agent.agentPlatform]) + ':' : undefined
}

/** Outlives an evicted session, but only the current relay process. */
export class BootProvenance {
  private readonly records = new Map<string, AutomatedBoot>()

  remember(session: Session, bootId: string): void {
    const prefix = namespace(session)
    if (!prefix || !session.lastBoot || session.lastBootPending) return
    const key = prefix + session.deviceId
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
    const prefix = namespace(session)
    if (prefix) this.records.delete(prefix + session.deviceId)
    if (session.lastBoot?.bootId) session.lastBoot = undefined
    if (session.lastBootPending?.prev?.bootId) session.lastBootPending.prev = undefined
  }

  manualHold(session: Session): void {
    const boot = session.lastBoot?.bootId ? session.lastBoot : session.lastBootPending?.prev?.bootId ? session.lastBootPending.prev : undefined
    if (!boot) return
    this.forget(session)
    if (session.lastBootPending) session.lastBootPending.prev = { booterClass: 'interactive', at: boot.at }
    else session.lastBoot = { booterClass: 'interactive', at: boot.at }
  }

  reconcile(agent: AgentIdentity, devices: ReadonlyMap<string, DeviceReport>): void {
    const prefix = namespace(agent)
    if (!prefix) return
    for (const [key, record] of this.records) {
      if (!key.startsWith(prefix)) continue
      const report = devices.get(key.slice(prefix.length))
      if (report?.status !== 'booted' || report.bootId !== record.bootId) this.records.delete(key)
    }
  }

  apply(session: Session, report: DeviceReport): void {
    const liveBootId = report.status === 'booted' ? report.bootId : undefined
    if (session.lastBoot?.bootId && session.lastBoot.bootId !== liveBootId) session.lastBoot = undefined
    const pending = session.lastBootPending
    if (pending?.prev?.bootId && pending.prev.bootId !== liveBootId) pending.prev = undefined
    if (session.owner !== null || pending || session.lastBoot || !liveBootId) return
    const prefix = namespace(session)
    if (prefix) session.lastBoot = this.records.get(prefix + session.deviceId)
  }
}
