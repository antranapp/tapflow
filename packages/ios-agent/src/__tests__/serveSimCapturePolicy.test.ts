import { describe, it, expect } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The serve-sim capture helper's decisions — bitrate, seed re-check, source cache, which surface, when to encode —
// are pure, and live between `// BEGIN serve-sim-policy` and `// END serve-sim-policy` so they can be cut out of the
// shipped source and compiled with a driver, as gpuCopy.test.ts does for the GPU copy. Needs swiftc: Mac only.
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const HELPER = path.join(SRC, 'serve-sim-capture-helper.swift')
const LEGACY = path.join(SRC, 'screencapture-helper.swift')
const canCompile = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'swiftc']).status === 0

const DRIVER = `
func p(_ k: String, _ v: Any) { print(k, v) }
p("bitrate-iphone", StreamBitrate.average(width: 1179, height: 2556, fps: 60))
p("bitrate-floor", StreamBitrate.average(width: 320, height: 480, fps: 30))
p("bitrate-ceiling", StreamBitrate.average(width: 2752, height: 2064, fps: 60))
p("bitrate-cap", StreamBitrate.average(width: 1179, height: 2556, fps: 60, cap: 5_000_000))
p("bitrate-cap-below-floor", StreamBitrate.average(width: 320, height: 480, fps: 30, cap: 2_000_000))
p("recheck", (0...7).map { SeedRecheckSchedule.delayMs(afterAttempt: $0).map(String.init) ?? "nil" }.joined(separator: ","))

var cache = FramebufferSourceCache<Int>(maxAge: 1.0)
var resolves = 0
func r() -> Int? { resolves += 1; return resolves }
_ = cache.source(for: .frame, now: 0, resolve: r)          // nothing cached: resolves
_ = cache.source(for: .frame, now: 0.5, resolve: r)        // cached, young: reused
_ = cache.source(for: .otherDescriptorFrame, now: 0.55, resolve: r) // other descriptor, > 100 ms: resolves
_ = cache.source(for: .frame, now: 0.6, resolve: r)        // reused
_ = cache.source(for: .surfacesChanged, now: 0.61, resolve: r) // always resolves
_ = cache.source(for: .frame, now: 1.7, resolve: r)        // older than maxAge: resolves
p("cache-resolves", resolves)
var failing = FramebufferSourceCache<Int>(maxAge: 1.0)
var failedCalls = 0
_ = failing.source(for: .frame, now: 0, resolve: { failedCalls += 1; return nil })
_ = failing.source(for: .frame, now: 0.05, resolve: { failedCalls += 1; return nil }) // a failure is not retried per frame
_ = failing.source(for: .idleTick, now: 0.06, resolve: { failedCalls += 1; return nil })
p("cache-failed-resolves", failedCalls)

let duoCover = SurfaceSize(width: 1398, height: 2034), duoInner = SurfaceSize(width: 2007, height: 2853)
let scene = SurfaceSize(width: 7680, height: 4320), dead = SurfaceSize(width: 0, height: 0)
let phone = SurfaceSize(width: 1179, height: 2556)
p("select-presentation-ignored", selectSurface([scene, phone, dead], native: [phone], panel: nil).map(String.init) ?? "nil")
p("select-duo-default-largest-native", selectSurface([duoCover, scene, duoInner], native: [duoCover, duoInner], panel: nil).map(String.init) ?? "nil")
p("select-panel-wins", selectSurface([duoCover, scene, duoInner], native: [duoCover, duoInner], panel: duoCover).map(String.init) ?? "nil")
p("select-panel-not-live", selectSurface([dead, duoInner], native: [duoCover, duoInner], panel: duoCover).map(String.init) ?? "nil")
p("select-rotated-native", selectSurface([scene, SurfaceSize(width: 2556, height: 1179)], native: [phone], panel: nil).map(String.init) ?? "nil")
p("select-no-native-largest", selectSurface([phone, scene], native: [], panel: nil).map(String.init) ?? "nil")
p("select-none-live", selectSurface([dead], native: [phone], panel: nil).map(String.init) ?? "nil")

let plist: [String: Any] = ["capabilities": ["displays": [
  ["displayType": "integrated", "hasDigitizer": true, "chromeIdentifier": "phone15", "width": 1398, "height": 2034],
  ["displayType": "integrated", "hasDigitizer": true, "chromeIdentifier": "phone14", "width": 2007, "height": 2853],
  ["displayType": "scene", "hasDigitizer": true, "chromeIdentifier": "", "width": 7680, "height": 4320],
  ["displayType": "integrated", "hasDigitizer": true, "width": 100, "height": 100],
  ["displayType": "tvOut", "hasDigitizer": false, "chromeIdentifier": "tv", "width": 1920, "height": 1080],
]]]
let data = try! PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
p("native-sizes", nativeSizes(fromCapabilitiesPlist: data).map { "\\($0.width)x\\($0.height)" }.joined(separator: ","))
p("native-sizes-garbage", nativeSizes(fromCapabilitiesPlist: Data("nope".utf8)).count)

var gate = EmitGate(maxFps: 60)
func d(_ x: EmitGate.Decision) -> String {
  switch x { case .emit: return "emit"; case .waitForEncoder: return "wait"; case .deferBy(let ns): return "defer\\(ns / 1_000_000)" }
}
p("gate-first", d(gate.decide(now: 5)))
gate.lastEmitNs = 1_000_000_000
p("gate-too-soon", d(gate.decide(now: 1_010_000_000)))
p("gate-on-time", d(gate.decide(now: 1_017_000_000)))
gate.inFlight = 1
p("gate-busy", d(gate.decide(now: 2_000_000_000)))
`

describe.skipIf(!canCompile)('serve-sim capture policy (serve-sim-capture-helper.swift)', () => {
  const lines = (() => {
    let cached: Map<string, string> | undefined
    return () => {
      if (cached) return cached
      const dir = mkdtempSync(path.join(os.tmpdir(), 'tapflow-servesim-'))
      try {
        const section = readFileSync(HELPER, 'utf8').match(/\/\/ BEGIN serve-sim-policy[\s\S]*?\/\/ END serve-sim-policy/)
        if (!section) throw new Error('serve-sim-policy markers not found in serve-sim-capture-helper.swift')
        writeFileSync(path.join(dir, 'main.swift'), `import Foundation\n${section[0]}\n${DRIVER}`)
        execFileSync('xcrun', ['swiftc', '-o', path.join(dir, 'drive'), path.join(dir, 'main.swift')], { stdio: 'pipe' })
        const out = execFileSync(path.join(dir, 'drive'), { encoding: 'utf8' }).trim().split('\n')
        cached = new Map(out.map((l) => { const [k, ...v] = l.split(' '); return [k, v.join(' ')] }))
        return cached
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })()

  it('scales the bitrate with the pixel rate between 6 and 30 Mbps, and a cap clamps it, below the floor too', () => {
    expect(lines().get('bitrate-iphone')).toBe('18081144')
    expect(lines().get('bitrate-floor')).toBe('6000000')
    expect(lines().get('bitrate-ceiling')).toBe('30000000')
    expect(lines().get('bitrate-cap')).toBe('5000000')
    expect(lines().get('bitrate-cap-below-floor')).toBe('2000000')
  }, 120_000)

  it('re-checks an unchanged seed at 1, 1, 2, 4, 8 and 16 ms, then gives up', () => {
    expect(lines().get('recheck')).toBe('1,1,2,4,8,16,nil,nil')
  }, 120_000)

  it('reuses the cached source for frames, and re-resolves on surface changes, other descriptors and age', () => {
    expect(lines().get('cache-resolves')).toBe('4')
    // A failed resolve is not repeated on the next frame callback, only on a trigger that always resolves.
    expect(lines().get('cache-failed-resolves')).toBe('2')
  }, 120_000)

  it('captures a native display, never a presentation surface, and a live selected panel first', () => {
    expect(lines().get('select-presentation-ignored')).toBe('1')
    expect(lines().get('select-duo-default-largest-native')).toBe('2')
    expect(lines().get('select-panel-wins')).toBe('0')
    expect(lines().get('select-panel-not-live')).toBe('1')
    expect(lines().get('select-rotated-native')).toBe('1')
    expect(lines().get('select-no-native-largest')).toBe('1')
    expect(lines().get('select-none-live')).toBe('nil')
  }, 120_000)

  it('reads native sizes from integrated, digitized displays with a chrome identifier only', () => {
    expect(lines().get('native-sizes')).toBe('1398x2034,2007x2853')
    expect(lines().get('native-sizes-garbage')).toBe('0')
  }, 120_000)

  it('emits at most maxFps a second, and holds back while the encoder has a frame in flight', () => {
    expect(lines().get('gate-first')).toBe('emit')
    expect(lines().get('gate-too-soon')).toBe('defer6')
    expect(lines().get('gate-on-time')).toBe('emit')
    expect(lines().get('gate-busy')).toBe('wait')
  }, 120_000)
})

describe('serve-sim capture helper source', () => {
  // The tear-free GPU copy is tested once, through screencapture-helper.swift (gpuCopy.test.ts). Both helpers ship
  // it, so the copy in this one must be the same code or that test vouches for nothing here.
  it('carries the same GPUSurfaceCopier as screencapture-helper.swift', () => {
    const block = (file: string) => {
      const m = readFileSync(file, 'utf8').match(/\/\/ BEGIN gpu-copy[^\n]*\n([\s\S]*?)\/\/ END gpu-copy/)
      if (!m) throw new Error(`gpu-copy markers not found in ${path.basename(file)}`)
      return m[1]
    }
    expect(block(HELPER)).toBe(block(LEGACY))
  })
})
