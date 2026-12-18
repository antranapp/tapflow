import { spawn, execFileSync } from 'child_process'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import { existsSync, statSync, unlinkSync } from 'fs'
import { join } from 'path'
import { createLogger, PlatformError } from '@tapflowio/agent-core'

const logger = createLogger('ios-agent:screencapture')

/**
 * Which capture helper runs. `serve-sim` (the default) is event-driven: it encodes when the simulator draws, up to
 * `TAPFLOW_IOS_MAX_FPS` (default 60), with a 5 fps idle floor and a bitrate scaled to the pixel rate
 * (`serve-sim-capture-helper.swift`). `legacy` is the 30 fps timer helper it replaced (`screencapture-helper.swift`),
 * kept for one release as the way back. Both speak the same stdout/stdin contract, so nothing past this file differs.
 */
export type CaptureHelperKind = 'serve-sim' | 'legacy'

export function captureHelperKind(env: NodeJS.ProcessEnv = process.env): CaptureHelperKind {
  return env.TAPFLOW_IOS_CAPTURE === 'legacy' ? 'legacy' : 'serve-sim'
}

/** The frame-rate cap handed to the serve-sim helper. Falls back to 60 on anything that is not a positive number. */
export function serveSimMaxFps(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.TAPFLOW_IOS_MAX_FPS)
  return Number.isFinite(n) && n > 0 ? n : 60
}

const HELPERS: Record<CaptureHelperKind, { src: string; binary: string }> = {
  'serve-sim': {
    src: join(import.meta.dirname, '..', 'src', 'serve-sim-capture-helper.swift'),
    binary: join(import.meta.dirname, '..', 'bin', 'serve-sim-capture-helper'),
  },
  legacy: {
    src: join(import.meta.dirname, '..', 'src', 'screencapture-helper.swift'),
    binary: join(import.meta.dirname, '..', 'bin', 'screencapture-helper'),
  },
}

function ensureCompiled(kind: CaptureHelperKind): string {
  const { src: SWIFT_SRC, binary: BINARY } = HELPERS[kind]
  const name = kind === 'legacy' ? 'screencapture-helper' : 'serve-sim-capture-helper'
  if (existsSync(BINARY)) {
    // Swift source is not included in the published package — skip recompilation check
    if (!existsSync(SWIFT_SRC)) return BINARY
    const srcMtime = statSync(SWIFT_SRC).mtimeMs
    const binMtime = statSync(BINARY).mtimeMs
    if (binMtime >= srcMtime) return BINARY
    logger.info('Swift source changed, recompiling...')
    unlinkSync(BINARY)
  }
  if (!existsSync(SWIFT_SRC)) {
    throw new PlatformError(`${name} binary missing and Swift source not found — reinstall @tapflowio/ios-agent`)
  }
  logger.info(`compiling ${name}...`)
  // -O: the helper runs per frame for the whole session; unoptimised it cost ~2 points of a core more while a video
  // played (11–12% against ~10%, measured).
  execFileSync('swiftc', [
    SWIFT_SRC,
    '-O',
    '-o', BINARY,
    '-framework', 'CoreVideo',
    '-framework', 'ImageIO',
    '-framework', 'VideoToolbox',
    '-framework', 'CoreMedia',
    '-framework', 'Metal',
  ], { stdio: ['ignore', 'ignore', 'inherit'] })
  logger.info('compiled OK')
  return BINARY
}

export interface PanelSize {
  width: number
  height: number
}

export interface StreamFrame {
  payload: Buffer
  /** H.264 IDR (keyframe). Always false for JPEG. */
  keyframe: boolean
}

// Parses length-prefixed frames (jpeg: [len][payload]; h264: [len][flags][payload], see AGENTS.md) → frames + remainder.
export function parseStreamFrames(
  buf: Buffer,
  h264: boolean,
): { frames: StreamFrame[]; rest: Buffer } {
  const frames: StreamFrame[] = []
  while (buf.length >= 4) {
    const frameLen = buf.readUInt32BE(0)
    if (buf.length < 4 + frameLen) break
    if (h264) {
      const flags = buf[4]
      frames.push({ payload: buf.subarray(5, 4 + frameLen), keyframe: (flags & 0x01) !== 0 })
    } else {
      frames.push({ payload: buf.subarray(4, 4 + frameLen), keyframe: false })
    }
    buf = buf.subarray(4 + frameLen)
  }
  return { frames, rest: buf }
}

export class ScreenCaptureStreamer {
  private proc: ChildProcessWithoutNullStreams | null = null

  // udid first, and the defaulted parameters after it. It used to carry `= 'booted'` and sit second;
  // dropping that default left `fps = 30` unreachable, since every caller has to pass fps to get to
  // a required udid. Device-first also matches SimctlWrapper.
  constructor(
    private readonly udid: string,
    private readonly fps: number = 30,
    private readonly codec: 'jpeg' | 'h264' = 'jpeg',
    // Downscale cap (longest side, px) the helper encodes at; 0 = native. Passed to the Swift helper
    // as TAPFLOW_IOS_MAX_SIZE so the per-session tier wins over any inherited env value.
    private readonly maxSize: number = 0,
    // A multi-panel device's panel, by framebuffer size; null captures the largest surface, which is the
    // only panel of every other device. See `selectPanel`.
    private panel: PanelSize | null = null,
  ) {}

  /**
   * Switch a multi-panel device's capture to another panel (a fold), as a text line on the helper's stdin.
   * The helper restarts the H.264 session at the new size with a keyframe first. Remembered, so it is
   * never sent twice in a row; a restarted streamer is built with the panel instead (`--panel`).
   */
  selectPanel(panel: PanelSize): void {
    if (this.panel?.width === panel.width && this.panel?.height === panel.height) return
    this.panel = panel
    const stdin = this.proc?.stdin
    if (stdin?.writable) stdin.write(`panel ${panel.width}x${panel.height}\n`)
  }

  /**
   * Forces an IDR on the next H.264 frame (1-byte stdin command to the helper).
   * Used by the relay's drop-to-keyframe recovery to resync fast. No-op for JPEG.
   */
  requestKeyframe(): void {
    if (this.codec !== 'h264') return
    const stdin = this.proc?.stdin
    if (stdin?.writable) stdin.write(Buffer.from([0x01]))
  }

  start(): ReadableStream<StreamFrame> {
    const kind = captureHelperKind()
    const binary = ensureCompiled(kind)
    // The serve-sim helper takes a frame-rate cap rather than a timer rate: it encodes when the simulator draws.
    const fps = kind === 'serve-sim' ? serveSimMaxFps() : this.fps

    const panelArgs = this.panel ? ['--panel', `${this.panel.width}x${this.panel.height}`] : []
    const proc = spawn(binary, [String(fps), this.udid, this.codec, ...panelArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TAPFLOW_IOS_MAX_SIZE: String(this.maxSize) },
    })
    this.proc = proc
    proc.stdin.on('error', () => {}) // swallow EPIPE if a requestKeyframe() write races the helper exit

    proc.stderr.on('data', (d: Buffer) => process.stderr.write(d))

    // done is hoisted so both start() and cancel() share the same flag
    let done = false
    const h264 = this.codec === 'h264'

    return new ReadableStream<StreamFrame>({
      start(controller) {
        let buf: Buffer = Buffer.alloc(0)

        const close = () => {
          if (done) return
          done = true
          controller.close()
        }
        const error = (e: Error) => {
          if (done) return
          done = true
          controller.error(e)
        }

        proc.stdout.on('data', (chunk: Buffer) => {
          if (done) return
          // Most chunks start a frame with nothing left over; `concat` would copy each one anyway. The frames point
          // into `chunk` then, which the stream never reuses.
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
          const { frames, rest } = parseStreamFrames(buf, h264)
          for (const f of frames) controller.enqueue(f)
          buf = rest
        })

        proc.stdout.on('end', close)
        proc.on('error', error)
        proc.on('exit', (code) => {
          if (code !== null && code !== 0) {
            error(new PlatformError(`[ScreenCaptureStreamer] exited with code ${code}`))
          } else {
            close()
          }
        })
      },
      cancel() {
        done = true
        proc.kill('SIGTERM')
        const killTimer = setTimeout(() => proc.kill('SIGKILL'), 1000)
        proc.once('exit', () => clearTimeout(killTimer))
      },
    })
  }
}
