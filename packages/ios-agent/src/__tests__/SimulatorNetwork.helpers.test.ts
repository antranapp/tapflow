import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SimulatorNetwork, NETWORK_HELPER_OFF_MESSAGE, MIN_DELTA_FILTER_HOST_VERSION } from '../SimulatorNetwork'

const UDID = 'BBBBBBBB-1111-2222-3333-444444444444'

/** The `ios-network-hook` helper policy, as `SimulatorNetwork` enforces it. Paired with the default (on) case each time,
 *  so a test that asserts the library is never set cannot pass on a double that never sets anything. */
describe('SimulatorNetwork with the network library turned off', () => {
  let dir: string
  let calls: string[]
  let launchdEnv: Map<string, string>
  let simctl: {
    setStatusBarOffline: (udid: string, offline: boolean) => Promise<void>
    setSimulatorEnv: (udid: string, name: string, value: string) => Promise<void>
    unsetSimulatorEnv: (udid: string, name: string) => Promise<void>
    getSimulatorEnv: (udid: string, name: string) => Promise<string | null>
  }
  const made: SimulatorNetwork[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tapflow-net-helper-'))
    writeFileSync(join(dir, 'libtapflow-nethook.dylib'), '')
    calls = []
    // A simulator an earlier, enabled agent armed: its launchd still holds the library.
    launchdEnv = new Map([['DYLD_INSERT_LIBRARIES', '/old/libtapflow-nethook.dylib'], ['TAPFLOW_TARGET_BUNDLE', 'com.app']])
    simctl = {
      setStatusBarOffline: vi.fn(async () => {}),
      setSimulatorEnv: vi.fn(async (_u: string, name: string, value: string) => { calls.push(`set ${name}`); launchdEnv.set(name, value) }),
      unsetSimulatorEnv: vi.fn(async (_u: string, name: string) => { calls.push(`unset ${name}`); launchdEnv.delete(name) }),
      getSimulatorEnv: vi.fn(async (_u: string, name: string) => launchdEnv.get(name) ?? null),
    }
  })
  afterEach(() => {
    for (const n of made.splice(0)) n.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  const make = (injection?: boolean, filterHostBinary = join(dir, 'no-filter-host')) => {
    const n = new SimulatorNetwork(simctl, {
      filterHostBinary,
      conditionDir: dir,
      verdictDir: dir,
      nethookDylib: join(dir, 'libtapflow-nethook.dylib'),
      filterStateFiles: [join(dir, 'state.json')],
      ...(injection === undefined ? {} : { injection }),
    })
    made.push(n)
    return n
  }

  it('default (on): a boot sets the library — the control for every absence below', async () => {
    await make().arm(UDID)
    expect(simctl.setSimulatorEnv).toHaveBeenCalledWith(UDID, 'DYLD_INSERT_LIBRARIES', join(dir, 'libtapflow-nethook.dylib'))
    expect(simctl.unsetSimulatorEnv).not.toHaveBeenCalled()
  })

  it('off: a boot never sets the library, removes all three variables and reads the removal back', async () => {
    writeFileSync(join(dir, `tapflow-offline-${UDID}`), '')
    writeFileSync(join(dir, `tapflow-nethook-${UDID}.json`), '{"installed":true}')
    await make(false).arm(UDID)
    expect(simctl.setSimulatorEnv).not.toHaveBeenCalled()
    expect(calls).toEqual(['unset DYLD_INSERT_LIBRARIES', 'unset TAPFLOW_TARGET_BUNDLE', 'unset TAPFLOW_OBSERVE_BUNDLE'])
    expect(simctl.getSimulatorEnv).toHaveBeenCalledWith(UDID, 'DYLD_INSERT_LIBRARIES')
    expect(launchdEnv.has('DYLD_INSERT_LIBRARIES')).toBe(false)
    // The condition and verdict a previous agent left are gone too.
    expect(existsSync(join(dir, `tapflow-offline-${UDID}`))).toBe(false)
    expect(existsSync(join(dir, `tapflow-nethook-${UDID}.json`))).toBe(false)
  })

  it('off: the library variable is still removed when every other step fails', async () => {
    simctl.unsetSimulatorEnv = vi.fn(async (_u: string, name: string) => {
      if (name !== 'DYLD_INSERT_LIBRARIES') throw new Error(`cannot unset ${name}`)
      launchdEnv.delete(name)
    })
    const removal = await make(false).reconcileDisabled(UDID, async () => { throw new Error('observer dir busy') })
    expect(simctl.unsetSimulatorEnv).toHaveBeenCalledWith(UDID, 'DYLD_INSERT_LIBRARIES')
    expect(removal.verified).toBe(true)
    expect(removal.failures).toEqual([
      'app observer: observer dir busy',
      'unset TAPFLOW_TARGET_BUNDLE: cannot unset TAPFLOW_TARGET_BUNDLE',
      'unset TAPFLOW_OBSERVE_BUNDLE: cannot unset TAPFLOW_OBSERVE_BUNDLE',
    ])
  })

  it('off: a removal that cannot be read back is not verified, and arm refuses', async () => {
    simctl.getSimulatorEnv = vi.fn(async () => { throw new Error('simctl spawn failed') })
    const net = make(false)
    const removal = await net.reconcileDisabled(UDID)
    expect(removal).toEqual({ verified: false, failures: ['verify: simctl spawn failed'], rule: { kind: 'none' } })
    await expect(net.arm(UDID)).rejects.toThrow(/could not confirm the network library was removed/)
  })

  it('off: a variable that stays set is not verified', async () => {
    simctl.unsetSimulatorEnv = vi.fn(async () => {})
    const removal = await make(false).reconcileDisabled(UDID)
    expect(removal.verified).toBe(false)
    expect(removal.failures).toEqual(['verify: DYLD_INSERT_LIBRARIES is still set'])
  })

  it('off: the control refuses and names no target', async () => {
    const net = make(false)
    await expect(net.setOffline(UDID, true)).rejects.toThrow(NETWORK_HELPER_OFF_MESSAGE)
    await net.target(UDID, 'com.app')
    expect(simctl.setSimulatorEnv).not.toHaveBeenCalled()
  })

  // Review findings 2, and the follow-up's 1 and 2. Every rule write an installed filter host makes switches the filter
  // on, and a host older than `--confirm` reads even that as a rule write. So with the library off the host is never
  // run to look: the provider's state file is the only read, and a write goes only to a host known to take a delta.
  describe('a rule an earlier agent left in the host filter', () => {
    const SUPPORTED = String(MIN_DELTA_FILTER_HOST_VERSION)
    const publish = (rule: string[], at = Math.floor(Date.now() / 1000)) =>
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ at, pulseSeconds: 1, rule, pid: 1 }))
    /** Logs every run. `--remove` republishes the state file without the device unless `sticky`. */
    const fakeHost = (sticky = false) => {
      const bin = join(dir, 'fake-filter-host')
      writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${dir}/host.log"\n`
        + (sticky ? 'exit 0\n' : `printf '{"at":%s,"pulseSeconds":1,"rule":["OTHER"],"pid":1}' "$(date +%s)" > "${dir}/state.json"\nexit 0\n`))
      chmodSync(bin, 0o755)
      return bin
    }
    const hostCalls = () => existsSync(join(dir, 'host.log')) ? readFileSync(join(dir, 'host.log'), 'utf8').trim().split('\n') : []
    const makeHost = (version: string | null, bin = fakeHost()) => {
      const n = new SimulatorNetwork(simctl, {
        filterHostBinary: bin,
        conditionDir: dir,
        verdictDir: dir,
        nethookDylib: join(dir, 'libtapflow-nethook.dylib'),
        filterStateFiles: [join(dir, 'state.json')],
        filterConfirmDeadlineMs: 300,
        filterHostVersion: async () => version,
        injection: false,
      })
      made.push(n)
      return n
    }

    it('a running filter naming the device, on a host that takes deltas: removed and confirmed, with no --confirm', async () => {
      publish([UDID, 'OTHER'])
      const removal = await makeHost(SUPPORTED).reconcileDisabled(UDID)
      expect(hostCalls()).toEqual([`--remove ${UDID}`])
      expect(removal).toEqual({ verified: true, failures: [], rule: { kind: 'removed' } })
    })

    it('a host too old for a delta, or of unknown version, is never run, and the rule is reported apart from the library', async () => {
      for (const version of [String(MIN_DELTA_FILTER_HOST_VERSION - 1), null, 'garbage']) {
        publish([UDID])
        const removal = await makeHost(version).reconcileDisabled(UDID)
        expect(hostCalls()).toEqual([])
        expect(removal.verified).toBe(true)
        expect(removal.failures).toEqual([])
        expect(removal.rule.kind).toBe('failed')
        expect(removal.rule).toMatchObject({ message: expect.stringContaining('too old') })
      }
    })

    it('a stopped filter (stale state file) is never run, and its inert rule is left as it is', async () => {
      publish([UDID], Math.floor(Date.now() / 1000) - 60)
      const removal = await makeHost(SUPPORTED).reconcileDisabled(UDID)
      expect(hostCalls()).toEqual([])
      expect(removal.rule).toEqual({ kind: 'none' })
    })

    it('no state file at all: nothing is run', async () => {
      const removal = await makeHost(SUPPORTED).reconcileDisabled(UDID)
      expect(hostCalls()).toEqual([])
      expect(removal.rule).toEqual({ kind: 'none' })
    })

    it('a running rule that does not name the device is not written', async () => {
      publish(['OTHER'])
      const removal = await makeHost(SUPPORTED).reconcileDisabled(UDID)
      expect(hostCalls()).toEqual([])
      expect(removal.rule).toEqual({ kind: 'none' })
    })

    it('a write whose removal is never published fails after the bounded wait, and the library still verifies', async () => {
      publish([UDID])
      const removal = await makeHost(SUPPORTED, fakeHost(true)).reconcileDisabled(UDID)
      expect(hostCalls()).toEqual([`--remove ${UDID}`])
      expect(removal.verified).toBe(true)
      expect(removal.failures).toEqual([])
      expect(removal.rule).toMatchObject({ kind: 'failed', message: expect.stringContaining('not confirmed removed') })
    })

    it('a write the host refuses is reported as a rule failure', async () => {
      publish([UDID])
      const bin = join(dir, 'failing-host')
      writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${dir}/host.log"\nexit 3\n`)
      chmodSync(bin, 0o755)
      const removal = await makeHost(SUPPORTED, bin).reconcileDisabled(UDID)
      expect(hostCalls()).toEqual([`--remove ${UDID}`])
      expect(removal.rule).toMatchObject({ kind: 'failed', message: expect.stringContaining('removing its rule failed') })
    })

    it('forget with the library off follows the same rules: old host never run, supported host writes once', async () => {
      publish([UDID])
      await makeHost(null).forget(UDID)
      expect(hostCalls()).toEqual([])
      publish([UDID])
      await makeHost(SUPPORTED).forget(UDID)
      expect(hostCalls()).toEqual([`--remove ${UDID}`])
    })
  })
})
