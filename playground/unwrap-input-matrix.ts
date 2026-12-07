import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { CODEC_JPEG, hasEnvelope, HEADER_SIZE, readEnvelopeFlags } from '@tapflowio/agent-core/utils'
import { interfaceTurnOf, toFramePoint } from '@tapflowio/protocol/screen'

const execFile = promisify(execFileCallback)
const { values } = parseArgs({ options: {
  legacy: { type: 'string' }, modern: { type: 'string' }, out: { type: 'string' },
  device: { type: 'string', multiple: true }, help: { type: 'boolean' },
} })
const usage = 'pnpm --filter @tapflowio/playground exec tsx --conditions=source unwrap-input-matrix.ts --legacy OLD.app.zip --modern NEW.app.zip --device UDID [--device UDID@folded --device UDID@unfolded] [--out NEW_DIR]'
if (values.help) { console.log(usage); process.exit(0) }
assert(values.legacy && values.modern && values.device?.length, usage)

type Posture = 'folded' | 'unfolded'
interface Target { udid: string; posture?: Posture }
const targets = values.device.map((spec): Target => {
  const [udid, posture, ...extra] = spec.split('@') as [string, string?, ...string[]]
  assert(udid && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(udid), `Invalid simulator UUID: ${spec}`)
  assert(extra.length === 0 && (posture === undefined || posture === 'folded' || posture === 'unfolded'), `Invalid posture: ${spec}`)
  return { udid, posture }
})
assert(new Set(values.device).size === values.device.length, 'Duplicate device case')
await Promise.all(['tesseract', 'magick'].map((tool) => execFile(tool, ['--version'], { timeout: 5_000 })))
const output = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'tapflow-unwrap-'))
if (values.out) await mkdir(output)
process.env.TAPFLOW_DATA_DIR = join(output, 'relay')
process.env.TAPFLOW_HOME = join(output, 'home')
await mkdir(process.env.TAPFLOW_HOME)
const [{ RelayServer, initDb, closeDb, getDb }, { IOSAgent }, { RelayClient, retryAdmission }] = await Promise.all([
  import('@tapflowio/relay'), import('@tapflowio/ios-agent'), import('@tapflowio/flow-runner'),
])

interface Point { text: string; x: number; y: number }
interface Label extends Point { words: Point[] }
const label = (labels: Label[], text: RegExp, position: (point: Label) => boolean = () => true) =>
  labels.find((point) => text.test(point.text) && position(point))
const footer = ({ y }: Label) => y > 0.8
const header = ({ y }: Label) => y < 0.43
const search = (labels: Label[]) => label(labels, /^(?:[qo]\.?\s+)?search$/i)
const glossaryButton = (labels: Label[]) =>
  labels.flatMap(({ words }) => words).find(({ text, y }) => /^glossary$/i.test(text) && y < .20)

async function readLabels(file: string, springboard = false): Promise<Label[]> {
  const filter = springboard ? ['-threshold', '73%', '-negate'] : ['-auto-level']
  const { stdout: pixels } = await execFile('magick', [file, '-resize', '1400x1400>', '-colorspace', 'gray', ...filter, 'png:-'],
    { env: { ...process.env, MAGICK_THREAD_LIMIT: '1' }, encoding: 'buffer', timeout: 12_000, maxBuffer: 4 * 1024 * 1024 })
  // Read via stdin so Leptonica does not interpret the image as a list of paths on open failure.
  const text = await new Promise<string>((done, fail) => {
    const child = execFileCallback('tesseract', ['stdin', 'stdout', '-l', 'eng', '--psm', '11', 'tsv'],
      { env: { ...process.env, OMP_THREAD_LIMIT: '1' }, timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? fail(error) : done(stdout))
    child.stdin?.on('error', fail)
    child.stdin?.end(pixels)
  })
  const lines = text.trimEnd().split('\n').slice(1).map((line) => line.split('\t'))
  const page = lines.find(([level]) => level === '1')
  assert(page, 'OCR did not report the screenshot dimensions')
  const width = Number(page[8])
  const height = Number(page[9])
  const groups = new Map<string, { words: Point[]; left: number; top: number; right: number; bottom: number }>()
  for (const row of lines) {
    const [level, , block, paragraph, line, , x, y, w, h, , word] = row
    if (level !== '5' || !word?.trim()) continue
    const key = `${block}/${paragraph}/${line}`
    const [left, top, right, bottom] = [Number(x), Number(y), Number(x) + Number(w), Number(y) + Number(h)]
    const group = groups.get(key) ?? { words: [], left, top, right, bottom }
    group.words.push({ text: word, x: (left + right) / (2 * width), y: (top + bottom) / (2 * height) })
    group.left = Math.min(group.left, left)
    group.right = Math.max(group.right, right)
    group.top = Math.min(group.top, top)
    group.bottom = Math.max(group.bottom, bottom)
    groups.set(key, group)
  }
  return [...groups.values()].map(({ words, left, top, right, bottom }) => ({
    text: words.map(({ text }) => text).join(' '), x: (left + right) / (2 * width), y: (top + bottom) / (2 * height), words,
  }))
}

async function upload(base: string, headers: HeadersInit, archive: string): Promise<number> {
  const data = new FormData()
  data.set('file', await openAsBlob(resolve(archive)), basename(archive))
  const response = await fetch(`${base}/api/v1/builds`, { method: 'POST', headers, body: data, signal: AbortSignal.timeout(60_000) })
  assert(response.status === 201, `Upload ${basename(archive)}: ${response.status} ${response.status === 201 ? '' : await response.text()}`)
  const build = await response.json() as { id: number; bundle_id: string }
  assert.equal(build.bundle_id, 'com.hackingwithswift.unwrapswift')
  assert(Number.isInteger(build.id), 'Upload did not return a build ID')
  return build.id
}

async function checkDevice(url: string, token: string, target: (typeof targets)[number], builds: { legacy: number; modern: number }) {
  const client = new RelayClient(url, token)
  const prefix = join(output, target.udid + (target.posture ? `-${target.posture}` : ''))
  const passed: string[] = []
  let stage = 'connect'
  let sessionId: string | undefined
  let name = target.udid
  let osVersion: string | undefined
  let frame: Buffer | undefined
  let turn: ReturnType<typeof interfaceTurnOf>
  client.setStreamListener({
    frame: (bytes) => {
      if (hasEnvelope(bytes)) {
        if (readEnvelopeFlags(bytes).codec === CODEC_JPEG) frame = bytes.subarray(HEADER_SIZE)
      } else if (bytes[0] === 0xff && bytes[1] === 0xd8) frame = bytes
    },
    event: (kind, payload) => {
      if (kind === 'chrome' && payload && typeof payload === 'object' && 'streamRotation' in payload) {
        turn = interfaceTurnOf(payload.streamRotation)
      }
    },
  })
  let home: (() => Promise<void>) | undefined
  try {
    await client.connect()
    stage = 'device roster'
    const device = (await client.listDevices()).flatMap((host) => host.devices).find(({ id }) => id === target.udid)
    assert(device, `Simulator ${target.udid} is not on the relay roster`)
    name = device.name
    osVersion = device.osVersion
    sessionId = device.sessionId
    const session = sessionId
    stage = 'boot and stream'
    await retryAdmission(async () => {
      await client.joinSession(session)
      return client.bootDevice(session, device.id)
    }, { timeoutMs: 45_000, random: () => 0.5 })
    if (target.posture) {
      stage = `posture ${target.posture}`
      await client.setPosture(session, target.posture, 30_000)
    }
    const frameDeadline = Date.now() + 15_000
    while (!frame && Date.now() < frameDeadline) await delay(150)
    assert(frame, 'No JPEG video frames arrived from the iOS agent')
    passed.push('stream')

    async function screen(condition: (labels: Label[]) => unknown, timeoutMs = 16_000): Promise<Label[]> {
      const deadline = Date.now() + timeoutMs
      const file = `${prefix}-${stage.replaceAll(/[^a-z0-9-]/gi, '-')}.jpg`
      let latest: Label[] = []
      do {
        assert(frame, 'Video frame disappeared')
        await writeFile(file, frame)
        if (turn) await execFile('sips', ['-r', String(turn), file], { timeout: 5_000 })
        latest = await readLabels(file, stage === 'home')
        if (condition(latest)) return latest
        await delay(350)
      } while (Date.now() < deadline)
      throw new Error(`Timed out at ${stage}. Read: ${latest.map(({ text }) => text).join(' | ')}`)
    }

    async function tapAt({ text, x, y }: Point, offsetY = 0) {
      console.log('TAP', text, x.toFixed(3), (y + offsetY).toFixed(3))
      await client.tap(session, ...toFramePoint(turn, [x, y + offsetY]))
    }

    home = async () => {
      stage = 'home'
      await client.pressButton(session, 'home')
      await screen((labels) => ['Settings', 'Safari', 'Calendar', 'Photos', 'Camera', 'Mail', 'App Store', 'Widgets',
        'Files', 'Watch', 'Contacts', 'Preview', 'Utilities', 'Unwrap', 'Sample UIKit', 'Input Probe']
        .filter((text) => labels.some((point) => point.text.toLowerCase() === text.toLowerCase())).length >= 2)
      passed.push('home')
    }

    stage = 'install and launch'
    const runtime = osVersion?.match(/\b(\d+)\./)?.[1]
    assert(runtime || target.posture, `Cannot determine the iOS runtime of ${name}`)
    const buildId = runtime && Number(runtime) < 27 ? builds.legacy : builds.modern
    await client.installApp(session, buildId)
    // Both Unwrap fixtures use this default for the delayed first-launch tour.
    await client.launchApp(session, buildId, {
      arguments: { AppleLanguages: ['en'], AppleLocale: 'en_US', ShownFirstRun: true },
    })

    stage = 'tap'
    const dismissButton = (labels: Label[]) => label(labels, /^(close|later|not now)$/i)
    const learnRows = (labels: Label[]) => glossaryButton(labels)
      && label(labels, /variables|simple types|arrays|complex types/i, (point) => point.y > .15 && point.y < .77)
    const learnTab = (labels: Label[]) => label(labels, /^learn$/i, footer)
    const homeTitle = (labels: Label[]) => label(labels, /^home(?:\s|$)/i, header)
    const navigation = (labels: Label[]) => learnRows(labels) || learnTab(labels) || homeTitle(labels)
    async function tapLearn(labels: Label[]) {
      const visible = learnTab(labels)
      if (visible) { await tapAt(visible, -.022); return }
      if (runtime === '18') {
        // The legacy fixture uses a five-item UIKit tab bar. OCR can miss the gray captions.
        await tapAt({ text: 'Learn (legacy tab bar)', x: .30, y: .927 })
        return
      }
      if (target.posture === 'unfolded') {
        // On the inner panel this fixture shows the icon-only rail on the right edge.
        await tapAt({ text: 'Learn (inner display rail)', x: .949, y: .699 })
        return
      }
      // The Duo can arrange its tabs as an icon-only rail. Read its accessible target instead.
      const tree = await client.queryUITreeWithTurn(session, AbortSignal.timeout(12_000))
      const tab = tree.elements.find(({ label, enabled, frame }) => /^learn$/i.test(label) && enabled && frame.width > 0 && frame.height > 0)
      assert(tab, 'Learn is missing from the screen and accessibility tree')
      const { x, y, width, height } = tab.frame
      console.log('TAP Learn (accessibility)')
      await client.tap(session, ...toFramePoint(tree.interfaceTurn, [x + width / 2, y + height / 2]))
    }
    let before = await screen((labels) => dismissButton(labels) || (navigation(labels) && !learnRows(labels)))
    let tappedLearn = false
    for (let transition = 0; transition < 5; transition++) {
      const dismiss = dismissButton(before)
      if (dismiss) {
        await tapAt(dismiss)
        before = await screen((labels) => !dismissButton(labels) && navigation(labels))
        continue
      }
      if (learnRows(before)) break
      await tapLearn(before)
      tappedLearn = true
      before = await screen((labels) => dismissButton(labels) || learnRows(labels))
    }
    assert(tappedLearn && !dismissButton(before) && learnRows(before), 'The Learn tap did not open the section list')
    passed.push('tap')

    stage = 'drag'
    const rows = (labels: Label[]) => labels.filter(({ y }) => y > .22 && y < .77).map(({ text }) => text.toLowerCase())
    const initialRows = new Set(rows(before))
    const listX = target.posture === 'unfolded' ? .20 : .49
    await client.swipe(session, toFramePoint(turn, [listX, .72]), toFramePoint(turn, [listX, .30]), 500, 100)
    let dragError: string | undefined
    let scrolled: Label[] | undefined
    try {
      scrolled = await screen((labels) => rows(labels)
        .filter((text) => !initialRows.has(text) && /operators|conditions|loop|closures|sets|tuples|dictionar|functions|optional|summary/i.test(text)).length >= 2)
      passed.push('drag')
    } catch (error) {
      dragError = String(error)
    }

    stage = 'open glossary'
    if (!scrolled || !glossaryButton(scrolled)) {
      // On Duo the navigation bar itself scrolls out of view.
      await client.swipe(session, toFramePoint(turn, [listX, .30]), toFramePoint(turn, [listX, .80]), 500, 100)
    }
    const after = await screen((labels) => glossaryButton(labels))
    const glossary = glossaryButton(after)
    assert(glossary, 'The Learn list has no Glossary button')
    await tapAt(glossary)
    const searchScreen = await screen((labels) => search(labels))
    const field = search(searchScreen)
    assert(field, 'Glossary did not expose Search')
    await tapAt(field)

    stage = 'keyboard'
    for (const character of 'optional') {
      await client.pressKey(session, `Key${character.toUpperCase()}`)
      await delay(225)
    }
    await screen((labels) => label(labels, /^(?:[qo]\.?\s+)?optional(?:\s+x)?$/i, (point) => point.y < .22)
      && label(labels, /implicitly unwrapped optional|optional chaining|unwrapping optionals/i))
    passed.push('keyboard')

    await home()
    if (dragError) return { ...target, name, osVersion, passed, failedAt: 'drag', error: dragError }
    return { ...target, name, osVersion, passed }
  } catch (error) {
    const failedAt = stage
    let homeError: string | undefined
    if (home && failedAt !== 'home' && failedAt !== 'install and launch') {
      try { await home() } catch (failure) { homeError = String(failure) }
    }
    return { ...target, name, osVersion, passed, failedAt, error: String(error), homeError }
  } finally {
    try { if (sessionId) client.leaveSession(sessionId) } catch { /* the relay already closed it */ }
    client.disconnect()
  }
}

await mkdir(process.env.TAPFLOW_DATA_DIR, { recursive: true })
initDb(join(process.env.TAPFLOW_DATA_DIR, 'tapflow.db'))
const relay = new RelayServer({ port: 0, uploadsDir: join(process.env.TAPFLOW_DATA_DIR, 'uploads'), idleTimeoutMs: 120_000 })
// The relay normally listens on the LAN as well. This test fixture exposes only loopback.
const server = (relay as unknown as { httpServer: Server }).httpServer
const listen = server.listen.bind(server)
server.listen = ((options: import('node:net').ListenOptions, callback: () => void) =>
  listen({ ...options, host: '127.0.0.1', ipv6Only: false }, callback)) as typeof server.listen
const ios = new IOSAgent({ fps: 8 })
const results: Awaited<ReturnType<typeof checkDevice>>[] = []
const resultFile = join(output, 'results.json')
const revision = (await execFile('git', ['rev-parse', 'HEAD'], { timeout: 5_000 })).stdout.trim()
const zipHash = async (file: string) => {
  const hash = createHash('sha256')
  for await (const bytes of (await openAsBlob(resolve(file))).stream()) hash.update(bytes)
  return hash.digest('hex')
}
const fixtures = {
  legacy: await zipHash(values.legacy),
  modern: await zipHash(values.modern),
}
try {
  await relay.start()
  const address = relay.address()
  assert(address && typeof address === 'object' && address.address === '127.0.0.1')
  const http = `http://127.0.0.1:${address.port}`
  const ws = `ws://127.0.0.1:${address.port}`
  const response = await fetch(`${http}/api/v1/auth/init`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ email: 'unwrap-matrix@example.test', password: randomUUID() }),
  })
  assert.equal(response.status, 201, 'Could not initialize the isolated test relay')
  const token = `tflw_pat_${randomUUID().replaceAll('-', '')}`
  getDb().prepare('INSERT INTO personal_access_tokens (user_id, name, token_hash, scope) SELECT id, ?, ?, ? FROM users').run(
    'unwrap-matrix', createHash('sha256').update(token).digest('hex'), 'view,builds:write',
  )
  const headers = { Authorization: `Bearer ${token}` }
  const builds = { legacy: await upload(http, headers, values.legacy), modern: await upload(http, headers, values.modern) }
  await ios.connect(ws)
  for (const target of targets) {
    console.log('START', target)
    const result = await checkDevice(ws, token, target, builds)
    results.push(result)
    console.log(JSON.stringify(result))
    await writeFile(resultFile, `${JSON.stringify({ revision, fixtures, targets, results }, null, 2)}\n`)
  }
} finally {
  ios.disconnect()
  await relay.stop()
  closeDb()
}
console.log(`Results: ${resultFile}`)
if (results.length !== targets.length || results.some((result) => 'error' in result)) process.exitCode = 1
