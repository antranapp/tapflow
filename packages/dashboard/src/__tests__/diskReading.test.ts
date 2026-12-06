import { describe, it, expect } from 'vitest'
import { diskReading } from '@/lib/resource-health'

const base = { cpuPercent: 10, memUsedMB: 1, memTotalMB: 2, slotsAvailable: 1, slotsTotal: 1, reportedAt: 0 }

describe('diskReading', () => {
  it('fills the bar by what is used and labels it by what is free', () => {
    const r = diskReading({ ...base, diskFreeMB: 52 * 1024, diskTotalMB: 926 * 1024 })
    expect(r?.usedPercent).toBeCloseTo((874 / 926) * 100)
    expect(r?.freeLabel).toBe('52 GB free')
  })

  it('keeps a decimal under 10 GB, where a gigabyte matters, and switches to TB at 1024 GB', () => {
    expect(diskReading({ ...base, diskFreeMB: 3.5 * 1024, diskTotalMB: 256 * 1024 })?.freeLabel).toBe('3.5 GB free')
    expect(diskReading({ ...base, diskFreeMB: 1.5 * 1024 * 1024, diskTotalMB: 4 * 1024 * 1024 })?.freeLabel).toBe('1.5 TB free')
  })

  it('gives nothing for no report, a report without disk, or a zero total', () => {
    expect(diskReading(undefined)).toBeUndefined()
    expect(diskReading(base)).toBeUndefined()
    expect(diskReading({ ...base, diskFreeMB: 0, diskTotalMB: 0 })).toBeUndefined()
  })
})
