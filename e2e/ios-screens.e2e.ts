import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'

const run = promisify(execFile)
const simctl = (...args: string[]) => run('/usr/bin/xcrun', ['simctl', ...args], { timeout: 120_000, maxBuffer: 16_777_216 })
/** A runtime's first boot migrates its data and can take minutes. */
const simctlSlow = (...args: string[]) => run('/usr/bin/xcrun', ['simctl', ...args], { timeout: 600_000, maxBuffer: 16_777_216 })
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

async function captureFirstRows(udid: string, token: string, shot: string, reader: string, started: number) {
  const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
  const gate = join(container, 'tmp', `inbox-${token}`)
  const titles = ['核对发布清单', '检查缓存读取', '整理接口说明']
  const ready = await vi.waitFor(() => stat(gate + '.ready'), { timeout: 15_000 })
  const frame = join(container, 'tmp', `visible-${token}.png`)
  for (const phase of ['first', 'flat', 'grouped'] as const) {
    const grouped = phase === 'grouped'
    if (grouped) await writeFile(gate, '')
    let capturedByMs = 0
    let capturedAfterMetadataByMs = 0
    const deadline = performance.now() + 30_000
    while (true) {
      await simctl('io', udid, 'screenshot', frame)
      capturedByMs = Math.round(performance.now() - started)
      capturedAfterMetadataByMs = Math.max(0, Math.round(Date.now() - ready.mtimeMs))
      const positions: unknown = JSON.parse(
        (await run(reader, [frame, ...(phase === 'first' ? [] : ['--settled']), ...titles, '先显示会话'])).stdout,
      )
      if (!positions || typeof positions !== 'object') throw new Error('Missing screenshot text positions')
      const [lead, member, ordinary, waiting] = [...titles, '先显示会话'].map(title => {
        const values: unknown = Reflect.get(positions, title)
        if (!Array.isArray(values) || !values.every((value): value is number => typeof value === 'number'))
          throw new Error('Missing fixture row positions')
        return values
      })
      if (waiting?.length) throw new Error('The team lookup hides the first project rows')
      if (lead?.length === 1 && member?.length === 1 && ordinary?.length === 1 && Math.abs(ordinary[0]! - lead[0]!) < 0.015) {
        const indent = member[0]! - lead[0]!
        if (grouped ? indent > 0.015 : Math.abs(indent) < 0.015) break
      }
      if (performance.now() >= deadline) throw new Error(`Expected ${grouped ? 'grouped' : 'flat'} rows, saw ${JSON.stringify(positions)}`)
      await pause(250)
    }
    await copyFile(frame, phase === 'flat' ? shot : shot.replace('.png', `-${phase}.png`))
    if (phase === 'first')
      await writeFile(
        shot.replace('.png', '-timing.json'),
        JSON.stringify({ firstRowsVisibleByMs: capturedByMs, afterMetadataReadyByMs: capturedAfterMetadataByMs }),
      )
  }
}

/** Release revalidation and the second page only after the Simulator has actually shown each preceding state. */
async function captureConversationFill(udid: string, token: string, shot: string, reader: string, failing: boolean) {
  const prompt = '再检查一次缓存读取'
  const reply = '最新结果已确认'
  const loading = '正在加载'
  const updating = '正在更新'
  const retry = '重试'
  const failed = '加载失败'
  const earlier = '更早'
  const labels = [prompt, reply, loading, updating, retry, failed, earlier, '消息']
  let latestY: number | undefined
  const capture = async (path: string, visible: string[], hidden: string[]) => {
    await vi.waitFor(
      async () => {
        await simctl('io', udid, 'screenshot', path)
        const flags = visible.includes(updating) ? ['--vertical', '--settled'] : ['--vertical']
        const rows = JSON.parse((await run(reader, [path, ...flags, ...labels])).stdout) as Record<string, number[]>
        for (const word of [...visible, reply]) expect(rows[word], word).toHaveLength(1)
        for (const word of hidden) expect(rows[word], word).toHaveLength(0)
        for (const word of visible) expect(rows[word]![0], word).toBeLessThan(rows[reply]![0]!)
        // Vision sometimes misreads 的 beside the spinner. Check the action and subject on the same line.
        if (visible.includes(earlier)) {
          for (const word of visible) expect(Math.abs(rows[word]![0]! - rows[earlier]![0]!), word).toBeLessThan(0.01)
        }
        const y = rows[reply]![0]!
        if (visible.includes(prompt)) {
          expect(y, 'A filled page follows the latest reply').toBeGreaterThan(0.5)
          return
        }
        expect(rows[visible[0]!]![0]!, 'History status sits just below the toolbar').toBeLessThan(0.25)
        expect(y, 'Short content starts near the top, without a blank or skeleton above it').toBeLessThan(0.45)
        latestY ??= y
        expect(Math.abs(latestY - y), 'Changing the history status keeps the reply in place').toBeLessThan(0.025)
      },
      { timeout: 20_000, interval: 500 },
    )
  }
  const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
  const gate = join(container, 'tmp', `fill-${token}`)
  if (!failing) {
    await capture(shot.replace('.png', '-cached.png'), [updating], [loading, retry, prompt])
    await writeFile(gate + '.cached', '')
  }
  await capture(shot.replace('.png', '-loading.png'), [loading, earlier, '消息'], [updating, retry, prompt])
  await writeFile(gate + '.loading', '')
  if (failing) await capture(shot, [earlier, '消息', failed, retry], [loading, prompt])
  else await capture(shot, [prompt], [earlier, retry])
}

/** Count the code surface in the actual Simulator screenshot; a detached text view cannot verify what the user saw. */
async function expectCodeSurface(png: string, scratch: string, proof: unknown, theme: string) {
  const palettes = proof && typeof proof === 'object' && 'surfaceRGB' in proof ? proof.surfaceRGB : undefined
  const rgb: unknown = palettes && typeof palettes === 'object' ? Reflect.get(palettes, theme) : undefined
  if (!Array.isArray(rgb) || rgb.length !== 3 || !rgb.every(Number.isInteger)) throw new Error('Missing code surface colour')
  const bmp = join(scratch, 'markdown-prose.bmp')
  await run('/usr/bin/sips', ['-Z', '640', '-s', 'format', 'bmp', png, '--out', bmp])
  const bitmap = await readFile(bmp)
  expect(bitmap.toString('ascii', 0, 2)).toBe('BM')
  const width = bitmap.readInt32LE(18),
    height = Math.abs(bitmap.readInt32LE(22)),
    bytes = bitmap.readUInt16LE(28) / 8
  expect([3, 4]).toContain(bytes)
  const stride = Math.ceil((width * bytes) / 4) * 4,
    offset = bitmap.readUInt32LE(10)
  let pixels = 0
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = offset + y * stride + x * bytes
      if (rgb.every((channel, index) => Math.abs(channel - bitmap[at + 2 - index]) <= 1)) pixels += 1
    }
  expect(pixels).toBeGreaterThan(width * height * 0.002)
}

const WORK_DECISION_WORDS = new Map<string, { summary: string; action: string; additional?: string; absent?: string[]; wrapping?: string }>(
  [
    ['work-waiting', { summary: '文件列表如何打开', action: '去回答' }],
    ['work-waiting-large', { summary: '请决定', wrapping: '位置', action: '去回答' }],
    ['work-waiting-multiple', { summary: '文件列表如何打开', action: '去回答', additional: '个问题' }],
    ['work-waiting-read-only', { summary: '文件列表如何打开', action: '查看问题', additional: '回答需要运行权限' }],
    ['work-waiting-settled', { summary: '这项请求已变化', action: '查看原回合', absent: ['文件列表如何打开'] }],
    ['work-approval-waiting', { summary: '新增文件选择器', action: '查看审批' }],
  ],
)

/**
 * The Code list and a conversation again at accessibility text sizes, named `type-<size>-<scene>`. The size is passed as
 * the system's own launch argument, so UIKit-drawn text (bubbles, replies) follows as SwiftUI does, and the device keeps
 * its setting.
 */
const TYPE_SIZES: Record<string, string> = { a1: 'UICTContentSizeCategoryAccessibilityM', a3: 'UICTContentSizeCategoryAccessibilityXL' }
const LARGE_TYPE_SCENES = ['inbox-pinned', 'conversation-held-choices', 'approval-more', 'approval-note', 'work-question'].flatMap(scene =>
  Object.keys(TYPE_SIZES).map(size => `type-${size}-${scene}`),
)
/** Words each large-type scene must still show once, whole: labels that clip or truncate are not read back. */
const LARGE_TYPE_WORDS: Record<string, string[]> = {
  'inbox-pinned': ['等你处理', '置顶'],
  'conversation-held-choices': ['gpt-5.5-mini'],
  'approval-more': ['需要你允许', '拒绝'],
  'approval-note': ['拒绝说明', '拒绝并发送'],
  'work-question': ['想问你'],
}
const typeScene = (scene: string) => /^type-(a\d)-(.+)$/.exec(scene)

/** Scenes of the LatchScreens target (`native/ios/Screens/ScreensStage.swift`), chosen by a launch argument. */
const SCENES = [
  'code',
  'inbox-first-rows',
  'project-list-pinned',
  'project-list-empty',
  'project-desk',
  'project-desk-tasks',
  'project-desk-empty',
  'project-desk-roles',
  'project-desk-offline',
  'project-desk-proposal',
  'project-desk-dispatch',
  'project-desk-pending',
  'project-desk-pending-review',
  'project-desk-unavailable',
  'project-desk-running',
  'project-desk-reading',
  'project-desk-result',
  'project-start',
  'inbox-attention',
  'inbox-attention-large',
  'inbox-attention-dot',
  'inbox-notifications',
  'inbox-notifications-urgent',
  'notification-center',
  'inbox-pinned',
  'inbox-pinned-collapsed',
  'inbox-reconnecting',
  'inbox-offline-paths',
  'workspace',
  'workspace-offline',
  'session-team',
  'team-results',
  'team-graph',
  'harness-accounts',
  'usage-empty',
  'usage-quota',
  'usage-spend',
  'question-reminder',
  'completion-reminder',
  'push-approval',
  'conversation',
  'conversation-steps',
  'conversation-steps-open',
  'conversation-outputs',
  'conversation-outputs-open',
  'conversation-patch',
  'dictation-listening',
  'dictation-draft',
  'dictation-running',
  'conversation-sending',
  'code-side-question',
  'code-side-question-diff',
  'code-side-question-diff-selected',
  'code-side-question-diff-inline',
  'code-side-question-log',
  'code-side-question-mention',
  'code-side-question-handoff',
  'code-side-question-handoff-empty',
  'reply-quote-draft',
  'terminal-draft',
  'recovering-chat',
  'offline-draft',
  'markdown',
  'markdown-code',
  'markdown-prose',
  'markdown-dense',
  'markdown-diagram',
  'pictures',
  'window-teardown',
  'conversation-limited',
  'conversation-reading',
  'conversation-loading',
  'conversation-reopen',
  'conversation-reopen-history',
  'conversation-reopen-updates',
  'conversation-fill',
  'conversation-fill-retry',
  'conversation-window',
  'conversation-window-earlier',
  'conversation-window-retry',
  'conversation-clipped',
  'conversation-clipped-full',
  'conversation-reference',
  'conversation-find',
  'conversation-find-start',
  'conversation-find-none',
  'project-files',
  'conversation-actions',
  'conversation-held-choices',
  'subagents',
  'subagent-conversation',
  'subagent-running',
  'subagent-missing',
  'long-user-message',
  'steer',
  'prompt-queue',
  'prompt-queue-paused',
  'prompt-queue-failed',
  'prompt-queue-unknown',
  'prompt-queue-updated',
  'prompt-queue-finished',
  'goal',
  'goal-details',
  'goal-paused',
  'goal-blocked',
  'goal-limited',
  'goal-complete',
  'goal-queue',
  'turn-limit',
  'turn-timed',
  'turn-cut-off',
  'background-one',
  'background-many',
  'background-list',
  'stop-now',
  'queue-interrupt',
  'steer-notes',
  'question-limits',
  'question-email',
  'question-date',
  'option-headings',
  'tool-pictures',
  'slash-many',
  'slash-skills',
  'checklist-long',
  'agent-batch-review',
  'agent-batch-active',
  'agent-batch-result',
  'clearing',
  'approval-more',
  'approval-note',
  'approval-hidden',
  'fork',
  'rename',
  'delete',
  'archived',
  'notice-failure',
  'notice-warning',
  'notice-undo',
  'conversation-pending-write',
  'attachments-tray',
  'attach-upload-message',
  'attach-upload-new',
  'attach-upload-topic',
  'attach-upload-prepare',
  'attach-upload-queue',
  'attach-keyboard-dismiss',
  'prompt-inflight',
  'conversation-offline',
  'state-error',
  'state-empty',
  'conversation-locked',
  'conversation-locked-offline',
  'conversation-unreadable',
  'code-status',
  'search',
  'agents',
  'agents-lark-inbox',
  'agents-loading',
  'agents-faces',
  'agents-locked',
  'agents-closed',
  'agents-empty',
  'agents-failed',
  'agent-chat',
  'agent-room',
  'agent-home',
  'agent-history-sources',
  'agent-new',
  'agent-mentions',
  'agent-consultation',
  'agent-consultation-long',
  'agent-consultation-person',
  'agent-consultation-approval',
  'agent-consultation-failed',
  'agent-source-reply',
  'agent-lark-markdown',
  'agent-delegated',
  'agent-delegated-chat',
  'agent-delegated-open',
  'agent-project',
  'agent-project-agents-home',
  'agent-project-selected',
  'agent-project-selected-assistant',
  'agent-project-empty',
  'agent-project-sources',
  'agent-project-open',
  'agent-project-return',
  'agent-project-ask',
  'agent-project-page',
  'agent-project-marked',
  'agent-consent',
  'agent-auto-team',
  'agent-create',
  'agent-work-computer',
  'agent-waiting',
  'agent-unavailable',
  'agent-profile',
  'agent-permission',
  'agent-memory',
  'agent-schedules',
  'agent-computer',
  'agent-results',
  'agent-activity',
  'agent-library',
  'general',
  'apps',
  'apps-single',
  'app-page',
  'pairing',
  'pairing-denied',
  'pairing-unavailable',
  'pairing-compare',
  'review-list',
  'review-conversation',
  'agent-review-conversation',
  'updating',
  'review',
  'review-locked',
  'review-read-only',
  'work-list',
  'work-list-offline',
  'work-waiting',
  'work-waiting-large',
  'work-waiting-multiple',
  'work-waiting-read-only',
  'work-waiting-settled',
  'work-approval-waiting',
  'work-question',
  'work-approval',
  'work-read-only',
  'work-empty',
  'work-running',
  'work-failed',
  'work-unknown',
  'work-offline',
  'work-locked',
  'work-reply',
  'work-evidence',
  'work-pr',
  'work-log',
  'work-commit',
  'work-review',
  'work-review-conversation',
  'commit',
  'commit-hook',
  'commit-unknown',
  'handoff',
  'returned',
  'history-entry',
  'history-locked',
  'history-list',
  'history-preview',
  'history-rebuild',
  'history-unknown',
  'history-busy',
  'history-imported',
  'history-seed',
  'history-lost',
  'history-recovery',
  'brands',
  'harness-menu',
  'account-models',
  'account-thinking',
  'start-empty',
  'start-ready',
  'start-permission',
  'start-models',
  'start-headings',
  'about',
  'licenses',
  'computers',
  'computers-settings',
  'host-connection-options',
  'attach',
  'attach-unavailable',
  'attach-held',
  'attach-new',
  'attach-topic',
  'attach-sent',
  ...LARGE_TYPE_SCENES,
]
/** The centred states: the title first, then what else each must show once. */
const STATE_WORDS: Record<string, string[]> = {
  'conversation-locked': ['内容已锁定'],
  'conversation-unreadable': ['没能读取这个会话', '重试'],
  'agents-closed': ['Agent已锁定', '查看'],
  'agents-empty': ['还没有Agent', '新建Agent'],
  'agents-failed': ['没能读取Agent', '重试'],
  'conversation-find-none': ['没有匹配'],
  'pairing-denied': ['需要相机', '打开设置'],
  'state-empty': ['还没有会话', '新会话'],
}

/** What a Harness's scene is for but shows only after its page: a list over the keyboard, a sheet that rises. */
const HARNESS_WORDS: Record<string, { ink: string[]; grey: string[] }> = {
  'slash-many': { ink: ['compact', 'deploy'], grey: ['压缩上下文', '发布到测试环境'] },
  'slash-skills': { ink: ['audit', 'notes'], grey: ['核对提交记录', '读取项目说明'] },
  'start-headings': { ink: ['Claude Haiku', 'Qwen3 Coder'], grey: ['Anthropic', '本地模型'] },
}

/** Performance measurements are opt-in via `LATCH_IOS_SCENES`. */
const BENCH_SCENES = ['stream-bench', 'stream-bench-side', 'stream-bench-long', 'stream-bench-tools', 'scroll-bench', 'review-large']
/** A narrow and a wide iPhone, and an iPad; the first device type of each list that this Xcode has. */
const DEVICES = [
  { name: 'iphone-narrow', types: ['iPhone-16e', 'iPhone-17e', 'iPhone-16'] },
  { name: 'iphone-wide', types: ['iPhone-17-Pro-Max', 'iPhone-16-Pro-Max', 'iPhone-16-Plus'] },
  { name: 'ipad', types: ['iPad-Pro-11-inch-M5-12GB', 'iPad-Pro-11-inch-M4-8GB', 'iPad-Air-11-inch-M3'] },
]

/**
 * `LATCH_IOS_SCREENS_DEVICE=<udid>`: run on that existing simulator alone, which the test boots when it is not running
 * and never creates, shuts down, erases or deletes; its light or dark appearance is put back at the end.
 */
const DEVICE = process.env.LATCH_IOS_SCREENS_DEVICE
const KEEP_RUNNING = process.env.LATCH_IOS_SCREENS_KEEP_RUNNING === '1'
type Listed = { devices: Record<string, Array<{ name: string; udid: string; state?: string; deviceTypeIdentifier?: string }>> }

/**
 * Opt-in (`LATCH_IOS_SCREENS=1`, macOS with an iOS Simulator runtime): builds the separate LatchScreens target, whose
 * canned scenes never enter the Latch product (`ios-app.e2e.ts` checks the product), then screenshots each scene light
 * and dark on simulators this test creates and deletes. No Host, key or secret is involved. Screenshots go to
 * `LATCH_IOS_SCREENS_DIR`, or `test-results/ios-screens/`; `LATCH_IOS_SCENES` (comma-separated prefixes) keeps only the
 * scenes a change touches.
 */
it.skipIf(process.platform !== 'darwin' || process.env.LATCH_IOS_SCREENS !== '1')(
  'screenshots the App’s scenes from the LatchScreens target on simulators of its own',
  async context => {
    const runtimes = JSON.parse((await simctl('list', 'runtimes', '-j')).stdout) as {
      runtimes: Array<{ identifier: string; version?: string; isAvailable?: boolean; supportedDeviceTypes?: Array<{ identifier: string }> }>
    }
    // A runtime may be for one device alone (iOS 27.2's iPhone Duo build), so it is chosen by what it can run: the newest
    // that has a type from each list, never simply the last one listed.
    const typeId = (name: string) => `com.apple.CoreSimulator.SimDeviceType.${name}`
    const newer = (a: string, b: string) => b.localeCompare(a, undefined, { numeric: true })
    const runtime = runtimes.runtimes
      .filter(item => item.isAvailable && item.identifier.includes('iOS'))
      .filter(item => {
        const supported = new Set((item.supportedDeviceTypes ?? []).map(type => type.identifier))
        return DEVICES.every(device => device.types.some(name => supported.has(typeId(name))))
      })
      .toSorted((a, b) => newer(a.version ?? '', b.version ?? ''))[0]
    if (!runtime && !DEVICE) {
      context.skip('No installed iOS Simulator runtime supports a narrow iPhone, a wide iPhone and an iPad from the lists')
      return
    }
    const supported = new Set((runtime?.supportedDeviceTypes ?? []).map(type => type.identifier))
    const prefixes = (process.env.LATCH_IOS_SCENES ?? '').split(',').filter(Boolean)
    const chosen = prefixes.length
      ? [...SCENES, ...BENCH_SCENES].filter(scene => prefixes.some(prefix => scene.startsWith(prefix)))
      : SCENES
    const types = JSON.parse((await simctl('list', 'devicetypes', '-j')).stdout) as { devicetypes: Array<{ identifier: string }> }
    const known = new Set(types.devicetypes.map(item => item.identifier))
    const output = resolve(process.env.LATCH_IOS_SCREENS_DIR ?? 'test-results/ios-screens')
    await mkdir(output, { recursive: true })
    // A caller can share its private incremental build with the product build and owns cleanup in that case.
    const buildCache = process.env.LATCH_IOS_SCREENS_DERIVED_DATA
    const scratch = await mkdtemp(join(tmpdir(), 'latch-ios-screens-'))
    const derived = buildCache ? resolve(buildCache) : join(scratch, 'build')
    const created: string[] = []
    let borrowed: { udid: string; appearance: string } | undefined
    try {
      await run(
        '/usr/bin/xcodebuild',
        [
          '-project',
          'native/ios/Latch.xcodeproj',
          '-scheme',
          'LatchScreens',
          '-configuration',
          'Debug',
          '-sdk',
          'iphonesimulator',
          '-destination',
          'generic/platform=iOS Simulator',
          '-derivedDataPath',
          derived,
          '-clonedSourcePackagesDirPath',
          'native/ios/.build/xcode-packages',
          '-disableAutomaticPackageResolution',
          '-onlyUsePackageVersionsFromResolvedFile',
          ...(buildCache ? ['-jobs', '2', 'OTHER_SWIFT_FLAGS=$(inherited) -j2'] : []),
          'CODE_SIGNING_ALLOWED=NO',
          'ARCHS=arm64',
          'ONLY_ACTIVE_ARCH=YES',
          'build',
        ],
        { timeout: 300_000, maxBuffer: 16_777_216 },
      )
      const textReader = join(scratch, 'read-screen-text')
      const candidate = join(scratch, 'candidate-screen.png')
      await run('/usr/bin/xcrun', ['swiftc', 'native/ios/Tools/InboxScreenshotRows.swift', '-o', textReader])
      // Vision can miss a word that is plainly drawn and read it from the same picture reversed: either reading counts.
      const readEither = async (file: string, words: string[], ...flags: string[]) => {
        const recognize = async (...extra: string[]): Promise<Record<string, number[]>> =>
          JSON.parse((await run(textReader, [file, ...flags, ...extra, ...words])).stdout)
        const plain = await recognize()
        if (words.every(word => plain[word]?.length)) return plain
        const inverted = await recognize('--invert')
        return Object.fromEntries(words.map(word => [word, plain[word]?.length ? plain[word] : inverted[word]]))
      }
      const captureReadableFrame = async (udid: string, scene: string, theme: string) => {
        await simctl('io', udid, 'screenshot', candidate)
        const readable: unknown = JSON.parse((await run(textReader, [candidate, '--readable-frame'])).stdout)
        expect(readable, `${scene} ${theme} has readable content in the body`).toBe(true)
      }
      const application = join(derived, 'Build/Products/Debug-iphonesimulator/LatchScreens.app')
      // The marker the product check looks for is really in this target, so its absence there means something.
      const libraries = (await readdir(application)).filter(name => name.endsWith('.dylib'))
      const product = Buffer.concat(
        await Promise.all(
          [join(application, 'LatchScreens'), ...libraries.map(name => join(application, name))].map(file => readFile(file)),
        ),
      )
      expect(product.includes(Buffer.from('LatchScreens fixture state'))).toBe(true)
      const given = DEVICE
        ? Object.values((JSON.parse((await simctl('list', 'devices', '-j')).stdout) as Listed).devices)
            .flat()
            .find(item => item.udid === DEVICE)
        : undefined
      if (DEVICE && !given) throw new Error('LATCH_IOS_SCREENS_DEVICE names no simulator on this Mac')
      if (KEEP_RUNNING && !given) throw new Error('Keeping the fixture app open requires an explicit screenshot device')
      const targets = given ? [{ name: given.deviceTypeIdentifier?.includes('iPad') ? 'ipad' : 'iphone', types: [] as string[] }] : DEVICES
      let used = 0
      for (const device of targets) {
        let udid: string
        if (given) {
          udid = given.udid
          if (given.state !== 'Booted') await simctlSlow('boot', udid)
        } else {
          const type = device.types.map(typeId).find(id => known.has(id) && supported.has(id))
          if (!type || !runtime) continue
          udid = (await simctl('create', `latch-screens-${device.name}-${Date.now()}`, type, runtime.identifier)).stdout.trim()
          created.push(udid)
          await simctlSlow('boot', udid)
        }
        used += 1
        await simctlSlow('bootstatus', udid, '-b')
        // A newly created runtime can still be migrating LaunchServices when bootstatus returns.
        await (given ? simctl : simctlSlow)('install', udid, application)
        await simctl('privacy', udid, 'grant', 'camera', 'codes.latch.ios.screens').catch(() => {})
        if (given) borrowed = { udid, appearance: (await simctl('ui', udid, 'appearance')).stdout.trim() }
        // A fresh install's first launch is slow, so the first scene would be shot blank.
        await simctl('launch', '--terminate-running-process', udid, 'codes.latch.ios.screens', '-LatchScene', chosen[0] ?? 'code')
        await pause(6000)
        for (const theme of ['light', 'dark']) {
          await simctl('ui', udid, 'appearance', theme)
          for (const scene of chosen) {
            const decision = WORK_DECISION_WORDS.get(scene)
            const probe = scene === 'markdown-prose' || scene === 'markdown-dense' ? randomUUID() : undefined
            const quoteProbe = scene === 'reply-quote-draft' || scene === 'terminal-draft' ? randomUUID() : undefined
            const inboxProbe = scene === 'inbox-first-rows' ? randomUUID() : undefined
            const fillProbe = scene === 'conversation-fill' || scene === 'conversation-fill-retry' ? randomUUID() : undefined
            const renderProbe = scene.startsWith('stream-bench') ? randomUUID() : undefined
            const scrollProbe = scene === 'scroll-bench' ? randomUUID() : undefined
            const projectReading = scene === 'project-desk-reading' ? randomUUID() : undefined
            const uploadProbe = scene.startsWith('attach-upload-')
            const queueTransition = scene === 'prompt-queue-updated' || scene === 'prompt-queue-finished'
            const queueProbe = scene === 'prompt-queue' || scene === 'prompt-queue-paused' || queueTransition
            const composerProbe =
              uploadProbe || queueProbe || ['steer', 'attachments-tray', 'attach-keyboard-dismiss', 'prompt-inflight'].includes(scene)
                ? randomUUID()
                : undefined
            const reviewProbe = scene === 'review-large' ? randomUUID() : undefined
            const windowProbe = scene === 'window-teardown' ? randomUUID() : undefined
            const started = performance.now()
            await simctl(
              'launch',
              '--terminate-running-process',
              udid,
              'codes.latch.ios.screens',
              '-LatchScene',
              typeScene(scene)?.[2] ?? scene,
              ...(typeScene(scene) ? ['-UIPreferredContentSizeCategoryName', TYPE_SIZES[typeScene(scene)![1]!]!] : []),
              ...(probe ? ['-LatchMarkdownProbe', probe] : []),
              ...(quoteProbe ? ['-LatchReplyQuoteProbe', quoteProbe] : []),
              ...(inboxProbe ? ['-LatchInboxProbe', inboxProbe] : []),
              ...(fillProbe ? ['-LatchFillProbe', fillProbe] : []),
              ...(renderProbe ? ['-LatchRenderProbe', renderProbe] : []),
              ...(scrollProbe ? ['-LatchScrollBench', scrollProbe] : []),
              ...(projectReading ? ['-LatchScrollBench', projectReading] : []),
              ...(composerProbe ? ['-LatchComposerProbe', composerProbe] : []),
              // The same build without pacing, for a before-and-after of how evenly the reply appears.
              ...(renderProbe && process.env.LATCH_IOS_REVEAL_OFF === '1' ? ['-LatchRevealOff', '1'] : []),
              ...(reviewProbe ? ['-LatchReviewProbe', reviewProbe] : []),
              ...(windowProbe ? ['-LatchWindowProbe', windowProbe] : []),
            )
            const shot = join(output, `${scene}--${theme}--${device.name}.png`)
            // Vision can merge a short amber or red status with its two icons on the wider canvas.
            const queueStatusRows = async (file: string, word: string): Promise<number[]> => {
              const read = async (...flags: string[]) => {
                const labels = JSON.parse((await run(textReader, [file, '--vertical', ...flags, word])).stdout) as Record<string, number[]>
                return labels[word]!
              }
              const reversed = await read('--invert')
              if (reversed.length || device.name !== 'ipad') return reversed
              const cropped = await read('--queue-status')
              return cropped.length ? cropped : read('--queue-status', '--invert')
            }
            const queueActionRows = async (file: string, word: string): Promise<number[]> => {
              const crop = device.name === 'ipad' ? ['--queue-actions', '--tablet'] : ['--queue-actions']
              const read = async (...flags: string[]) => {
                const args = [file, '--settled', '--vertical', ...crop, ...flags, word]
                return (JSON.parse((await run(textReader, args)).stdout) as Record<string, number[]>)[word]!
              }
              const rows = await read()
              return rows.length ? rows : read('--invert')
            }
            if (reviewProbe) {
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const proof = join(container, 'tmp', `review-${reviewProbe}.json`)
              await vi.waitFor(() => stat(proof), { timeout: 30_000, interval: 250 })
              await copyFile(proof, shot.replace('.png', '.json'))
              const timing = JSON.parse(await readFile(proof, 'utf8')) as Record<string, number>
              expect(timing).toMatchObject({ turnReads: 1, sessionReads: 1, readsAfterReturn: 1, keptSelection: 1 })
              expect(timing.mountedLines).toBeGreaterThan(0)
              expect(timing.mountedLines).toBeLessThan(1200)
              for (const key of ['turnMs', 'sessionMs', 'nextMs', 'previousMs']) expect(timing[key], key).toBeLessThan(2000)
            }
            if (composerProbe) {
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const proof = join(container, 'tmp', `composer-${composerProbe}.json`)
              if (queueProbe) {
                await vi.waitFor(() => Promise.any([stat(proof + '.collapsed'), stat(proof)]), { timeout: 15_000 })
                await simctl('io', udid, 'screenshot', shot.replace('.png', '-collapsed.png'))
                await writeFile(proof + '.continue', '')
                if (queueTransition) {
                  await vi.waitFor(() => stat(proof + '.before'), { timeout: 15_000 })
                  const before = shot.replace('.png', '-before.png')
                  await simctl('io', udid, 'screenshot', before)
                  await writeFile(proof + '.publish', '')
                  const original = JSON.parse((await run(textReader, [before, '--vertical', '这个入口'])).stdout) as Record<
                    string,
                    number[]
                  >
                  expect(original['这个入口']).toHaveLength(1)
                  expect(await queueActionRows(before, '引导')).toHaveLength(1)
                }
              } else if (scene === 'attach-keyboard-dismiss' || scene === 'prompt-inflight' || uploadProbe) {
                await vi.waitFor(() => Promise.any([stat(proof + '.focused'), stat(proof)]), { timeout: 15_000 })
                await simctl('io', udid, 'screenshot', shot.replace('.png', '-focused.png'))
                await writeFile(proof + '.continue', '')
              }
              await vi.waitFor(() => stat(proof), { timeout: 20_000 })
              const measured: unknown = JSON.parse(await readFile(proof, 'utf8'))
              if (scene === 'steer') {
                const positions = measured as number[][]
                expect(positions).toHaveLength(3)
                expect(positions[0]![0]).toBeGreaterThan(0)
                expect(positions[0]![2]! - positions[0]![0]!).toBeGreaterThanOrEqual(44)
                expect(positions[0]![4]).toBeGreaterThanOrEqual(44)
                expect(positions[1], 'Queue mode keeps the microphone and send target in place').toEqual(positions[0])
                expect(positions[2], 'Switching back to steering keeps both targets in place').toEqual(positions[0])
              } else if (queueProbe) {
                expect(measured).toEqual({
                  submitting: true,
                  unconfirmed: true,
                  conflict: true,
                  compact: true,
                  wholeRow: true,
                  expanded: true,
                  keptExpanded: true,
                  collapsed: true,
                  keptCollapsed: true,
                  empty: true,
                  reset: true,
                })
                const expected = scene === 'prompt-queue-paused' || scene === 'prompt-queue-finished' ? ['接下来', '已暂停'] : ['接下来']
                const hidden = ['检查粘贴', '这个入口', '核对', '引导', '上下滑动']
                const collapsed = shot.replace('.png', '-collapsed.png')
                const read = async (...flags: string[]) =>
                  JSON.parse((await run(textReader, [collapsed, '--vertical', ...flags, ...expected, ...hidden])).stdout) as Record<
                    string,
                    number[]
                  >
                const labels = await read()
                for (const word of expected) {
                  if (!labels[word]!.length)
                    labels[word] = word === '已暂停' ? await queueStatusRows(collapsed, word) : (await read('--invert'))[word]!
                  expect(labels[word], word).toHaveLength(1)
                }
                for (const word of hidden) expect(labels[word], word).toHaveLength(0)
              } else if (uploadProbe) {
                expect(measured).toEqual({
                  enabled: true,
                  reserved: true,
                  cleared: true,
                  blockedDuplicate: true,
                  editable: true,
                  recovered: true,
                  retryable: true,
                })
                const status = scene === 'attach-upload-prepare' ? '正在准备附件' : '正在上传附件'
                const imageOnly = scene === 'attach-upload-queue'
                const visible = imageOnly ? [status, '下一条草稿'] : ['请对照设计稿检查', status, '下一条草稿']
                const invert = theme === 'dark' ? ['--invert'] : []
                const rows = JSON.parse(
                  (await run(textReader, [shot.replace('.png', '-focused.png'), '--vertical', ...invert, ...visible])).stdout,
                ) as Record<string, number[]>
                for (const words of visible) expect(rows[words], words).toHaveLength(1)
                if (!imageOnly) expect(rows['请对照设计稿检查']![0]).toBeLessThan(rows[status]![0]!)
                expect(rows[status]![0]).toBeLessThan(rows['下一条草稿']![0]!)
              } else if (scene === 'prompt-inflight') {
                expect(measured).toEqual({
                  reserved: true,
                  cleared: true,
                  blockedDuplicate: true,
                  editable: true,
                  resetMode: true,
                  retainedMode: true,
                  keptNext: true,
                  settled: true,
                })
                const focused = shot.replace('.png', '-focused.png')
                const labels = ['正在排队', '下一条草稿']
                const rows = JSON.parse((await run(textReader, [focused, '--vertical', ...labels])).stdout) as Record<string, number[]>
                expect(rows['正在排队']).toHaveLength(1)
                // The queued prompt stays out of the transcript until dispatched. Only the next draft has its text.
                expect(rows['下一条草稿']).toHaveLength(1)
                expect(rows['正在排队']![0]).toBeLessThan(rows['下一条草稿']![0]!)
              } else if (scene === 'attach-keyboard-dismiss') {
                expect(measured).toEqual({
                  expandedWithKeyboard: true,
                  collapsedWithKeyboard: true,
                  transcriptRecognizesInput: true,
                  hittable: true,
                  separateControls: true,
                  dismissed: true,
                  refocused: true,
                  dismissedAgain: true,
                  keptDraft: true,
                  keptAttachment: true,
                })
              } else expect(measured).toEqual({ blockedWhilePreparing: true, ordered: true, overflowBlocked: true, pastePrepared: true })
              await copyFile(proof, shot.replace('.png', '-composer.json'))
            }
            if (inboxProbe) {
              await captureFirstRows(udid, inboxProbe, shot, textReader, started)
              continue
            }
            if (fillProbe) {
              await captureConversationFill(udid, fillProbe, shot, textReader, scene === 'conversation-fill-retry')
              continue
            }
            if (renderProbe) {
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const counts = join(container, 'tmp', `render-${renderProbe}.json`)
              await vi.waitFor(() => stat(counts), { timeout: 40_000, interval: 500 })
              const result = JSON.parse(await readFile(counts, 'utf8')) as {
                perSecond: Record<string, number>
                settle: Record<string, number>
              }
              await writeFile(shot.replace('.png', '-renders.json'), JSON.stringify(result, null, 2))
              console.info(`${scene} ${theme} ${device.name} body evaluations per second`, result.perSecond)
              if (scene === 'stream-bench-long') {
                expect(result.settle['summary.reads']).toBe(100)
                expect(result.settle['summary.scans']).toBe(1)
                expect(result.settle['summary.fresh']).toBe(1)
                expect(result.settle['final.formatted'] ?? 0).toBeGreaterThan(0)
                expect(result.settle['plain.settled'] ?? 0).toBe(0)
                expect(result.settle['reply.remounted'] ?? 0).toBe(0)
                expect(result.settle['parse.shared'] ?? 0).toBe(1)
                expect(result.settle['reply.regressed'] ?? 0).toBe(0)
              }
            }
            if (scrollProbe) {
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const report = join(container, 'tmp', `scroll-bench-${scrollProbe}.json`)
              await vi.waitFor(() => Promise.any([stat(report + '.focused'), stat(report)]), { timeout: 90_000, interval: 250 })
              await simctl('io', udid, 'screenshot', shot.replace('.png', '-tail.png'))
              await writeFile(report + '.continue', '')
              await vi.waitFor(() => stat(report), { timeout: 15_000, interval: 250 })
              await copyFile(report, shot.replace('.png', '-scroll.json'))
              const result = JSON.parse(await readFile(report, 'utf8')) as {
                initialText: boolean
                read_mid_while_streaming: { maxAnchorDriftPt: number; anchorTracked: boolean; missingFrames: number }
                prepend_while_scrolling: { anchorTracked: boolean; prependsDelta: number; finalDriftPt: number; jumpsOver4pt: number }
                prepend_while_idle: { anchorTracked: boolean; prependsDelta: number; finalDriftPt: number; jumpsOver4pt: number }
                reentry: {
                  reveal: Record<string, boolean>
                  movingPrepend: number[]
                  delayedPrepend: number[]
                  foldedVisible: boolean
                  restoredY: number
                  partialGapPt: number
                  recycledVisible: boolean
                  cacheGapPt: number
                  recycledDriftPt: number
                }
                initialContentHeight: number
                viewportHeight: number
                jump_to_latest_while_streaming: { wasAway: boolean; returnedToFollow: boolean }
                late_tail: { requests: number; recovered: boolean; paddingRecovered: boolean; historyKept: boolean }
                stale_tail_offset: {
                  overshootPt: number
                  followGapPt: number
                  visibleText: boolean
                  queueSettled: boolean
                  queueResizedViewport: boolean
                  queueExpanded: boolean
                  keptHistory: boolean
                  positions: {
                    withQueue: { gapPt: number; following: boolean }
                    readingHistory: { offsetPt: number }
                    afterCollapse: { offsetPt: number }
                    afterQueue: { offsetPt: number }
                  }
                }
              }
              expect(result.initialContentHeight).toBeGreaterThan(result.viewportHeight)
              expect(result.initialText).toBe(true)
              expect(result.read_mid_while_streaming).toMatchObject({ anchorTracked: true, missingFrames: 0 })
              expect(result.read_mid_while_streaming.maxAnchorDriftPt).toBeLessThanOrEqual(0.5)
              for (const prepend of [result.prepend_while_scrolling, result.prepend_while_idle]) {
                expect(prepend.anchorTracked).toBe(true)
                expect(prepend.jumpsOver4pt).toBe(0)
                expect(prepend.prependsDelta).toBeGreaterThan(0)
                expect(prepend.finalDriftPt).toBeLessThanOrEqual(0.5)
              }
              expect(result.reentry).toMatchObject({ foldedVisible: true, recycledVisible: true, historyRequests: 1, historyY: 48 })
              expect(result.reentry.reveal).toEqual({ lastSelection: true, shortTail: true, longTail: true, gesture: true })
              expect(result.reentry.movingPrepend).toEqual([984, 96])
              expect(result.reentry.delayedPrepend).toEqual([984, 96])
              expect(result.reentry.cacheGapPt).toBeLessThanOrEqual(0.5)
              expect(result.reentry.recycledDriftPt).toBeLessThanOrEqual(0.5)
              expect(Math.abs(result.reentry.restoredY - 35)).toBeLessThanOrEqual(0.5)
              expect(Math.abs(result.reentry.partialGapPt)).toBeLessThanOrEqual(0.5)
              expect(result.jump_to_latest_while_streaming).toMatchObject({ wasAway: true, returnedToFollow: true })
              expect(result.late_tail).toEqual({ requests: 3, recovered: true, paddingRecovered: true, historyKept: true })
              const { withQueue, readingHistory, afterCollapse, afterQueue } = result.stale_tail_offset.positions
              expect(withQueue.following).toBe(true)
              expect(Math.abs(withQueue.gapPt)).toBeLessThanOrEqual(0.5)
              expect(Math.abs(afterCollapse.offsetPt - readingHistory.offsetPt)).toBeLessThanOrEqual(0.5)
              expect(Math.abs(afterQueue.offsetPt - readingHistory.offsetPt)).toBeLessThanOrEqual(0.5)
              expect(result.stale_tail_offset.overshootPt).toBeLessThanOrEqual(0.5)
              expect(Math.abs(result.stale_tail_offset.followGapPt)).toBeLessThanOrEqual(0.5)
              expect(result.stale_tail_offset).toMatchObject({
                visibleText: true,
                queueSettled: true,
                queueResizedViewport: true,
                queueExpanded: true,
                keptHistory: true,
              })
            }
            if (windowProbe) {
              // Rows read the content window from the environment, not the model: closing it must still reach them.
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const proof = join(container, 'tmp', `window-${windowProbe}.json`)
              await vi.waitFor(() => stat(proof), { timeout: 20_000, interval: 500 })
              expect(JSON.parse(await readFile(proof, 'utf8'))).toEqual({
                pictureDrawn: true,
                replyLooked: true,
                pictureCleared: true,
                replyStopped: true,
                turnRedrawn: true,
                conversationKept: true,
              })
            }
            await pause(2500)
            if (quoteProbe) {
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const proof = join(container, 'tmp', `reply-quote-${quoteProbe}.json`)
              await vi.waitFor(() => stat(proof), { timeout: 20_000 })
              expect(JSON.parse(await readFile(proof, 'utf8'))).toEqual({
                restored: true,
                keptSource: true,
                deletedOnce: true,
                undoRestoredSource: true,
                undoRestoredText: true,
                undoRestoredAttachment: true,
                redoRemovedSource: true,
                oversizeDraftKept: true,
                shortenedDraftCanSend: true,
                mixedMounted: true,
                distinctSubmitKeys: true,
                compositionKeptSource: true,
                mixedCopy: true,
                mixedPlainEdit: true,
                mixedQuoteUndo: true,
                mixedFileUndo: true,
              })
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const words = scene === 'terminal-draft' ? ['Build', 'Done', 'Keep'] : ['Release', 'notes', 'Keep']
                  const positions = await readEither(shot, [...words, '引用原句'])
                  for (const word of words) expect(positions[word], word).toHaveLength(1)
                  expect(positions['引用原句']).toEqual([])
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'subagent-conversation') {
              const visible = ['主 Agent 委派', '主 Agent 追加', '旧请求返回时已经切换会话', '失败', '回主对话追问']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const labels = [...visible, 'file-hidden.swift']
                  // The form sheet is centred on iPad: give Vision its 620 × 740 pt region at the Simulator's 2× scale.
                  // On iPhone leave out the status bar and the home indicator, beside which it misses a grey caption.
                  const region = join(scratch, 'subagent-sheet.png')
                  const picture = await readFile(candidate)
                  const [width, height] = [picture.readUInt32BE(16), picture.readUInt32BE(20)]
                  const crop = device.name === 'ipad' ? [1480, 1240] : [Math.round(height * 0.9), width]
                  await run('/usr/bin/sips', ['-c', ...crop.map(String), candidate, '--out', region])
                  const positions = await readEither(region, labels, '--vertical')
                  expect(positions['旧请求返回时已经切换会话']![0]).toBeLessThan(positions['主 Agent 委派']![0]!)
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                  expect(positions['file-hidden.swift']).toEqual([])
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'subagent-running') {
              const visible = ['运行中', '执行中', '回主对话追问']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const region = device.name === 'ipad' ? join(scratch, 'subagent-running-sheet.png') : candidate
                  if (region !== candidate) await run('/usr/bin/sips', ['-c', '1480', '1240', candidate, '--out', region])
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse(
                    (await run(textReader, [region, '--vertical', ...invert, ...visible, 'Popper'])).stdout,
                  ) as Record<string, number[]>
                  expect(positions.Popper!.length, 'Popper').toBeGreaterThanOrEqual(1)
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'subagent-missing') {
              const visible = ['暂未读取到这条子Agent记录', '重新读取']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const region = device.name === 'ipad' ? join(scratch, 'subagent-missing-sheet.png') : candidate
                  if (region !== candidate) await run('/usr/bin/sips', ['-c', '1480', '1240', candidate, '--out', region])
                  const positions = JSON.parse((await run(textReader, [region, '--vertical', ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'long-user-message') {
              const visible = ['展开全文', '已收到完整记录']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'inbox-reconnecting') {
              const visible = ['正在重连', '重试', '正在删除']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'inbox-offline-paths') {
              const visible = ['不在线', '重试']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'host-connection-options') {
              const visible = ['连接偏好', '当前路径', '局域网直连', '可用中继', '改用中继连接']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const args = theme === 'dark' ? [candidate, '--vertical', '--invert', ...visible] : [candidate, '--vertical', ...visible]
                  const positions = JSON.parse((await run(textReader, args)).stdout) as Record<string, number[]>
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'notification-center') {
              // 「需要你处理」 is read by its start: on a light iPad the reader drops a character of the amber heading.
              const visible = ['需要你', '异常与待核对', '已完成', '全部已读', '高风险']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const args = theme === 'dark' ? [candidate, '--vertical', '--invert', ...visible] : [candidate, '--vertical', ...visible]
                  const positions = JSON.parse((await run(textReader, args)).stdout) as Record<string, number[]>
                  for (const label of visible) expect(positions[label]?.length ?? 0, label).toBeGreaterThanOrEqual(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'completion-reminder') {
              const visible = ['会话已完成', '查看']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const args = theme === 'dark' ? [candidate, '--vertical', '--invert', ...visible] : [candidate, '--vertical', ...visible]
                  const positions = JSON.parse((await run(textReader, args)).stdout) as Record<string, number[]>
                  for (const label of visible) expect(positions[label]?.length ?? 0, label).toBeGreaterThanOrEqual(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'recovering-chat') {
              const visible = ['连接中断', '重试', '请再看一下相关测试']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'attachments-tray') {
              const visible = ['准备中', '传完前请留在 Latch']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...invert, ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (['offline-draft', 'conversation-offline', 'conversation-locked-offline'].includes(scene)) {
              // Offline the title has no action menu. A leading toolbar item can collapse to one glyph.
              // The same words also appear in messages, so require the end of the title above the transcript.
              const ending = scene === 'offline-draft' ? '可配置' : '改动'
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  // Vision may miss the small capsule at either polarity. Check both on the very same frame.
                  const read = async (...flags: string[]) =>
                    JSON.parse((await run(textReader, [candidate, '--vertical', ...flags, ending, '重试'])).stdout) as Record<
                      string,
                      number[]
                    >
                  const scans = [await read(), await read('--invert')]
                  if (device.name === 'ipad') {
                    expect(
                      scans.some(rows => rows[ending]!.some(y => y < 0.12)),
                      `${scene} shows the end of the title`,
                    ).toBe(true)
                  }
                  const retries = scans.map(rows => rows['重试']!)
                  expect(Math.max(...retries.map(rows => rows.length)), `${scene} offers one retry`).toBe(1)
                  expect(
                    retries.flat().every(y => y > 0.75),
                    `${scene} offers retry only in the dock`,
                  ).toBe(true)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'conversation-pending-write') {
              const visible = ['提交结果待确认', '重试这次提交', '放弃这次提交']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...invert, ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'notice-failure') {
              const visible = ['暂时无法连接这台电脑', '重试']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...invert, ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'notice-warning') {
              const visible = ['连接中断', '立即核对']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...invert, ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of visible) expect(positions[label], label).toHaveLength(1)
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'conversation-reference') {
              const labels = ['引用会话', '搜索会话', '粘贴入口', '包含工具输出']
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...labels])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const label of labels) expect(positions[label], label).toHaveLength(1)
                  const rows = labels.map(label => positions[label]![0]!)
                  expect(rows).toEqual(rows.toSorted((a, b) => a - b))
                },
                { timeout: 30_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (probe) {
              const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
              const proof = join(container, 'tmp', `markdown-${probe}.json`)
              const readProof = async (): Promise<unknown> => JSON.parse(await readFile(proof, 'utf8'))
              await expect.poll(readProof, { timeout: 20_000, interval: 500 }).toMatchObject({
                codeWraps: true,
                codeInkHasBalancedInsets: true,
                copyPreservesSource: true,
                selectionSurvivesResolution: true,
                authorizedFileBytes: true,
                distinctLinkStyles: true,
                inactiveLinksStayWords: true,
              })
              const palette = await readProof()
              // The launch transition can still cover a fully laid out iPad scene. Keep the first verified screen frame.
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  await expectCodeSurface(candidate, scratch, palette, theme)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (decision) {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const { summary, action, additional, wrapping } = decision
                  const absent = ['标为完成', '提交回答', '前往提问', '前往审批', '去回答', '查看审批', '查看问题']
                    .filter(word => word !== action)
                    .concat(decision.absent ?? [])
                  if (device.name !== 'ipad') absent.push('我的 Agent')
                  const post = '修改分屏下的审阅布局'
                  const words = [summary, action, ...(additional ? [additional] : []), ...(wrapping ? [wrapping] : []), post, ...absent]
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  expect(positions[summary], summary).toHaveLength(1)
                  const firstAction = Math.min(...positions[action]!)
                  expect(firstAction, action).toBeLessThan(1)
                  const summaryY = positions[summary]![0]!
                  if (wrapping) {
                    expect(positions[wrapping], wrapping).toHaveLength(1)
                    const lastSummaryLine = positions[wrapping]![0]!
                    expect(lastSummaryLine, 'The question wraps').toBeGreaterThan(summaryY)
                    expect(firstAction, 'The action follows the last line of the question').toBeGreaterThan(lastSummaryLine)
                  } else {
                    expect(Math.abs(summaryY - firstAction)).toBeLessThan(0.13)
                  }
                  // On an iPad the Work list is visible too. Check copy and controls unique to the detail.
                  if (additional) expect(positions[additional], additional).not.toHaveLength(0)
                  for (const word of absent) expect(positions[word], word).toHaveLength(0)
                  for (const y of positions[post]!)
                    expect(y, 'The post only appears later in the discussion').toBeGreaterThan(Math.max(summaryY, firstAction))
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene.startsWith('agent-batch-')) {
              const visible =
                scene === 'agent-batch-review'
                  ? ['架构师', '只回复文字', '检查回归用例', '按自身权限接单', '确认6项']
                  : scene === 'agent-batch-active'
                    ? ['查看请求', '等待支付服务', '暂停派发']
                    : ['首次支付结果', '覆盖三种重试场景', '等下次对话读取']
              const hidden = scene === 'agent-batch-result' ? ['暂停派发', '查看请求'] : ['提交回答']
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...visible, ...hidden])).stdout) as Record<
                    string,
                    number[]
                  >
                  let last = 0
                  for (const word of visible) {
                    expect(positions[word], word).toHaveLength(1)
                    expect(positions[word]![0], word).toBeGreaterThan(last)
                    last = positions[word]![0]!
                  }
                  for (const word of hidden) expect(positions[word], word).toEqual([])
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene.startsWith('agent-consultation')) {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const checked =
                    scene === 'agent-consultation-approval'
                      ? ['代码审阅问每日简报', '按自身权限接单', '等待批准', '在对方聊天查看审批']
                      : scene === 'agent-consultation-failed'
                        ? ['你问每日简报', '模型服务暂时不可用']
                        : scene === 'agent-consultation-long'
                          ? ['展开回复', '查看原对话']
                          : [
                              scene === 'agent-consultation' ? '代码审阅问每日简报' : '你问每日简报',
                              '先补齐空列表测试',
                              '核对重复提交',
                              '查看原对话',
                            ]
                  const absent = scene === 'agent-consultation-long' ? ['收起回复', '**'] : ['已回复', '**']
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...checked, ...absent])).stdout) as Record<
                    string,
                    number[]
                  >
                  let last = 0
                  for (const word of checked) {
                    expect(positions[word], word).toHaveLength(1)
                    const [position] = positions[word]!
                    expect(position, word).toBeGreaterThan(last)
                    last = position!
                  }
                  for (const word of absent) expect(positions[word], word).toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'agent-permission') {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const label = '不再询问'
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', label])).stdout) as Record<string, number[]>
                  expect(positions[label], 'The current chat shows the Host-reported level once').toHaveLength(1)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene.startsWith('agent-project')) {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const words: Record<string, string[]> = {
                    'agent-project': ['项目会话', '搜索会话或项目'],
                    'agent-project-agents-home': ['我的 Agent', '通用', '每日简报'],
                    'agent-project-empty': ['项目会话', '空项目', '没有可见'],
                    'agent-project-selected': ['项目会话', '问助手', '发布前', '弱网重连', '版本变更'],
                    'agent-project-selected-assistant': ['项目会话', '问每日简报', '发布前', '弱网重连'],
                    'agent-project-sources': ['发布前', '项目会话来源', '等你批准', '部分会话来源'],
                    'agent-project-open': ['发布前', '需要你允许', 'ReleaseChecklist'],
                    'agent-project-return': ['项目会话', '过去24小时', '发布前', '弱网重连'],
                    'agent-project-ask': ['每日简报', '原有草稿', '回顾项目'],
                    'agent-project-page': ['项目会话', '回归会话50', '上一页', '下一页'],
                    'agent-project-marked': ['上次标记后', '标记已查看', '发布前', '弱网重连'],
                  }
                  const visible = words[scene] ?? []
                  const hidden =
                    scene === 'agent-project'
                      ? ['复核 PhoneAgents 的改动', '每日简报']
                      : ['不应出现在项目列表', '检查官网页脚', '未经核实的标题']
                  if (scene === 'agent-project-marked') hidden.push('版本变更', '旧版附件')
                  if (scene === 'agent-project-agents-home') hidden.push('项目会话')
                  const positions = JSON.parse((await run(textReader, [candidate, ...visible, ...hidden])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of visible) expect(positions[word], word).not.toHaveLength(0)
                  for (const word of hidden) expect(positions[word], word).toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'agents-lark-inbox' || scene === 'agent-home') {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const visible =
                    scene === 'agents-lark-inbox'
                      ? ['我的 Agent', '等你处理', '飞书对话', '文档助手', 'Latch 推荐官', '全部聊天']
                      : ['去对话', '需要你', 'Latch 推荐官', '定时任务', '每周发布周报']
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse((await run(textReader, [candidate, ...invert, ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of visible) expect(positions[word], word).not.toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'apps' || scene === 'apps-single' || scene === 'app-page') {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const visible =
                    scene === 'app-page'
                      ? // The session row is read by its branch: on a dark iPad the reader does not make out the row's title.
                        ['发布检查', '在电脑或浏览器中打开页面', 'release/0.5.0', '结构化数据存储', '诊断记录', '读取会话摘要']
                      : scene === 'apps-single'
                        ? ['应用', '发布检查', '发布检查记录']
                        : ['应用', '发布检查', '站会看板']
                  const invert = theme === 'dark' ? ['--invert'] : []
                  const positions = JSON.parse((await run(textReader, [candidate, ...invert, ...visible])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of visible) expect(positions[word], word).not.toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'agent-lark-markdown') {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const visible = ['请确认交接时间', '编辑组', '值班组', 'HANDOVER', '已发送到飞书', '在飞书的原对话中继续聊天']
                  const hidden = ['内部路由字段', '原拟草稿', 'latch-reply']
                  const positions = JSON.parse((await run(textReader, [candidate, ...visible, ...hidden])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of visible) expect(positions[word], word).not.toHaveLength(0)
                  for (const word of hidden) expect(positions[word], word).toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'agent-source-reply' || scene.startsWith('agent-delegated')) {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const opened = scene === 'agent-delegated-open'
                  // The row reads 「代码审阅派出的代码会话」 in caption size; text recognition splits it, so only its end is matched.
                  const visible =
                    scene === 'agent-source-reply'
                      ? ['发送账号', '原消息', '批准并发送']
                      : opened
                        ? ['更新发布说明', '需要你允许', 'ReleaseNotes.md']
                        : ['更新发布说明', '代码会话', '查看原请求']
                  const hidden = opened ? ['Package.swift', '查看原请求'] : ['需要你允许', 'ReleaseNotes.md']
                  const positions = JSON.parse((await run(textReader, [candidate, ...visible, ...hidden])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of visible) expect(positions[word], word).not.toHaveLength(0)
                  for (const word of hidden) expect(positions[word], word).toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'inbox-attention' || scene === 'inbox-attention-large') {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const aboveFold = ['等你处理', '核对发布记录', '条结果待核对', '新版本']
                  const otherRows = scene === 'inbox-attention' ? ['等你审批', '等你回答', '已核对', '已打开'] : []
                  const hidden = ['核对私有主题', '查看审批', '查看提问', '查看失败', '查看记录']
                  const words = [...aboveFold, ...otherRows, '上次运行失败', ...hidden]
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of [...aboveFold, ...otherRows]) expect(positions[word], word).toHaveLength(1)
                  expect(positions['上次运行失败']!.length).toBeGreaterThan(0)
                  for (const word of hidden) expect(positions[word], word).toHaveLength(0)
                  expect(positions['等你处理']![0]).toBeLessThan(positions['核对发布记录']![0]!)
                  expect(positions['条结果待核对']![0]).toBeLessThan(positions['新版本']![0]!)
                  if (scene === 'inbox-attention') expect(positions['已核对']![0]).toBeGreaterThan(positions['等你回答']![0]!)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene.startsWith('dictation-')) {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const visible = [
                    '检查相关测试',
                    '听写中',
                    '取消',
                    '完成',
                    ...(scene === 'dictation-draft' ? ['先核对这次改动'] : []),
                    ...(scene === 'dictation-running' ? ['停止运行'] : []),
                  ]
                  const hidden = ['正在听写', '取消听写', '回复 Codex']
                  const positions = JSON.parse((await run(textReader, [shot, ...visible, ...hidden])).stdout) as Record<string, number[]>
                  for (const word of visible) expect(positions[word], word).toHaveLength(1)
                  for (const word of hidden) expect(positions[word], word).toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'harness-accounts') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const settled = JSON.parse((await run(textReader, [shot, '--settled', 'Codex'])).stdout) as Record<string, number[]>
                  expect(settled.Codex).toHaveLength(1)
                  const visible = ['Codex', '默认账号', '工作', '研究项目', '自定命令', 'Qwen Code', '管理账号']
                  const absent = ['Grok Build', '插件实例']
                  const positions = JSON.parse((await run(textReader, [shot, ...visible, ...absent, '小组件'])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of visible) expect(positions[word], word).toHaveLength(1)
                  for (const word of absent) expect(positions[word], word).toHaveLength(0)
                  // Vision can misread the small light-on-dark badges even when the account rows have settled.
                  const badges =
                    theme === 'dark' && positions['小组件']?.length !== 2
                      ? (JSON.parse((await run(textReader, [shot, '--invert', '小组件'])).stdout) as Record<string, number[]>)['小组件']
                      : positions['小组件']
                  expect(badges, '小组件').toHaveLength(2)
                  const brandX = positions.Codex?.[0] ?? Number.NaN
                  for (const alias of ['默认账号', '工作', '研究项目']) {
                    const aliasX = positions[alias]?.[0] ?? Number.NaN
                    expect(Math.abs(aliasX - brandX), alias).toBeLessThan(0.006)
                  }
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'commit' || scene === 'commit-hook' || scene === 'commit-unknown') {
              // The review is already readable while the commit page is still sliding in over it.
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const positions = JSON.parse((await run(textReader, [candidate, '--settled', '全部暂存'])).stdout) as Record<
                    string,
                    number[]
                  >
                  expect(positions['全部暂存']).toHaveLength(1)
                },
                { timeout: 20_000, interval: 500 },
              )
              await captureReadableFrame(udid, scene, theme)
              await copyFile(candidate, shot)
            } else if (device.name === 'ipad' && ['review', 'review-read-only', 'work-review', 'review-large'].includes(scene)) {
              const splitFile = scene === 'work-review' ? 'ARCHITECTURE.md' : scene === 'review-large' ? 'item0074.ts' : undefined
              const visible = scene === 'work-review' ? ['本轮改动', '写反馈'] : ['会话列表']
              const absent = scene === 'work-review' ? ['搜索看板', '让 iPad 分屏里的改动更好读'] : ['搜索会话或项目', '官网首页换新截图']
              if (scene === 'review-large') absent.push('我的 Agent', '设置')
              visible.push(splitFile ?? 'PhoneAgents.swift')
              if (scene === 'review') visible.push('写反馈')
              if (scene === 'review-read-only') {
                visible.push('查看提交')
                absent.push('写反馈', '发给 Agent', '去提交')
              }
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', candidate)
                  const positions = JSON.parse((await run(textReader, [candidate, '--settled', ...visible, ...absent])).stdout) as Record<
                    string,
                    number[]
                  >
                  if (splitFile && positions[splitFile]?.length !== 2) {
                    // On 2x panels Vision sometimes drops the suffix of the bold filename in the sidebar.
                    const scaled = join(scratch, 'review-columns.png')
                    await run('/usr/bin/sips', ['-Z', '2048', candidate, '--out', scaled])
                    const columns = JSON.parse((await run(textReader, [scaled, '--settled', splitFile])).stdout) as Record<string, number[]>
                    positions[splitFile] = columns[splitFile]!
                  }
                  for (const word of visible) expect(positions[word], word).not.toHaveLength(0)
                  for (const word of absent) expect(positions[word], word).toHaveLength(0)
                  if (splitFile) {
                    const file = positions[splitFile]!
                    expect(file).toHaveLength(2)
                    expect(Math.min(...file), 'file in the file sidebar').toBeLessThan(0.1)
                    expect(Math.max(...file), 'heading in the diff').toBeGreaterThan(0.2)
                  }
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene.startsWith('code-side-question-')) {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const selected = scene === 'code-side-question-diff-selected'
                  const log = scene === 'code-side-question-log'
                  const inline = log || scene === 'code-side-question-mention' || scene === 'code-side-question-diff-inline'
                  const handoff = scene.startsWith('code-side-question-handoff')
                  const visible = handoff
                    ? ['网络诊断', scene.endsWith('-empty') ? '原有首条草稿' : '原有聊天草稿', '重试会重复提交']
                    : inline
                      ? [
                          '问网络诊断',
                          '想问什么',
                          '提问',
                          ...(log ? ['HTTP 503'] : []),
                          ...(scene === 'code-side-question-diff-inline' ? ['PhoneAgents.swift'] : ['检查网络重试']),
                          ...(scene === 'code-side-question-mention' ? ['去网络诊断的聊天'] : []),
                        ]
                      : [selected ? '问网络诊断' : '问助手', 'PhoneAgents.swift']
                  const hidden = ['问我的 Agent', ...(inline || handoff ? ['选择 Agent'] : [selected ? '问助手' : '问网络诊断'])]
                  const positions = await readEither(candidate, [...visible, ...hidden])
                  for (const word of visible) expect(positions[word], `${device.name} ${theme} shows ${word}`).not.toHaveLength(0)
                  for (const word of hidden) expect(positions[word], `${device.name} ${theme} hides ${word}`).toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'code-side-question') {
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const [agent, excerpt, question, answer, askAgain, insert, code, draft, followUp, waiting, person] = [
                    '网络诊断',
                    'Retry request',
                    '重试会重复提交',
                    '会复用结果',
                    '问网络诊断',
                    '带入',
                    'Code',
                    '草稿',
                    '什么时候可以再次提交',
                    '正在回复',
                    '你问',
                  ] as const
                  const words = [agent, excerpt, question, answer, askAgain, insert, code, draft, followUp, waiting, person]
                  const positions = JSON.parse((await run(textReader, [candidate, '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of words) expect(positions[word], `${device.name} ${theme} shows ${word}`).not.toHaveLength(0)
                  const first = (word: string) => Math.min(...positions[word]!)
                  expect(first(question)).toBeLessThan(first(answer))
                  const answerButton = positions[askAgain]!.some(
                    y => y > first(answer) && y < first(followUp) && positions[person]!.every(title => Math.abs(y - title) > 0.01),
                  )
                  expect(answerButton).toBe(true)
                  // The iPad also has a Code tab. Match the three pieces of the button on the same line.
                  for (const word of [code, draft]) {
                    expect(
                      positions[word]!.some(y => Math.abs(first(insert) - y) < 0.02),
                      word,
                    ).toBe(true)
                  }
                  expect(first(insert)).toBeGreaterThan(first(answer))
                  expect(first(insert)).toBeLessThan(first(followUp))
                  expect(first(waiting)).toBeGreaterThan(first(followUp))
                  expect(positions[excerpt]!.some(y => y > first(answer) && y < first(followUp))).toBe(true)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'agent-history-sources') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const words = ['验收定在周四', '查看1条聊天原文']
                  const positions = JSON.parse((await run(textReader, [shot, '--settled', '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  expect(positions[words[0]!]!).not.toHaveLength(0)
                  expect(positions[words[1]!]!).not.toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'inbox-pinned') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const words = ['等你处理', '置顶', '换新截图', '让relay'] as const
                  const positions = JSON.parse((await run(textReader, [shot, '--settled', '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  // 置顶 follows 等你处理, and its sessions are drawn again at the head of their projects.
                  expect(positions['等你处理'], '等你处理').toHaveLength(1)
                  expect(positions['置顶'], '置顶').toHaveLength(1)
                  expect(positions['等你处理']![0]!).toBeLessThan(positions['置顶']![0]!)
                  for (const title of words.slice(2)) {
                    expect(positions[title], title).toHaveLength(2)
                    expect(positions[title]![0]!).toBeGreaterThan(positions['置顶']![0]!)
                  }
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'inbox-pinned-collapsed') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const words = ['等你处理', '置顶', '换新截图', '让relay'] as const
                  const positions = JSON.parse((await run(textReader, [shot, '--settled', '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  // Collapsed 置顶 keeps its heading after 等你处理 and hides its duplicate rows while project copies remain.
                  expect(positions['等你处理'], '等你处理').toHaveLength(1)
                  expect(positions['置顶'], '置顶').toHaveLength(1)
                  expect(positions['等你处理']![0]!).toBeLessThan(positions['置顶']![0]!)
                  for (const title of words.slice(2)) {
                    expect(positions[title], title).toHaveLength(1)
                    expect(positions[title]![0]!).toBeGreaterThan(positions['置顶']![0]!)
                  }
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'conversation-outputs') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const ink = JSON.parse((await run(textReader, [shot, '--settled', '--vertical', '改动了', '生成了'])).stdout) as Record<
                    string,
                    number[]
                  >
                  expect(ink['改动了'], '改动了').toHaveLength(1)
                  expect(ink['生成了'], '生成了').toHaveLength(1)
                  // Amber/muted captions have low red-channel delta on sunken light cards, so read them after ink has settled.
                  // Vision sometimes drops 的 in small amber captions; match the stable prefix.
                  const words = ['临时产物', '可能还有没列出', 'attach-keyboard-dismiss', '打开'] as const
                  const positions = JSON.parse((await run(textReader, [shot, '--vertical', ...words])).stdout) as Record<string, number[]>
                  expect(positions['临时产物'], '临时产物').toHaveLength(1)
                  expect(positions['可能还有没列出'], '可能还有没列出').toHaveLength(1)
                  expect(positions['attach-keyboard-dismiss'], 'collapsed outputs hidden').toHaveLength(0)
                  expect(positions['打开'], 'collapsed open labels hidden').toHaveLength(0)
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'conversation-outputs-open') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const ink = JSON.parse((await run(textReader, [shot, '--settled', '--vertical', '生成了'])).stdout) as Record<
                    string,
                    number[]
                  >
                  expect(ink['生成了'], '生成了').toHaveLength(1)
                  const positions = JSON.parse(
                    (await run(textReader, [shot, '--vertical', '显示更多文件', '收起', '打开', '.png'])).stdout,
                  ) as Record<string, number[]>
                  expect(positions['显示更多文件'], 'paginated more row').toHaveLength(1)
                  expect(positions['收起'], 'bottom collapse action').toHaveLength(1)
                  expect(positions['打开']!.length, 'open labels visible').toBeGreaterThanOrEqual(4)
                  expect(positions['.png']!.length, 'middle-truncated extensions visible').toBeGreaterThanOrEqual(4)
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene in STATE_WORDS) {
              // Each state draws its symbol, title and one action in the middle of its region, not as a row under a title.
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const words = STATE_WORDS[scene]!
                  const positions = JSON.parse((await run(textReader, [shot, '--settled', '--vertical', ...words])).stdout) as Record<
                    string,
                    number[]
                  >
                  for (const word of words) expect(positions[word], word).toHaveLength(1)
                  const [title] = words
                  expect(positions[title!]![0]!, title).toBeGreaterThan(0.3)
                  expect(positions[title!]![0]!, title).toBeLessThan(0.7)
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene === 'conversation-find') {
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', shot)
                  const [heading, prompt, reply] = ['在会话中查找', '先看哪个项目', '创建邀请'] as const
                  const positions = JSON.parse(
                    (await run(textReader, [shot, '--settled', '--vertical', heading, prompt, reply])).stdout,
                  ) as Record<string, number[]>
                  expect(positions[heading], heading).toHaveLength(1)
                  const top = positions[heading]![0]!
                  // On iPad the transcript behind the sheet can still show the same words above its heading.
                  const prompts = positions[prompt]!.filter(y => y > top)
                  const replies = positions[reply]!.filter(y => y > top)
                  expect(prompts, prompt).toHaveLength(1)
                  expect(replies, reply).toHaveLength(1)
                  expect(prompts[0]!).toBeLessThan(replies[0]!)
                },
                { timeout: 20_000, interval: 500 },
              )
            } else if (scene in HARNESS_WORDS) {
              const { ink, grey } = HARNESS_WORDS[scene]!
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  await copyFile(candidate, shot)
                  // Words in full ink tell a settled page. A grey one stays under the contrast asked of them.
                  const positions = { ...(await readEither(candidate, ink, '--settled')), ...(await readEither(candidate, grey)) }
                  for (const word of [...ink, ...grey])
                    expect(positions[word]?.length, `${device.name} ${theme} ${scene} shows ${word}`).toBeGreaterThan(0)
                },
                { timeout: 30_000, interval: 500 },
              )
            } else if (
              scene === 'agent-consent'
              || scene === 'agent-auto-team'
              || scene === 'account-models'
              || scene === 'account-thinking'
              || scene === 'usage-empty'
              || scene.startsWith('conversation-reopen')
              || scene.startsWith('prompt-queue')
              || scene === 'steer'
              || scene === 'conversation-sending'
              || scene.startsWith('start-')
            ) {
              const filteredModels = scene === 'account-models'
              const account = filteredModels || scene === 'account-thinking'
              const frame = account ? candidate : shot
              await vi.waitFor(
                async () => {
                  await simctl('io', udid, 'screenshot', frame)
                  if (scene === 'agent-consent' || scene === 'agent-auto-team' || account) {
                    const words = filteredModels
                      ? ['工作', 'Fast', '刷新模型列表']
                      : scene === 'account-thinking'
                        ? ['工作', 'Fast', '深入思考']
                        : scene === 'agent-auto-team'
                          ? ['允许派出代码会话', '自动组队']
                          : ['允许主动联系', '允许按自身权限接单']
                    const positions = JSON.parse(
                      (await run(textReader, [frame, '--settled', ...words, ...(filteredModels ? ['Balanced'] : [])])).stdout,
                    ) as Record<string, number[]>
                    for (const word of words) expect(positions[word], word).toHaveLength(1)
                    if (filteredModels) expect(positions.Balanced).toHaveLength(0)
                    return
                  }
                  if (scene.startsWith('start-')) {
                    // The model page is pushed after the sheet rises; the folded group must hide its models.
                    const models = scene === 'start-models'
                    const words = models
                      ? ['deepseek-reasoner', 'OpenRouter']
                      : ['新会话', scene === 'start-permission' ? 'Read Only' : '先问你']
                    const positions = JSON.parse(
                      (await run(textReader, [shot, '--settled', ...words, ...(models ? ['kimi-k2'] : [])])).stdout,
                    ) as Record<string, number[]>
                    for (const word of words) expect(positions[word], word).toHaveLength(1)
                    if (models) expect(positions['kimi-k2']).toHaveLength(0)
                    return
                  }
                  if (scene === 'conversation-sending') {
                    const words = ['再看一下发送回执', '正在发送', '回复 Codex', '重试这次提交'] as const
                    const positions = JSON.parse((await run(textReader, [shot, '--vertical', ...words])).stdout) as Record<
                      (typeof words)[number],
                      number[]
                    >
                    // Vision can miss the low-contrast mixed-script placeholder on a 3x light frame.
                    if (!positions['回复 Codex'].length) {
                      const reversed = JSON.parse((await run(textReader, [shot, '--vertical', '--invert', '回复 Codex'])).stdout) as Record<
                        '回复 Codex',
                        number[]
                      >
                      positions['回复 Codex'] = reversed['回复 Codex']
                    }
                    for (const word of words.slice(0, 3)) expect(positions[word], word).toHaveLength(1)
                    expect(positions['再看一下发送回执'][0]).toBeLessThan(positions['正在发送'][0]!)
                    expect(positions['正在发送'][0]).toBeLessThan(positions['回复 Codex'][0]!)
                    expect(positions['重试这次提交']).toHaveLength(0)
                    return
                  }
                  if (scene.startsWith('conversation-reopen')) {
                    const history = scene !== 'conversation-reopen'
                    const words = history ? ['上次阅读位置'] : ['检查最新进度', '最新回复已经显示']
                    if (scene === 'conversation-reopen-updates') words.push('2 条新内容')
                    const read = async (...labels: string[]) =>
                      JSON.parse((await run(textReader, [shot, '--vertical', ...labels])).stdout) as Record<string, number[]>
                    const positions = await read(...words)
                    // Vision can miss the first character of the dark iPad bubble. Retry the same pixels at inverse contrast.
                    const missing = words.filter(word => !positions[word]!.length)
                    if (missing.length) Object.assign(positions, await read('--invert', ...missing))
                    for (const word of words) expect(positions[word], word).toHaveLength(1)
                    if (history) expect(positions['上次阅读位置']![0]).toBeLessThan(0.45)
                    else expect(positions['检查最新进度']![0]).toBeLessThan(positions['最新回复已经显示']![0]!)
                    if (scene === 'conversation-reopen-updates') expect(positions['2 条新内容']![0]).toBeGreaterThan(0.6)
                    return
                  }
                  if (scene === 'prompt-queue-failed' || scene === 'prompt-queue-unknown') {
                    const status = scene === 'prompt-queue-unknown' ? '发送结果待确认' : '未发送'
                    const positions = JSON.parse(
                      (await run(textReader, [shot, '--vertical', '接下来', status, '这个入口'])).stdout,
                    ) as Record<string, number[]>
                    expect(positions['接下来']).toHaveLength(1)
                    if (!positions[status]!.length) positions[status] = await queueStatusRows(shot, status)
                    expect(positions[status]).toHaveLength(1)
                    expect(Math.abs(positions['接下来']![0]! - positions[status]![0]!)).toBeLessThan(0.01)
                    expect(positions['这个入口']).toHaveLength(0)
                    return
                  }
                  if (scene === 'prompt-queue-paused' || queueTransition) {
                    const edited = scene === 'prompt-queue-updated'
                    const finished = scene === 'prompt-queue-finished'
                    const heading = edited ? '接下来' : '已暂停'
                    const shown = ['回复 Codex', heading, ...(edited ? ['检查新版布局', '2 个附件'] : ['这个入口'])]
                    if (!finished) shown.push('PairingView')
                    const hidden = ['核对', ...(edited ? ['已暂停', '这个入口'] : []), ...(finished ? ['引导'] : [])]
                    const read = async (...flags: string[]) =>
                      JSON.parse((await run(textReader, [shot, '--vertical', ...flags, ...shown, ...hidden])).stdout) as Record<
                        string,
                        number[]
                      >
                    const positions = await read()
                    for (const word of shown) {
                      if (!positions[word]!.length)
                        positions[word] = word === '已暂停' ? await queueStatusRows(shot, word) : (await read('--invert'))[word]!
                      expect(positions[word], word).toHaveLength(1)
                    }
                    for (const word of hidden) expect(positions[word], word).toHaveLength(0)
                    const top = positions[heading]![0]!
                    if (!finished) expect(positions.PairingView![0]).toBeLessThan(top)
                    const actions = await queueActionRows(shot, finished ? '确认恢复' : '引导')
                    expect(actions.some(y => y > top + 0.01 && y < positions['回复 Codex']![0]!)).toBe(true)
                    return
                  }
                  if (scene === 'prompt-queue') {
                    const activity = JSON.parse(
                      (await run(textReader, [shot, '--vertical', 'xcodebuild', '命令运行中', '接下来'])).stdout,
                    ) as Record<string, number[]>
                    expect(activity.xcodebuild, 'The long command belongs only in its tool row').toHaveLength(1)
                    expect(activity['命令运行中']).toHaveLength(0)
                    expect(activity.xcodebuild![0]).toBeLessThan(activity['接下来']![0]!)
                    const queueRows = async (...options: string[]): Promise<number[]> => {
                      const positions = JSON.parse(
                        (await run(textReader, [shot, '--settled', '--vertical', ...options, '引导'])).stdout,
                      ) as Record<string, number[]>
                      return positions['引导']!
                    }
                    let rows = await queueRows()
                    if (rows.length < 3) {
                      const crop = device.name === 'ipad' ? ['--queue-actions', '--tablet'] : ['--queue-actions']
                      rows = await queueRows(...crop)
                      if (rows.length < 3) rows = await queueRows(...crop, '--invert')
                    }
                    expect(rows).toHaveLength(3)
                    const [first, second, third] = rows.toSorted((a, b) => a - b)
                    expect(second! - first!).toBeGreaterThan(0.015)
                    expect(third! - second!).toBeGreaterThan(0.015)
                    return
                  }
                  if (scene === 'steer') {
                    const labels = ['引导本轮', '排到下一轮']
                    const positions = JSON.parse((await run(textReader, [shot, '--settled', ...labels])).stdout) as Record<string, number[]>
                    for (const label of labels) expect(positions[label], label).toHaveLength(1)
                    return
                  }
                  // The last word of the empty message starts to the right of centre when the sheet shrinks to fit it.
                  const positions = JSON.parse((await run(textReader, [shot, 'Harness'])).stdout) as { Harness: number[] }
                  expect(positions.Harness).toHaveLength(1)
                  expect(positions.Harness[0]).toBeLessThan(0.5)
                },
                { timeout: account || scene.startsWith('start-') ? 60_000 : 20_000, interval: 500 },
              )
              if (frame !== shot) await copyFile(frame, shot)
            } else if (scene.startsWith('project-list-')) {
              const pinned = scene === 'project-list-pinned'
              const labels = ['星图工作台', '桌面客户端', '置顶项目', '还没有会话']
              let lastTop: number | undefined
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const rows = await readEither(candidate, labels, '--vertical', '--cpu')
                  expect(rows['还没有会话']).toHaveLength(0)
                  expect(rows['星图工作台']?.length).toBeGreaterThan(0)
                  expect(rows['桌面客户端']?.length).toBeGreaterThan(0)
                  expect(rows['置顶项目']).toHaveLength(pinned ? 1 : 0)
                  const top = Math.min(...rows['桌面客户端']!)
                  const before = lastTop
                  lastTop = top
                  expect(before !== undefined && Math.abs(top - before) < 0.02).toBe(true)
                },
                { timeout: 30_000, interval: 600 },
              )
              await copyFile(candidate, shot)
            } else if (scene === 'project-start') {
              let lastPrompt: number | undefined
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const words = ['星图工作台', '核对项目改动', '先问你']
                  const lines = await readEither(candidate, [...words, '未选 Harness'], '--vertical', '--cpu')
                  for (const word of words) expect(lines[word]?.length, device.name + ' ' + word).toBeGreaterThan(0)
                  expect(lines['未选 Harness']).toHaveLength(0)
                  const prompt = lines['核对项目改动']![0]!
                  const before = lastPrompt
                  lastPrompt = prompt
                  expect(before !== undefined && Math.abs(prompt - before) < 0.02).toBe(true)
                },
                { timeout: 30_000, interval: 600 },
              )
              await copyFile(candidate, shot)
            } else if (scene.startsWith('project-desk')) {
              if (projectReading) {
                const container = (await simctl('get_app_container', udid, 'codes.latch.ios.screens', 'data')).stdout.trim()
                const proof = join(container, 'tmp', `project-reading-${projectReading}.json`)
                await vi.waitFor(() => stat(proof), { timeout: 25_000, interval: 250 })
                await copyFile(proof, shot.replace('.png', '-reading.json'))
                const result = JSON.parse(await readFile(proof, 'utf8')) as Record<string, number | boolean>
                expect(result).toMatchObject({ stayed: true, unmounted: device.name !== 'ipad' })
                expect(result.growth).toBeGreaterThan(150)
                for (const key of ['initialGap', 'afterGrowth', 'drift', 'returned', 'finalGap']) {
                  expect(result[key], key).toBeLessThanOrEqual(0.5)
                }
              }
              const roleSheet = scene === 'project-desk-roles' || scene === 'project-desk-offline'
              const modal = roleSheet || scene === 'project-desk-proposal'
              const header = modal ? (roleSheet ? '项目统筹与记忆' : '审阅提议') : '星图工作台'
              const checkStart = scene === 'project-desk-pending-review'
              const markers = checkStart
                ? ['若尚未启动', '星图工作台', '恢复原对话', '核对并处理', '取消']
                : [
                    header,
                    ...(scene === 'project-desk-proposal'
                      ? ['只处理', '核对离线重试']
                      : scene === 'project-desk-offline'
                        ? ['恢复每次确认', '统筹暂不可用']
                        : scene === 'project-desk-roles'
                          ? ['研发统筹', '读取个人跨项目记忆']
                          : scene === 'project-desk-tasks'
                            ? ['补齐离线重试', '草稿恢复', '跨端接力']
                            : scene === 'project-desk-empty'
                              ? ['新建项目会话', '指定统筹', '确认会话设置']
                              : projectReading
                                ? // The end of the sentence wraps on narrow phones. Match the unique last paragraph.
                                  ['第14项已核对', '发给项目统筹', '有文件权限']
                                : scene === 'project-desk-result'
                                  ? ['交回的外部资料', '整理跨端接力', '校对多设备', '发给项目统筹']
                                  : ['研发统筹', '交付断线', '发给项目统筹', '有文件权限']),
                    ...(scene === 'project-desk-dispatch' ? ['直接派发'] : []),
                    ...(scene === 'project-desk-unavailable' ? ['项目目录暂不可用'] : []),
                    ...(scene === 'project-desk-running' ? ['停止'] : []),
                    ...(scene === 'project-desk-pending' ? ['首条消息', '原设备'] : []),
                    ...(device.name === 'ipad' && !modal && scene !== 'project-desk-tasks' ? ['补齐离线重试'] : []),
                  ]
              let prior: number[] | undefined
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const results = await readEither(candidate, markers, '--vertical', '--cpu')
                  const positions = markers.map(word => Math.min(...(results[word] ?? [])))
                  const previous = prior
                  prior = positions
                  if (checkStart) {
                    expect(positions[0]).toBeLessThan(0.5)
                    expect(positions[3]).toBeGreaterThan(positions[0]!)
                  } else expect(positions[0]).toBeLessThan(modal && device.name === 'ipad' ? 0.34 : 0.18)
                  if (scene === 'project-desk-offline') {
                    const hidden = await readEither(candidate, ['读取个人跨项目记忆', '保存统筹设置'], '--vertical', '--cpu')
                    expect(hidden['读取个人跨项目记忆']).toHaveLength(0)
                    expect(hidden['保存统筹设置']).toHaveLength(0)
                  }
                  if (scene === 'project-desk-proposal') {
                    const other = await readEither(candidate, ['其他目录'], '--vertical', '--cpu')
                    expect(other['其他目录']).toHaveLength(0)
                  }
                  expect(
                    markers.filter(word => !results[word]?.length),
                    device.name + ' ' + theme + ' ' + scene,
                  ).toEqual([])
                  // A readable title may still be moving while a sheet is being presented.
                  expect(previous && positions.every((y, i) => Math.abs(y - previous[i]!) < 0.02)).toBe(true)
                },
                { timeout: 30_000, interval: 600 },
              )
              await copyFile(candidate, shot)
            } else if (typeScene(scene)) {
              const words = LARGE_TYPE_WORDS[typeScene(scene)![2]!]!
              await vi.waitFor(
                async () => {
                  await captureReadableFrame(udid, scene, theme)
                  const positions = JSON.parse((await run(textReader, [candidate, ...words])).stdout) as Record<string, number[]>
                  for (const word of words) expect(positions[word], `${device.name} ${theme} ${scene} shows ${word}`).toHaveLength(1)
                },
                { timeout: 20_000, interval: 500 },
              )
              await copyFile(candidate, shot)
            } else {
              await vi.waitFor(() => captureReadableFrame(udid, scene, theme), { timeout: 20_000, interval: 500 })
              await copyFile(candidate, shot)
            }
          }
        }
        if (!given) {
          // Fresh runtimes consume several GB each; release our completed device before booting the next.
          await simctl('shutdown', udid).catch(() => {})
          await simctl('delete', udid)
          created.splice(created.indexOf(udid), 1)
        }
      }
      expect(used).toBeGreaterThan(0)
    } finally {
      if (borrowed) {
        if (!KEEP_RUNNING) await simctl('terminate', borrowed.udid, 'codes.latch.ios.screens').catch(() => {})
        if (borrowed.appearance === 'light' || borrowed.appearance === 'dark') {
          await simctl('ui', borrowed.udid, 'appearance', borrowed.appearance)
        }
      }
      // Only the simulators this test made are shut down and deleted.
      for (const udid of created) {
        await simctl('shutdown', udid).catch(() => {})
        await simctl('delete', udid).catch(() => {})
      }
      await rm(scratch, { recursive: true, force: true })
    }
  },
  2_700_000,
)
