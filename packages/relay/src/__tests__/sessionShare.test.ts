import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MAX_PARTICIPANTS_PER_SESSION, SessionManager } from '../SessionManager'
import type { WebSocket } from 'ws'
import type { DeviceSummary, ShareEndReason } from '@tapflowio/protocol'

/**
 * **A person's session shared by link** — the rules `SessionManager` keeps: who is in, who drives, and when the
 * device's idle countdown starts. The wiring (auth, refusals, what reaches the agent) is `sessionShare.relay.test.ts`.
 */
const OPEN = 1
const IDLE = 60_000
const sock = () => ({ readyState: OPEN } as WebSocket)
const IDLE_MAC = () => ({ booting: false, overloaded: false, memoryRefuses: [] })

const who = (user: string, tab: string, name = `user${user}`) =>
  ({ ownerKey: `${user}:${tab}`, user, minted: false, label: `${name}@example.test`, name })
const asClient = (w: ReturnType<typeof who>) => ({ key: w.ownerKey, user: w.user, minted: false })
const person = (w: ReturnType<typeof who>) => ({ kind: 'dashboard' as const, label: w.label, name: w.name })

const alice = who('1', 'tab-a', 'alice')
const bob = who('2', 'tab-b', 'bob')
const carol = who('3', 'tab-c', 'carol')

function setup() {
  const evicted: { sockets: WebSocket[]; reason: ShareEndReason }[] = []
  let n = 0
  const sm = new SessionManager({
    idleTimeoutMs: IDLE,
    onParticipantsEvicted: (_id, sockets, reason) => { evicted.push({ sockets, reason }) },
    mintToken: () => `tok-${++n}`,
  })
  const [id] = sm.create(sock(), [{ id: 'd1', name: 'iPhone 17 Pro', platform: 'ios', status: 'booted' }])
  const sid = id!
  const aliceWs = sock()
  sm.join(sid, aliceWs, asClient(alice), () => true, person(alice))
  const share = sm.openShare(sid, aliceWs, alice)!
  const session = () => sm.get(sid)!
  const device = (w: ReturnType<typeof who>): DeviceSummary =>
    sm.list(w.ownerKey, () => true, IDLE_MAC, w.user)[0]!.devices[0]!
  return { sm, sid, aliceWs, share, session, device, evicted }
}

describe('sharing a session', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('opens once: asking again returns the same token, and only the holder may open it', () => {
    const { sm, sid, aliceWs, share } = setup()
    expect(share.token).toBe('tok-1')
    expect(sm.openShare(sid, aliceWs, alice)!.token).toBe('tok-1')
    expect(sm.openShare(sid, sock(), bob)).toBeNull()
  })

  it('admits by token, and refuses a wrong one', () => {
    const { sm, sid } = setup()
    expect(sm.joinShare(sid, sock(), bob, 'nope')).toEqual({ ok: false, failure: 'bad-token' })
    expect(sm.joinShare(sid, sock(), bob, undefined)).toEqual({ ok: false, failure: 'bad-token' })
    expect(sm.joinShare(sid, sock(), bob, 'tok-1').ok).toBe(true)
  })

  it('lets someone already in come back without the token, but not after a rotate for a newcomer', () => {
    const { sm, sid } = setup()
    const firstTab = sock()
    expect(sm.joinShare(sid, firstTab, bob, 'tok-1').ok).toBe(true)
    expect(sm.leaveShare(sid, firstTab, () => {})).toBe(true)
    expect(sm.rotateShare(sid)).toBe('tok-2')
    expect(sm.joinShare(sid, sock(), bob, undefined).ok).toBe(true)
    expect(sm.joinShare(sid, sock(), bob, 'tok-1')).toEqual({ ok: false, failure: 'bad-token' })
    expect(sm.joinShare(sid, sock(), carol, 'tok-1')).toEqual({ ok: false, failure: 'bad-token' })
    expect(sm.joinShare(sid, sock(), carol, 'tok-2').ok).toBe(true)
  })

  it(`caps the session at ${MAX_PARTICIPANTS_PER_SESSION} people, the driver included`, () => {
    const { sm, sid } = setup()
    for (let i = 1; i < MAX_PARTICIPANTS_PER_SESSION; i++) {
      expect(sm.joinShare(sid, sock(), who(String(10 + i), 't'), 'tok-1').ok).toBe(true)
    }
    expect(sm.joinShare(sid, sock(), who('99', 't'), 'tok-1')).toEqual({ ok: false, failure: 'full' })
  })

  it('gives each participant a distinct colour and names the driver and the sharer', () => {
    const { sm, sid } = setup()
    const b = sm.joinShare(sid, sock(), bob, 'tok-1')
    const p = sm.presence(sid)!
    expect(p.participants.map((x) => x.name)).toEqual(['alice', 'bob'])
    expect(new Set(p.participants.map((x) => x.color)).size).toBe(2)
    expect(p.driver).toBe(p.participants[0]!.id)
    expect(p.sharer).toBe(p.participants[0]!.id)
    expect(b.ok && b.participant.id).toBe(p.participants[1]!.id)
  })
})

describe('taking control', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('moves the owner to the taker and keeps the previous driver in as a viewer', () => {
    const { sm, sid, aliceWs, session } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    expect(sm.handOver(sid, bobWs)).toEqual({ previous: aliceWs, gestureInFlight: false })
    expect(session().owner).toBe(bob.ownerKey)
    expect(session().browserSocket).toBe(bobWs)
    expect(sm.getByBrowserSocket(bobWs).map((s) => s.id)).toEqual([sid])
    expect(sm.getByBrowserSocket(aliceWs)).toEqual([])
    expect(sm.participantsOf(sid)).toContain(aliceWs)
  })

  it('touches no wait, no countdown and owes no keyboard reset (#1134), but remembers the new person', () => {
    const { sm, sid, session } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    session().keyboardResetOwed = undefined
    sm.handOver(sid, bobWs)
    expect(session().keyboardResetOwed).toBeUndefined()
    expect(session().idleTimer).toBeNull()
    expect(session().waitingOwner).toBeUndefined()
    expect(session().lastPersonUser).toBe('2')
  })

  it('reports a gesture the previous driver had in flight, and clears it', () => {
    const { sm, sid, session } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    session().gesture = { start: { x: 0.1, y: 0.1 }, last: { x: 0.2, y: 0.2 }, at: 0 }
    expect(sm.handOver(sid, bobWs)?.gestureInFlight).toBe(true)
    expect(session().gesture).toBeNull()
  })

  it('refuses a socket that is not in the session', () => {
    const { sm, sid } = setup()
    expect(sm.handOver(sid, sock())).toBeNull()
  })
})

describe('who keeps the device, and when it is let go', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('empties the seat when the driver leaves with viewers present, and starts no countdown', () => {
    const { sm, sid, aliceWs, session } = setup()
    sm.joinShare(sid, sock(), bob, 'tok-1')
    const onTimeout = vi.fn()
    expect(sm.leaveShare(sid, aliceWs, onTimeout)).toBe(true)
    expect(session().owner).toBeNull()
    expect(session().idleTimer).toBeNull()
    expect(sm.isHeld(session())).toBe(true)
    expect(sm.presence(sid)!.driver).toBeNull()
    vi.advanceTimersByTime(IDLE * 2)
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it('starts the countdown when the last person leaves, waiting for them, and ends the share', () => {
    const { sm, sid, aliceWs, session, device } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    sm.leaveShare(sid, aliceWs, () => {})
    const onTimeout = vi.fn()
    sm.leaveShare(sid, bobWs, onTimeout)
    expect(session().share).toBeUndefined()
    expect(sm.isHeld(session())).toBe(false)
    expect(session().waitingOwner?.user).toBe('2')
    expect(device(bob).resumable).toBe(true)
    vi.advanceTimersByTime(IDLE)
    expect(onTimeout).toHaveBeenCalledOnce()
  })

  it('keeps the device while the seat is empty: listed busy for an outsider, never vacant', () => {
    const { sm, sid, aliceWs, session, device } = setup()
    sm.joinShare(sid, sock(), bob, 'tok-1')
    sm.leaveShare(sid, aliceWs, () => {})
    expect(device(carol).busy).toBe(true)
    expect(device(carol).shared).toEqual({ participants: 1 })
    expect(device(alice).shared).toEqual({ participants: 1, rejoinable: true })
    session().deviceGone = true
    expect(sm.goneAndVacant(session())).toBe(false)
  })

  it('refuses any other session:start while people are in it — a person or an AI client', () => {
    const { sm, sid, aliceWs } = setup()
    sm.joinShare(sid, sock(), bob, 'tok-1')
    sm.leaveShare(sid, aliceWs, () => {})
    expect(sm.join(sid, sock(), asClient(carol), () => true, person(carol))).toEqual({ ok: false, failure: 'held-by-another' })
    expect(sm.join(sid, sock(), { key: 'anon:mcp', user: 'anon', minted: false }, () => true, { kind: 'mcp', label: 'local' }))
      .toEqual({ ok: false, failure: 'held-by-another' })
  })

  it('evicts everyone when the session ends', () => {
    const { sm, sid, evicted } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    sm.remove(sid)
    expect(evicted).toHaveLength(1)
    expect(evicted[0]!.reason).toBe('session-ended')
    expect(evicted[0]!.sockets).toContain(bobWs)
    expect(sm.sharedSessionsOf(bobWs)).toEqual([])
  })
})

describe('stopping the share', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('hands the seat back to the sharer and evicts the rest with share-closed', () => {
    const { sm, sid, aliceWs, session, evicted } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    sm.handOver(sid, bobWs)
    sm.closeShare(sid, aliceWs, () => {})
    expect(session().owner).toBe(alice.ownerKey)
    expect(session().share).toBeUndefined()
    expect(evicted).toEqual([{ sockets: [bobWs], reason: 'share-closed' }])
    expect(sm.participantsOf(sid)).toEqual([])
    expect(session().idleTimer).toBeNull()
  })

  it('lets go of the device when the sharer is not in it', () => {
    const { sm, sid, aliceWs, session } = setup()
    const bobWs = sock()
    sm.joinShare(sid, bobWs, bob, 'tok-1')
    sm.leaveShare(sid, aliceWs, () => {})
    const onTimeout = vi.fn()
    sm.closeShare(sid, null, onTimeout)
    expect(session().owner).toBeNull()
    expect(sm.isHeld(session())).toBe(false)
    expect(session().waitingOwner?.user).toBe(bob.user)
    vi.advanceTimersByTime(IDLE)
    expect(onTimeout).toHaveBeenCalledOnce()
  })
})
