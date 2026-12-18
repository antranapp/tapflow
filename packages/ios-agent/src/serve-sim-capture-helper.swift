// serve-sim-capture-helper.swift
// Captures the iOS Simulator screen the way serve-sim does: event-driven SimulatorKit frame callbacks on the
// com.apple.framebuffer.display IOSurface, a seed re-check schedule for callbacks that arrive before the seed
// moves, a cached framebuffer source, a 5 fps idle floor, native-display surface selection, and a VideoToolbox
// low-latency H.264 encoder whose bitrate scales with the pixel rate.
//
// The stdout/stdin contract is the one screencapture-helper.swift has (see AGENTS.md, "screencapture-helper"),
// so ScreenCaptureStreamer, the relay and every viewer are unchanged:
//   Usage:  serve-sim-capture-helper <maxFps> <udid> [jpeg|h264] [--panel <w>x<h>]
//   stdout: jpeg  [4-byte BE len][JPEG]          h264  [4-byte BE len][flags:u8][Annex B]   (flags bit0 = IDR)
//   stdin:  0x01 forces an IDR; a line `panel <w>x<h>` switches a multi-panel device's panel.
//
// What is tapflow's and not serve-sim's, on purpose:
//   - the frame is copied with the seed-bracketed GPU blit (`copySurfaceStable`): serve-sim's plain memcpy can bake a
//     tear into a frame (measured ~40% of frames raced a write while scrolling, AGENTS.md "Tear-free framebuffer").
//   - H.264 Constrained Baseline, not High: the relay fans one stream out to every watcher, and a plain-HTTP watcher
//     decodes with tinyh264, which reads Baseline only.
//   - with no panel selected the largest *native* display is captured (tapflow's rule), not the smallest (serve-sim's
//     Device Hub rest pose). Non-native surfaces, such as Xcode 27's 7680x4320 presentation surface, are ignored.
//   - the helper exits once the simulator is no longer booted (#1410), and after 8 s without a frame.
//
// Adapted from serve-sim (https://github.com/EvanBacon/serve-sim, Apache-2.0): FrameCapture, H264Encoder,
// StreamBitrate, SeedRecheckSchedule, FramebufferSourceCache, FramebufferSurfaceSelector, DeviceDisplaySizes,
// SurfaceFrameStamp, Photocopier. And from baguette (https://github.com/tddworks/baguette, Apache-2.0), through
// screencapture-helper.swift: framework loading and device resolution.

import Foundation
import IOSurface
import CoreVideo
import CoreGraphics
import ImageIO
import ObjectiveC
import VideoToolbox
import CoreMedia
import Accelerate
import Metal

// MARK: - Start-up diagnostics

let helperStartNs = DispatchTime.now().uptimeNanoseconds
var firstFrameSent = false  // read by the 8 s startup watchdog
// The last step the first frame reached, printed when it is late. Two early runs sent nothing for 4-5 s and never again
// in 36 tries; this names the step if it comes back. Both are read without a queue hop on purpose (a racy read, like the
// watchdog's): the stall may be on captureQueue itself, and a check queued behind it would run only once it was over.
// Scheduled here, at spawn, so the device lookup and descriptor retries before the callbacks are counted too.
var startupStage = "finding SimulatorKit"
DispatchQueue.global().asyncAfter(deadline: .now() + 3) {
    guard !firstFrameSent else { return }
    fputs("warning: no frame after 3s — stuck at: \(startupStage)\n", stderr)
}

// MARK: - Args

func parsePanel(_ s: String) -> (Int, Int)? {
    let parts = s.split(separator: "x").compactMap { Int($0) }
    return parts.count == 2 && parts[0] > 0 && parts[1] > 0 ? (parts[0], parts[1]) : nil
}
var positional: [String] = []
var initialPanel: (Int, Int)? = nil
do {
    var rest = Array(CommandLine.arguments.dropFirst())
    while !rest.isEmpty {
        let a = rest.removeFirst()
        if a == "--panel" {
            guard let v = rest.first, let panel = parsePanel(v) else {
                fputs("error: --panel needs <width>x<height>\n", stderr)
                exit(1)
            }
            rest.removeFirst()
            initialPanel = panel
        } else {
            positional.append(a)
        }
    }
}
guard positional.count == 2 || positional.count == 3,
      let maxFps = Double(positional[0]), maxFps > 0
else {
    fputs("usage: serve-sim-capture-helper <maxFps> <udid> [jpeg|h264] [--panel <w>x<h>]\n", stderr)
    exit(1)
}
let targetUDID = positional[1]
let codec = positional.count == 3 ? positional[2] : "jpeg"
guard codec == "jpeg" || codec == "h264" else {
    fputs("error: unknown codec '\(codec)' — expected jpeg or h264\n", stderr)
    exit(1)
}
let useH264 = codec == "h264"
let env = ProcessInfo.processInfo.environment

let jpegQuality: Double = {
    guard let raw = env["TAPFLOW_JPEG_QUALITY"], let q = Double(raw), q > 0, q <= 1 else { return 0.8 }
    return q
}()

// An explicit TAPFLOW_IOS_H264_BITRATE caps the pixel-rate bitrate (serve-sim's `--max-bitrate`), below its floor too.
let bitrateCap: Int? = {
    guard let raw = env["TAPFLOW_IOS_H264_BITRATE"], let b = Int(raw), b > 0 else { return nil }
    return b
}()

let maxSize: Int = {
    for key in ["TAPFLOW_IOS_MAX_SIZE", "TAPFLOW_MAX_SIZE"] {
        if let raw = env[key], let m = Int(raw), m > 0 { return m }
    }
    return 0
}()
let logMetrics = env["TAPFLOW_STREAM_METRICS"] == "1"

// Same rule as screencapture-helper: every downscale tier is 16-aligned so tinyh264, which ignores frame cropping,
// shows no green edge; native keeps the source size.
func targetDims(_ w: Int, _ h: Int) -> (Int, Int) {
    guard maxSize > 0 else { return (w, h) }
    let longest = max(w, h)
    let scale = longest > maxSize ? Double(maxSize) / Double(longest) : 1.0
    let tw = max(16, Int((Double(w) * scale).rounded()) & ~15)
    let th = max(16, Int((Double(h) * scale).rounded()) & ~15)
    return (tw, th)
}

// BEGIN serve-sim-policy — compiled on its own by src/__tests__/serveSimCapturePolicy.test.ts, so keep it self-contained.

/// serve-sim's StreamBitrate: 0.1 bits per pixel per frame, clamped to 6–30 Mbps. A fixed 6 Mbps starved a full-size
/// iPhone at 60 fps (VideoToolbox's low-latency rate control fell to ~15 fps and frames queued 700+ ms); the cap bounds
/// iPad-sized screens. `cap` clamps the result, below the floor too, for slow links.
enum StreamBitrate {
    static let minimum = 6_000_000
    static let maximum = 30_000_000
    static let bitsPerPixel = 0.1

    static func average(width: Int, height: Int, fps: Int, cap: Int? = nil) -> Int {
        let scaled: Int
        if width > 0, height > 0, fps > 0 {
            scaled = min(max(Int(Double(width * height * fps) * bitsPerPixel), minimum), maximum)
        } else {
            scaled = minimum
        }
        guard let cap, cap > 0 else { return scaled }
        return min(scaled, cap)
    }
}

/// A frame callback can fire before the surface seed reflects the new frame (~13% of callbacks in serve-sim's
/// measurement; the seed moved 1–16 ms later). Without a re-check such a frame waits for the idle tick, up to 200 ms.
enum SeedRecheckSchedule {
    static let delaysMs = [1, 1, 2, 4, 8, 16]
    static func delayMs(afterAttempt attempt: Int) -> Int? {
        delaysMs.indices.contains(attempt) ? delaysMs[attempt] : nil
    }
}

/// The surface's identity and seed: a swapped-in surface whose seed matches the old one's is still new content.
struct SurfaceFrameStamp: Equatable {
    let surfaceID: UInt32
    let seed: UInt32
}

/// Resolving the framebuffer source calls `framebufferSurface` on every display descriptor, each a synchronous XPC
/// round-trip (~2 ms, 4 descriptors on an iPhone). Frame callbacks reuse the cached source; surface changes, idle
/// ticks and panel switches re-resolve, a frame from another descriptor at most every 100 ms, and a busy stream every
/// `maxAge` seconds as a safety net.
struct FramebufferSourceCache<Source> {
    enum Trigger { case frame, otherDescriptorFrame, surfacesChanged, idleTick, panelChanged }
    private let maxAge: Double
    static var otherDescriptorMaxAge: Double { 0.1 }
    private var cached: Source?
    private var resolvedAt = -Double.infinity

    init(maxAge: Double) { self.maxAge = maxAge }
    var current: Source? { cached }

    mutating func source(for trigger: Trigger, now: Double, resolve: () -> Source?) -> Source? {
        let age = now - resolvedAt
        if cached != nil {
            switch trigger {
            case .frame where age < maxAge, .otherDescriptorFrame where age < Self.otherDescriptorMaxAge:
                return cached
            default: break
            }
        } else if trigger == .frame || trigger == .otherDescriptorFrame, age < Self.otherDescriptorMaxAge {
            return nil  // the last resolve failed; don't repeat its XPC on every frame
        }
        cached = resolve()
        resolvedAt = now
        return cached
    }

    mutating func invalidate() { cached = nil; resolvedAt = -Double.infinity }
}

struct SurfaceSize: Equatable {
    let width: Int
    let height: Int
    var isLive: Bool { width > 0 && height > 0 }
    var area: Int64 { Int64(width) * Int64(height) }
    func matches(_ o: SurfaceSize) -> Bool {
        (width == o.width && height == o.height) || (width == o.height && height == o.width)
    }
}

/// Which framebuffer to capture. A selected panel that is live wins. Otherwise the largest live surface whose size is
/// one of the device type's native displays — which skips presentation surfaces such as Xcode 27's 7680x4320 one,
/// which fed VideoToolbox a non-device frame — and, with no native size known or matching, the largest live surface.
/// tapflow keeps the largest native display as the default (on the iPhone Duo, the inner panel), where serve-sim takes
/// the smallest: the agent passes `--panel` for a multi-panel device, so the default only matters before it does.
func selectSurface(_ candidates: [SurfaceSize], native: [SurfaceSize], panel: SurfaceSize?) -> Int? {
    let live = candidates.indices.filter { candidates[$0].isLive }
    guard !live.isEmpty else { return nil }
    if let panel, let i = live.first(where: { candidates[$0] == panel }) { return i }
    let nativeLive = live.filter { i in native.contains { $0.isLive && candidates[i].matches($0) } }
    let pool = nativeLive.isEmpty ? live : nativeLive
    return pool.max { candidates[$0].area < candidates[$1].area }
}

/// Native display sizes from a device type's capabilities.plist: integrated displays with a digitizer and a chrome
/// identifier (iPhone Duo lists two). Presentation surfaces have no chrome identifier.
func nativeSizes(fromCapabilitiesPlist data: Data) -> [SurfaceSize] {
    guard let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil),
          let root = plist as? [String: Any] else { return [] }
    let caps = (root["capabilities"] as? [String: Any]) ?? root
    let displays = caps["displays"] as? [[String: Any]] ?? []
    func int(_ v: Any?) -> Int { (v as? NSNumber)?.intValue ?? 0 }
    return displays.compactMap { d in
        guard (d["displayType"] as? String) == "integrated",
              (d["hasDigitizer"] as? NSNumber)?.boolValue == true,
              !((d["chromeIdentifier"] as? String) ?? "").isEmpty else { return nil }
        let s = SurfaceSize(width: int(d["width"]), height: int(d["height"]))
        return s.isLive ? s : nil
    }
}

/// When the next frame may be encoded. Frames come as fast as the simulator draws; this keeps them at most `maxFps`
/// a second and holds back while the encoder still has one in flight — serve-sim's `bufferingNewest(1)`: the frame
/// that is captured once the encoder is free is the newest, not one queued behind it.
struct EmitGate {
    let minIntervalNs: UInt64
    var lastEmitNs: UInt64 = 0
    var inFlight = 0
    enum Decision: Equatable { case emit, waitForEncoder, deferBy(UInt64) }

    init(maxFps: Double) { minIntervalNs = UInt64(1_000_000_000 / maxFps) }

    func decide(now: UInt64) -> Decision {
        if inFlight > 0 { return .waitForEncoder }
        let since = lastEmitNs == 0 ? UInt64.max : now &- lastEmitNs
        return since >= minIntervalNs ? .emit : .deferBy(minIntervalNs - since)
    }
}
// END serve-sim-policy

// MARK: - Framework loading (as screencapture-helper.swift)

func simulatorKitCandidates(_ developerDir: String) -> [String] {
    let contents = (developerDir as NSString).deletingLastPathComponent
    return [
        (developerDir as NSString).appendingPathComponent("Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"),
        (contents as NSString).appendingPathComponent("SharedFrameworks/SimulatorKit.framework/SimulatorKit"),
    ]
}

func findSimulatorKit() -> (developerDir: String, path: String?, searched: [String]) {
    let defaultDir = "/Applications/Xcode.app/Contents/Developer"
    var searched: [String] = []
    func probe(_ d: String) -> String? {
        let candidates = simulatorKitCandidates(d)
        searched += candidates
        return candidates.first { FileManager.default.fileExists(atPath: $0) }
    }
    let pipe = Pipe()
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
    task.arguments = ["-p"]
    task.standardOutput = pipe
    do { try task.run() } catch { return (defaultDir, probe(defaultDir), searched) }
    task.waitUntilExit()
    let dir = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !dir.isEmpty, let path = probe(dir) { return (dir, path, searched) }
    let apps = (try? FileManager.default.contentsOfDirectory(atPath: "/Applications")) ?? []
    for app in apps.sorted() where app.hasPrefix("Xcode") && app.hasSuffix(".app") {
        let d = "/Applications/\(app)/Contents/Developer"
        if d != dir, let path = probe(d) { return (d, path, searched) }
    }
    return (dir.isEmpty ? defaultDir : dir, nil, searched)
}

let simulatorKit = findSimulatorKit()
let developerDir = simulatorKit.developerDir
guard dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW | RTLD_GLOBAL) != nil else {
    if let e = dlerror() { fputs("error: CoreSimulator load failed: \(String(cString: e))\n", stderr) }
    exit(1)
}
guard let simkitPath = simulatorKit.path else {
    fputs("error: SimulatorKit not found. Searched:\n\(simulatorKit.searched.map { "  \($0)\n" }.joined())", stderr)
    exit(1)
}
fputs("info: SimulatorKit \(simkitPath)\n", stderr)
guard dlopen(simkitPath, RTLD_NOW | RTLD_GLOBAL) != nil else {
    if let e = dlerror() { fputs("error: SimulatorKit load failed: \(String(cString: e))\n", stderr) }
    exit(1)
}

func classInvoke(_ cls: AnyClass, _ sel: Selector, _ arg: AnyObject, err: inout NSError?) -> NSObject? {
    guard let meta = object_getClass(cls), let imp = class_getMethodImplementation(meta, sel) else { return nil }
    typealias Fn = @convention(c) (AnyClass, Selector, AnyObject, AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
    return unsafeBitCast(imp, to: Fn.self)(cls, sel, arg, &err) as? NSObject
}

func instanceInvoke(_ obj: NSObject, _ sel: Selector, err: inout NSError?) -> NSObject? {
    guard let imp = class_getMethodImplementation(type(of: obj), sel) else { return nil }
    typealias Fn = @convention(c) (AnyObject, Selector, AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
    return unsafeBitCast(imp, to: Fn.self)(obj, sel, &err) as? NSObject
}

func resolveDevice(udid: String) -> NSObject? {
    guard let cls = NSClassFromString("SimServiceContext") else {
        fputs("error: SimServiceContext not found — CoreSimulator not loaded?\n", stderr)
        return nil
    }
    var err: NSError?
    guard let ctx = classInvoke(cls, NSSelectorFromString("sharedServiceContextForDeveloperDir:error:"),
                                developerDir as NSString, err: &err) else {
        fputs("error: SimServiceContext: \(err?.localizedDescription ?? "nil")\n", stderr)
        return nil
    }
    guard let set = instanceInvoke(ctx, NSSelectorFromString("defaultDeviceSetWithError:"), err: &err) else {
        fputs("error: defaultDeviceSet: \(err?.localizedDescription ?? "nil")\n", stderr)
        return nil
    }
    let devices = (set.value(forKey: "availableDevices") as? [NSObject]) ?? []
    if udid == "booted" { return devices.first { ($0.value(forKey: "state") as? NSNumber)?.uintValue == 3 } }
    return devices.first { ($0.value(forKey: "UDID") as? NSUUID)?.uuidString == udid }
}

/// The device type's native display sizes: capabilities.plist first (it lists both iPhone Duo panels), then
/// `SimDeviceType.mainScreenSize`, which reports native pixels (serve-sim, measured on Xcode 27).
func deviceNativeSizes(_ device: NSObject) -> [SurfaceSize] {
    let typeSel = NSSelectorFromString("deviceType")
    guard device.responds(to: typeSel),
          let type = device.perform(typeSel)?.takeUnretainedValue() as? NSObject else { return [] }
    let bundlePath = (type.value(forKey: "bundlePath") as? String) ?? (type.value(forKey: "bundleURL") as? URL)?.path
    if let bundlePath,
       let data = try? Data(contentsOf: URL(fileURLWithPath: bundlePath + "/Contents/Resources/capabilities.plist")) {
        let sizes = nativeSizes(fromCapabilitiesPlist: data)
        if !sizes.isEmpty { return sizes }
    }
    let sel = NSSelectorFromString("mainScreenSize")
    guard type.responds(to: sel) else { return [] }
    typealias GetSize = @convention(c) (AnyObject, Selector) -> CGSize
    let size = unsafeBitCast(type.method(for: sel), to: GetSize.self)(type, sel)
    guard size.width.isFinite, size.height.isFinite else { return [] }
    let s = SurfaceSize(width: Int(size.width.rounded()), height: Int(size.height.rounded()))
    return s.isLive ? [s] : []
}

// MARK: - Output

let stdoutFH = FileHandle.standardOutput
let writeQueue = DispatchQueue(label: "com.tapflow.write", qos: .userInitiated)

func writeFrame(_ jpeg: Data) {
    writeQueue.async {
        var len = UInt32(jpeg.count).bigEndian
        withUnsafeBytes(of: &len) { stdoutFH.write(Data($0)) }
        stdoutFH.write(jpeg)
    }
}

func writeFrameWithFlags(_ payload: Data, flags: UInt8) {
    writeQueue.async {
        var len = UInt32(payload.count + 1).bigEndian
        withUnsafeBytes(of: &len) { stdoutFH.write(Data($0)) }
        stdoutFH.write(Data([flags]))
        stdoutFH.write(payload)
    }
}

/// AVCC sample → Annex B, with SPS/PPS in front of a keyframe; nil for a sample with no data.
func annexB(_ sample: CMSampleBuffer) -> (Data, Bool)? {
    var keyframe = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
       let notSync = attachments.first?[kCMSampleAttachmentKey_NotSync] as? Bool {
        keyframe = !notSync
    }
    let startCode: [UInt8] = [0, 0, 0, 1]
    var out = Data()
    if keyframe, let fmt = CMSampleBufferGetFormatDescription(sample) {
        var idx = 0, count = 0
        repeat {
            var ptr: UnsafePointer<UInt8>?
            var size = 0
            guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: idx,
                    parameterSetPointerOut: &ptr, parameterSetSizeOut: &size,
                    parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil) == noErr, let ptr else { break }
            out.append(contentsOf: startCode)
            out.append(ptr, count: size)
            idx += 1
        } while idx < count
    }
    guard let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
    var total = 0
    var dataPtr: UnsafeMutablePointer<Int8>?
    guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &total,
                                      dataPointerOut: &dataPtr) == noErr, let base = dataPtr else { return nil }
    let bytes = UnsafeRawPointer(base).assumingMemoryBound(to: UInt8.self)
    var offset = 0
    while offset + 4 <= total {
        var nalLen: UInt32 = 0
        memcpy(&nalLen, bytes + offset, 4)
        nalLen = CFSwapInt32BigToHost(nalLen)
        offset += 4
        if nalLen == 0 || offset + Int(nalLen) > total { break }
        out.append(contentsOf: startCode)
        out.append(UnsafeBufferPointer(start: bytes + offset, count: Int(nalLen)))
        offset += Int(nalLen)
    }
    return (out, keyframe)
}

// MARK: - Tear-free copy (as screencapture-helper.swift; see AGENTS.md "Tear-free framebuffer snapshot")

// BEGIN gpu-copy — kept byte-identical to screencapture-helper.swift's (src/__tests__/gpuCopy.test.ts checks).
final class GPUSurfaceCopier {
    private let device: MTLDevice
    private let queue: MTLCommandQueue
    private var source: (id: IOSurfaceID, width: Int, height: Int, texture: MTLTexture)?
    private var target: (buffer: CVPixelBuffer, texture: MTLTexture)?
    /// Why the last `copy` returned false, for the log.
    private(set) var lastFailure = ""

    init?() {
        guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else { return nil }
        self.device = device
        self.queue = queue
    }

    /// Copies `surface` into `buffer` on the GPU and waits for it. False when either is not 32-bit BGRA of the same
    /// size, a row stride is not what Metal can wrap, or Metal will not do it; the caller then copies on the CPU.
    func copy(_ surface: IOSurface, into buffer: CVPixelBuffer) -> Bool {
        let width = IOSurfaceGetWidth(surface), height = IOSurfaceGetHeight(surface)
        // Metal does not refuse a misaligned stride, it aborts the process (measured: a 468-byte row). A 1398-pixel
        // panel is 5592 bytes a row unpadded, so this is asked of every surface rather than assumed.
        let align = device.minimumLinearTextureAlignment(for: .bgra8Unorm)
        guard IOSurfaceGetPixelFormat(surface) == kCVPixelFormatType_32BGRA,
              CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA
        else { lastFailure = "pixel format \(IOSurfaceGetPixelFormat(surface))"; return false }
        guard CVPixelBufferGetWidth(buffer) == width, CVPixelBufferGetHeight(buffer) == height
        else { lastFailure = "size \(width)x\(height)"; return false }
        guard IOSurfaceGetBytesPerRow(surface) % align == 0, CVPixelBufferGetBytesPerRow(buffer) % align == 0
        else { lastFailure = "row stride \(IOSurfaceGetBytesPerRow(surface))/\(CVPixelBufferGetBytesPerRow(buffer)) bytes"; return false }
        guard let src = sourceTexture(surface, width, height), let dst = targetTexture(buffer, width, height),
              let commands = queue.makeCommandBuffer(), let blit = commands.makeBlitCommandEncoder()
        else { lastFailure = "texture or command buffer not created"; return false }
        blit.copy(from: src, to: dst)
        blit.endEncoding()
        commands.commit()
        // No timeout of our own: Metal ends a hung command buffer itself with a GPU-timeout error, and a semaphore
        // here could not unblock captureQueue anyway.
        commands.waitUntilCompleted()
        guard commands.status == .completed
        else { lastFailure = "GPU error \(commands.error.map { String(describing: $0) } ?? "status \(commands.status.rawValue)")"; return false }
        return true
    }

    // Keyed by the surface's id and size: the simulator keeps drawing into one surface, and a fold or a new runtime
    // that hands over another one, even of the same size, must not be read through the old texture.
    private func sourceTexture(_ surface: IOSurface, _ width: Int, _ height: Int) -> MTLTexture? {
        let id = IOSurfaceGetID(surface)
        if let s = source, s.id == id, s.width == width, s.height == height { return s.texture }
        let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: width, height: height, mipmapped: false)
        d.usage = .shaderRead
        d.storageMode = .shared
        guard let texture = device.makeTexture(descriptor: d, iosurface: surface, plane: 0) else { return nil }
        source = (id, width, height, texture)
        return texture
    }

    private func targetTexture(_ buffer: CVPixelBuffer, _ width: Int, _ height: Int) -> MTLTexture? {
        if let t = target, t.buffer === buffer { return t.texture }
        guard let surface = CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue() else { return nil }
        let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: width, height: height, mipmapped: false)
        d.usage = .shaderWrite
        d.storageMode = .shared
        guard let texture = device.makeTexture(descriptor: d, iosurface: surface, plane: 0) else { return nil }
        target = (buffer, texture)
        return texture
    }
}
// END gpu-copy

let gpuCopier = GPUSurfaceCopier()
var gpuFailuresLogged = Set<String>()
if gpuCopier == nil { fputs("info: no Metal device — copying frames on the CPU\n", stderr) }
var tearRetries = 0
var tearExhausted = 0

/// A pool per size, so each frame handed to the asynchronous encoder owns its buffer (serve-sim's Photocopier) instead
/// of sharing one that the next copy overwrites while VideoToolbox may still read it.
final class BufferPool {
    private var pool: CVPixelBufferPool?
    private var size = (0, 0)
    func make(_ w: Int, _ h: Int) -> CVPixelBuffer? {
        if pool == nil || size != (w, h) {
            let attrs: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: w, kCVPixelBufferHeightKey as String: h,
                kCVPixelBufferIOSurfacePropertiesKey as String: [:],
            ]
            var p: CVPixelBufferPool?
            CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attrs as CFDictionary, &p)
            pool = p; size = (w, h)
        }
        guard let pool else { return nil }
        var out: CVPixelBuffer?
        return CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &out) == kCVReturnSuccess ? out : nil
    }
}
let copyPool = BufferPool()
let scalePool = BufferPool()

/// Copies the live surface into a pooled buffer, bracketing the copy with the surface seed and retrying (4 tries) when
/// the simulator drew during it. A torn best effort beats a frozen stream.
func copySurfaceStable(_ surface: IOSurface) -> CVPixelBuffer? {
    let w = IOSurfaceGetWidth(surface), h = IOSurfaceGetHeight(surface)
    guard let dst = copyPool.make(w, h) else { return nil }
    if let gpu = gpuCopier {
        var copied = true
        for attempt in 0...3 {
            let seed0 = IOSurfaceGetSeed(surface)
            guard gpu.copy(surface, into: dst) else { copied = false; break }
            if IOSurfaceGetSeed(surface) == seed0 { return dst }
            if attempt < 3 { tearRetries += 1 } else { tearExhausted += 1 }
        }
        if copied { return dst }
        if gpuFailuresLogged.insert(gpu.lastFailure).inserted {
            fputs("info: GPU copy not used (\(gpu.lastFailure)) — copying on the CPU\n", stderr)
        }
    }
    CVPixelBufferLockBaseAddress(dst, [])
    defer { CVPixelBufferUnlockBaseAddress(dst, []) }
    guard let dstBase = CVPixelBufferGetBaseAddress(dst) else { return nil }
    let dstStride = CVPixelBufferGetBytesPerRow(dst)
    for attempt in 0...3 {
        let seed0 = IOSurfaceGetSeed(surface)
        IOSurfaceLock(surface, .readOnly, nil)
        let srcStride = IOSurfaceGetBytesPerRow(surface)
        let srcBase = IOSurfaceGetBaseAddress(surface)
        let rowBytes = min(srcStride, dstStride)
        for row in 0..<h { memcpy(dstBase + row * dstStride, srcBase + row * srcStride, rowBytes) }
        IOSurfaceUnlock(surface, .readOnly, nil)
        if IOSurfaceGetSeed(surface) == seed0 { return dst }
        if attempt < 3 { tearRetries += 1 } else { tearExhausted += 1 }
    }
    return dst
}

func scaled(_ src: CVPixelBuffer, _ tw: Int, _ th: Int) -> CVPixelBuffer? {
    if CVPixelBufferGetWidth(src) == tw && CVPixelBufferGetHeight(src) == th { return src }
    guard let dst = scalePool.make(tw, th) else { return nil }
    CVPixelBufferLockBaseAddress(src, .readOnly)
    CVPixelBufferLockBaseAddress(dst, [])
    defer { CVPixelBufferUnlockBaseAddress(src, .readOnly); CVPixelBufferUnlockBaseAddress(dst, []) }
    guard let s = CVPixelBufferGetBaseAddress(src), let d = CVPixelBufferGetBaseAddress(dst) else { return nil }
    var sb = vImage_Buffer(data: s, height: vImagePixelCount(CVPixelBufferGetHeight(src)),
                           width: vImagePixelCount(CVPixelBufferGetWidth(src)), rowBytes: CVPixelBufferGetBytesPerRow(src))
    var db = vImage_Buffer(data: d, height: vImagePixelCount(th), width: vImagePixelCount(tw),
                           rowBytes: CVPixelBufferGetBytesPerRow(dst))
    return vImageScale_ARGB8888(&sb, &db, nil, vImage_Flags(kvImageHighQualityResampling)) == kvImageNoError ? dst : nil
}

func encodeJPEG(_ buf: CVPixelBuffer) -> Data? {
    CVPixelBufferLockBaseAddress(buf, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buf, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(buf),
          let ctx = CGContext(data: base, width: CVPixelBufferGetWidth(buf), height: CVPixelBufferGetHeight(buf),
                              bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buf),
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue),
          let image = ctx.makeImage() else { return nil }
    let out = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary)
    return CGImageDestinationFinalize(dest) ? (out as Data) : nil
}

// MARK: - H.264 (serve-sim's H264Encoder settings, Constrained Baseline, Annex B out)

let captureQueue = DispatchQueue(label: "com.tapflow.capture", qos: .userInteractive)
var session: VTCompressionSession?
var sessionSize = (0, 0)
var pendingForceKeyFrame = false   // captureQueue only
var encoderDrops = 0
var emitted = 0
var gate = EmitGate(maxFps: maxFps)

func rebuildSession(_ w: Int, _ h: Int) -> Bool {
    if let old = session { VTCompressionSessionInvalidate(old); session = nil }
    // Low-latency rate control: VideoToolbox's real-time pipeline, and a bitstream the decoder treats as low-latency
    // (small max_dec_frame_buffering) — without it a decoder fills its DPB first, ~300 ms on the client (serve-sim).
    var sess: VTCompressionSession?
    func create(_ spec: CFDictionary?) -> OSStatus {
        VTCompressionSessionCreate(allocator: kCFAllocatorDefault, width: Int32(w), height: Int32(h),
                                   codecType: kCMVideoCodecType_H264, encoderSpecification: spec,
                                   imageBufferAttributes: nil, compressedDataAllocator: kCFAllocatorDefault,
                                   outputCallback: nil, refcon: nil, compressionSessionOut: &sess)
    }
    var lowLatency = true
    var status = create([kVTVideoEncoderSpecification_EnableLowLatencyRateControl: kCFBooleanTrue!] as CFDictionary)
    if status != noErr || sess == nil { sess = nil; lowLatency = false; status = create(nil) }
    guard status == noErr, let s = sess else {
        fputs("error: VTCompressionSessionCreate failed (\(status))\n", stderr)
        return false
    }
    let fps = Int(maxFps)
    let bitrate = StreamBitrate.average(width: w, height: h, fps: fps, cap: bitrateCap)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    if VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel,
                            value: kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel) != noErr {
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
    }
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
    // 5 s between natural IDRs: they are far larger than P-frames, and a joiner or a dropped GOP asks for one
    // (`stream:request-idr` → 0x01) instead of waiting.
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 5))
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 5.0))
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_709_2)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_TransferFunction, value: kCVImageBufferTransferFunction_ITU_R_709_2)
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_YCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)
    VTCompressionSessionPrepareToEncodeFrames(s)
    session = s
    sessionSize = (w, h)
    fputs("info: H.264 \(w)x\(h) constrained-baseline \(bitrate / 1000) kbps max \(fps) fps lowLatency=\(lowLatency)\n", stderr)
    return true
}

final class InFlightSlot { var released = false }

/// Gives back a frame's in-flight slot once; with `recapture`, captures a frame held back while it was in flight.
func releaseInFlight(_ slot: InFlightSlot, recapture: Bool = true) {
    guard !slot.released else { return }
    slot.released = true
    gate.inFlight -= 1
    if recapture && heldBack { heldBack = false; capture(force: true, trigger: .frame) }
}

func noteFirstFrame() {
    let ms = (DispatchTime.now().uptimeNanoseconds - helperStartNs) / 1_000_000
    if ms >= 3000 { fputs("info: first frame after \(ms) ms (last stage: \(startupStage))\n", stderr) }
}

/// Encodes `buf`; the output lands on VideoToolbox's queue and goes to stdout from there. `gate.inFlight` is released
/// on captureQueue, which then captures again if a frame was held back meanwhile.
func encodeH264(_ buf: CVPixelBuffer) {
    let w = CVPixelBufferGetWidth(buf), h = CVPixelBufferGetHeight(buf)
    if session == nil || sessionSize != (w, h) {
        if !firstFrameSent { startupStage = "creating the H.264 session" }
        guard rebuildSession(w, h) else { return }
        pendingForceKeyFrame = true  // a new session, or a new size, starts with a keyframe
    }
    guard let s = session else { return }
    let props: CFDictionary? = pendingForceKeyFrame ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
    pendingForceKeyFrame = false
    let pts = CMTime(value: CMTimeValue(DispatchTime.now().uptimeNanoseconds), timescale: 1_000_000_000)
    // Released exactly once per frame, on captureQueue. The header does not say whether the output handler also runs
    // for a frame whose encode call failed, and a second release would let inFlight go below zero and open the gate.
    let slot = InFlightSlot()
    gate.inFlight += 1
    if !firstFrameSent { startupStage = "waiting for VideoToolbox's first output" }
    let status = VTCompressionSessionEncodeFrame(s, imageBuffer: buf, presentationTimeStamp: pts, duration: .invalid,
                                                 frameProperties: props, infoFlagsOut: nil) { status, flags, sample in
        if status == noErr, let sample, let (data, key) = annexB(sample) {
            if !firstFrameSent { noteFirstFrame() }
            firstFrameSent = true
            writeFrameWithFlags(data, flags: key ? 0x01 : 0x00)
        } else {
            captureQueue.async { encoderDrops += 1; if props != nil { pendingForceKeyFrame = true } }
        }
        captureQueue.async { releaseInFlight(slot) }
    }
    if status != noErr {
        releaseInFlight(slot, recapture: false)
        if props != nil { pendingForceKeyFrame = true }
        fputs("warning: VTCompressionSessionEncodeFrame failed (\(status)) — rebuilding the session\n", stderr)
        if let old = session { VTCompressionSessionInvalidate(old); session = nil }
    }
}

// MARK: - Device and framebuffer

startupStage = "looking the device up (SimServiceContext)"
guard let device = resolveDevice(udid: targetUDID) else {
    fputs("error: device not found (udid=\(targetUDID)) — is the simulator booted?\n", stderr)
    exit(1)
}
// #1410: the framebuffer outlives a shut-down simulator and still reads, so the helper asks and exits when it is not
// booted. A state it cannot read counts as booted (see screencapture-helper.swift).
func deviceIsBooted() -> Bool {
    guard let state = device.value(forKey: "state") as? NSNumber else { return true }
    return state.uintValue == 3
}
guard deviceIsBooted() else {
    fputs("error: device \(targetUDID) is not booted\n", stderr)
    exit(1)
}
startupStage = "reading native display sizes"
let nativeDisplays = deviceNativeSizes(device)
fputs("info: native displays \(nativeDisplays.map { "\($0.width)x\($0.height)" }.joined(separator: ", "))\n", stderr)

var io: NSObject?
startupStage = "opening the device's IO ports"
for attempt in 1...10 {
    io = device.perform(NSSelectorFromString("io"))?.takeUnretainedValue() as? NSObject
    if io != nil { break }
    fputs("info: device.io not ready (attempt \(attempt)/10), retrying in 300ms...\n", stderr)
    Thread.sleep(forTimeInterval: 0.3)
}
guard let io else {
    fputs("error: device.io unavailable — is the simulator fully booted?\n", stderr)
    exit(1)
}
var ports: [NSObject] = []
for attempt in 1...15 {
    io.perform(NSSelectorFromString("updateIOPorts"))
    ports = (io.value(forKey: "deviceIOPorts") as? [NSObject]) ?? []
    if !ports.isEmpty { break }
    fputs("info: deviceIOPorts empty (attempt \(attempt)/15), retrying in 500ms...\n", stderr)
    Thread.sleep(forTimeInterval: 0.5)
}
guard !ports.isEmpty else {
    fputs("error: deviceIOPorts not available after retries\n", stderr)
    exit(1)
}

let pidSel = NSSelectorFromString("portIdentifier")
let descSel = NSSelectorFromString("descriptor")
let surfSel = NSSelectorFromString("framebufferSurface")
var descriptors: [NSObject] = []
for port in ports where port.responds(to: pidSel) {
    guard let pid = port.perform(pidSel)?.takeUnretainedValue(), "\(pid)" == "com.apple.framebuffer.display",
          port.responds(to: descSel), let desc = port.perform(descSel)?.takeUnretainedValue() as? NSObject,
          desc.responds(to: surfSel) else { continue }
    descriptors.append(desc)
}
guard !descriptors.isEmpty else {
    fputs("error: no com.apple.framebuffer.display port — is the simulator booted?\n", stderr)
    exit(1)
}

// MARK: - Capture (captureQueue only)

struct Source { let descriptor: NSObject; let surface: IOSurface }
var sourceCache = FramebufferSourceCache<Source>(maxAge: 1.0)
var selectedPanel: SurfaceSize? = initialPanel.map { SurfaceSize(width: $0.0, height: $0.1) }
var lastStamp: SurfaceFrameStamp?
var lastSize = (0, 0)
var heldBack = false          // a frame arrived while the encoder was busy; capture again once it is free
var deferredScheduled = false // a capture is scheduled for when maxFps allows the next frame
var recheckGeneration: UInt64 = 0
var callbackArrivalNs: UInt64 = 0
var latencySumMs = 0.0, latencyMaxMs = 0.0, latencyN = 0

func resolveSource() -> Source? {
    var sizes: [SurfaceSize] = []
    var surfaces: [IOSurface?] = []
    for desc in descriptors {
        if let obj = desc.perform(surfSel)?.takeUnretainedValue() {
            let s = unsafeBitCast(obj, to: IOSurface.self)
            surfaces.append(s)
            sizes.append(SurfaceSize(width: IOSurfaceGetWidth(s), height: IOSurfaceGetHeight(s)))
        } else {
            surfaces.append(nil)
            sizes.append(SurfaceSize(width: 0, height: 0))
        }
    }
    guard let i = selectSurface(sizes, native: nativeDisplays, panel: selectedPanel), let s = surfaces[i] else { return nil }
    return Source(descriptor: descriptors[i], surface: s)
}

func nowNs() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

/// Returns false only when the frame was skipped because nothing changed (the seed re-check then tries again).
@discardableResult
func capture(force: Bool, trigger: FramebufferSourceCache<Source>.Trigger) -> Bool {
    if !firstFrameSent { startupStage = "resolving the framebuffer source (\(trigger))" }
    guard let source = sourceCache.source(for: trigger, now: Double(nowNs()) / 1e9, resolve: resolveSource) else { return true }
    let surface = source.surface
    let stamp = SurfaceFrameStamp(surfaceID: IOSurfaceGetID(surface), seed: IOSurfaceGetSeed(surface))
    let changed = stamp != lastStamp
    if !changed && !force && !pendingForceKeyFrame { return false }

    switch gate.decide(now: nowNs()) {
    case .waitForEncoder:
        heldBack = true
        return true
    case .deferBy(let ns):
        if !deferredScheduled {
            deferredScheduled = true
            captureQueue.asyncAfter(deadline: .now() + .nanoseconds(Int(ns))) {
                deferredScheduled = false
                capture(force: true, trigger: .frame)
            }
        }
        return true
    case .emit:
        break
    }

    let w = IOSurfaceGetWidth(surface), h = IOSurfaceGetHeight(surface)
    guard w > 0, h > 0 else { return true }
    if (w, h) != lastSize {
        fputs("info: capturing \(w)x\(h)\n", stderr)
        lastSize = (w, h)
    }
    if !firstFrameSent { startupStage = "copying a \(w)x\(h) frame" }
    guard let copy = copySurfaceStable(surface) else { return true }
    let (tw, th) = targetDims(w, h)
    guard let frame = scaled(copy, tw, th) else { return true }
    lastStamp = stamp
    gate.lastEmitNs = nowNs()
    emitted += 1
    // capture-wait: frame callback to emit, for new content only. Taken once per callback, so content an idle tick
    // finds is not timed from a callback seconds old.
    if logMetrics && changed && callbackArrivalNs != 0 {
        let ms = Double(nowNs() &- callbackArrivalNs) / 1_000_000
        latencySumMs += ms; latencyMaxMs = max(latencyMaxMs, ms); latencyN += 1
    }
    callbackArrivalNs = 0
    if useH264 {
        encodeH264(frame)
    } else if let jpeg = encodeJPEG(frame) {
        if !firstFrameSent { noteFirstFrame() }
        firstFrameSent = true
        writeFrame(jpeg)
    }
    if logMetrics && emitted % 150 == 0 {
        let avg = latencyN > 0 ? latencySumMs / Double(latencyN) : 0
        fputs(String(format: "info: serve-sim capture frames=%d capture-wait avg=%.1fms max=%.1fms encoder-drops=%d tear-guard retries=%d exhausted=%d\n",
                     emitted, avg, latencyMaxMs, encoderDrops, tearRetries, tearExhausted), stderr)
        latencySumMs = 0; latencyMaxMs = 0; latencyN = 0
    }
    return true
}

func scheduleSeedRecheck(generation: UInt64, attempt: Int) {
    guard let delay = SeedRecheckSchedule.delayMs(afterAttempt: attempt) else { return }
    captureQueue.asyncAfter(deadline: .now() + .milliseconds(delay)) {
        guard recheckGeneration == generation else { return }
        if !capture(force: false, trigger: .frame) { scheduleSeedRecheck(generation: generation, attempt: attempt + 1) }
    }
}

func onFrameCallback(from desc: NSObject?) {
    callbackArrivalNs = nowNs()
    let fromCached = desc != nil && sourceCache.current?.descriptor === desc
    recheckGeneration &+= 1
    if capture(force: false, trigger: fromCached ? .frame : .otherDescriptorFrame) { return }
    scheduleSeedRecheck(generation: recheckGeneration, attempt: 0)
}

let regSel = NSSelectorFromString("registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:")
startupStage = "registering frame callbacks"
var callbackBlocks: [AnyObject] = []
for desc in descriptors where desc.responds(to: regSel) {
    guard let imp = class_getMethodImplementation(type(of: desc), regSel) else { continue }
    // Hop to captureQueue even though it is the queue passed below, as the legacy helper does: capture state has no
    // lock, and only Xcode 27.2 was measured honouring the queue argument.
    let onFrame: @convention(block) () -> Void = { [weak desc] in captureQueue.async { onFrameCallback(from: desc) } }
    let onSurfaces: @convention(block) () -> Void = { captureQueue.async { capture(force: false, trigger: .surfacesChanged) } }
    let onProps: @convention(block) () -> Void = {}
    callbackBlocks += [onFrame as AnyObject, onSurfaces as AnyObject, onProps as AnyObject]
    typealias RegFn = @convention(c) (AnyObject, Selector, AnyObject, AnyObject, AnyObject, AnyObject, AnyObject) -> Void
    unsafeBitCast(imp, to: RegFn.self)(desc, regSel, NSUUID(), captureQueue as AnyObject,
                                       onFrame as AnyObject, onSurfaces as AnyObject, onProps as AnyObject)
}

DispatchQueue.global().asyncAfter(deadline: .now() + 8) {
    guard !firstFrameSent else { return }
    fputs("error: no frames produced within 8s — framebuffer may be unavailable\n", stderr)
    exit(1)
}

// Idle floor: re-emit the current frame when nothing was sent for 200 ms (serve-sim's 5 fps), so a joiner and the
// agent's stall detection see a live stream on a static screen. Also asks once a second whether the simulator is
// still booted (#1410). Unchanged pixels encode to a tiny P-frame.
let idleIntervalNs: UInt64 = 200_000_000
var idleTicks = 0
let idleTimer = DispatchSource.makeTimerSource(queue: captureQueue)
idleTimer.schedule(deadline: .now(), repeating: .milliseconds(200))
idleTimer.setEventHandler {
    idleTicks += 1
    if idleTicks % 5 == 0 && !deviceIsBooted() {
        fputs("info: device \(targetUDID) is no longer booted — ending the stream\n", stderr)
        exit(0)
    }
    // 20 ms of slack: the timer and the last emit drift against each other, and a strict 200 ms missed every other
    // tick (measured ~3 fps on a static screen instead of 5).
    if gate.lastEmitNs == 0 || nowNs() &- gate.lastEmitNs >= idleIntervalNs - 20_000_000 {
        capture(force: true, trigger: .idleTick)
    }
}
idleTimer.resume()

var stdinText = ""
FileHandle.standardInput.readabilityHandler = { handle in
    let data = handle.availableData
    if data.isEmpty { handle.readabilityHandler = nil; return }
    if data.contains(0x01) {
        captureQueue.async {
            guard useH264 else { return }
            pendingForceKeyFrame = true
            capture(force: true, trigger: .frame)  // a static screen gets its keyframe now, not at the idle tick
        }
    }
    stdinText += String(decoding: data.filter { $0 != 0x01 }, as: UTF8.self)
    while let nl = stdinText.firstIndex(of: "\n") {
        let line = String(stdinText[..<nl]).trimmingCharacters(in: .whitespaces)
        stdinText = String(stdinText[stdinText.index(after: nl)...])
        let parts = line.split(separator: " ")
        guard parts.count == 2, parts[0] == "panel", let panel = parsePanel(String(parts[1])) else {
            if !line.isEmpty { fputs("warning: unknown stdin command '\(line)'\n", stderr) }
            continue
        }
        captureQueue.async {
            selectedPanel = SurfaceSize(width: panel.0, height: panel.1)
            lastStamp = nil
            if useH264 { pendingForceKeyFrame = true }
            capture(force: true, trigger: .panelChanged)
            fputs("info: capturing panel \(panel.0)x\(panel.1)\n", stderr)
        }
    }
}

captureQueue.async { capture(force: true, trigger: .surfacesChanged) }
fputs("info: streaming started (serve-sim capture, event-driven, max \(Int(maxFps))fps, udid=\(targetUDID))\n", stderr)
RunLoop.main.run()
