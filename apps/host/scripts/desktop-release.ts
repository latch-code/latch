import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * What Latch.app's Info.plist says beyond its name and version. macOS asks for Local Network access on behalf of the app
 * that started the Host, with this text, and Bonjour registrations of a type outside `NSBonjourServices` may be refused.
 */
export const LOCAL_NETWORK_USAGE = '让附近已配对的手机找到并直接连接这台 Mac。'
export const BONJOUR_SERVICES = ['_latch._tcp', '_ssh._tcp']

/** Electron's stock Info.plist asks for these in English; Latch uses none of them, so macOS must have nothing to offer. */
const UNUSED_USAGE = [
  'NSCameraUsageDescription',
  'NSBluetoothAlwaysUsageDescription',
  'NSBluetoothPeripheralUsageDescription',
  'NSAudioCaptureUsageDescription',
]

/**
 * Hardened-runtime entitlements. macOS decides a microphone request by the app responsible for the asking process, so
 * dictation's helper is refused without a prompt unless Latch itself may record; Electron's helpers get JIT only.
 */
export function electronEntitlements(options: { microphone?: boolean; adHoc?: boolean } = {}): string {
  const keys = [
    'com.apple.security.cs.allow-jit',
    // An ad-hoc Electron process also loads the bundled frameworks, which have no Team ID.
    ...(options.adHoc ? ['com.apple.security.cs.disable-library-validation'] : []),
    ...(options.microphone ? ['com.apple.security.device.audio-input'] : []),
  ]
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
  <dict>
${keys.map(key => `    <key>${key}</key>\n    <true/>`).join('\n')}
  </dict>
</plist>
`
}

export async function writeInfoPlist(plist: string, strings: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries({ ...strings, NSLocalNetworkUsageDescription: LOCAL_NETWORK_USAGE }))
    await run('/usr/bin/plutil', ['-replace', key, '-string', value, plist], { env: {} })
  const { stdout } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { env: {}, maxBuffer: 1024 * 1024 })
  const present: unknown = JSON.parse(stdout)
  if (typeof present !== 'object' || present === null) throw new Error('Info.plist 不是字典')
  for (const key of UNUSED_USAGE) if (key in present) await run('/usr/bin/plutil', ['-remove', key, plist], { env: {} })
  // An array needs -json; -array only inserts an empty one.
  await run('/usr/bin/plutil', ['-replace', 'NSBonjourServices', '-json', JSON.stringify(BONJOUR_SERVICES), plist], { env: {} })
}

export interface ReleaseSigning {
  /** A Developer ID Application identity in the owner's keychain, by name or SHA-1. */
  identity: string
  /** The `xcrun notarytool store-credentials` profile name. */
  notaryProfile: string
}

const IDENTITY = /^(?:Developer ID Application: [^\0\n]{1,200} \([A-Z0-9]{10}\)|[A-F0-9]{40})$/u
const PROFILE = /^[A-Za-z0-9._-]{1,64}$/u

/**
 * `--release`: undefined without it. With it, the identity and notary profile come from the environment and nothing is
 * built without both, so a missing variable fails before any copy. The values are names, never secrets: the certificate
 * and the notary password stay in the owner's keychain.
 */
export function releaseSigning(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): ReleaseSigning | undefined {
  const flags = argv.filter(argument => argument === '--release' || argument.startsWith('--release='))
  if (flags.length === 0) return undefined
  if (flags.length > 1 || flags[0] !== '--release') throw new Error('--release 不带值，且只能出现一次。')
  const identity = env.LATCH_SIGN_IDENTITY?.trim(),
    notaryProfile = env.LATCH_NOTARY_PROFILE?.trim()
  if (!identity)
    throw new Error(
      '正式发布需要 Developer ID 签名：请把钥匙串中的「Developer ID Application: 名称 (Team ID)」写入 LATCH_SIGN_IDENTITY 后重试。',
    )
  if (!IDENTITY.test(identity))
    throw new Error('LATCH_SIGN_IDENTITY 必须是「Developer ID Application: 名称 (Team ID)」或该证书的 SHA-1 指纹。')
  if (!notaryProfile)
    throw new Error('正式发布需要公证：请先运行 xcrun notarytool store-credentials 保存凭据，再把配置名写入 LATCH_NOTARY_PROFILE 后重试。')
  if (!PROFILE.test(notaryProfile)) throw new Error('LATCH_NOTARY_PROFILE 只能包含字母、数字、点、下划线与连字符。')
  if (!argv.includes('--presence-team')) throw new Error('正式发布需要 --presence-team <Team ID>，与签名证书的 Team ID 相同。')
  const team = /\(([A-Z0-9]{10})\)$/u.exec(identity)?.[1],
    presence = argv[argv.indexOf('--presence-team') + 1]
  if (team && presence !== team) throw new Error('--presence-team 与 LATCH_SIGN_IDENTITY 的 Team ID 不一致。')
  return { identity, notaryProfile }
}

/** The owner's keychain and notary profile live under their home; nothing else of the environment is passed on. */
function ownerEnv(): Record<string, string> {
  return { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir(), ...(process.env.HOME ? { HOME: process.env.HOME } : {}) }
}

const MACH_O = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca])
function bundleExecutable(folder: string): boolean {
  return (
    (folder.endsWith(`${sep}Contents${sep}MacOS`) && folder.slice(0, -'/Contents/MacOS'.length).endsWith('.app'))
    || /\.framework\/Versions\/[^/]+$/u.test(folder)
  )
}
async function machO(path: string): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const { bytesRead, buffer } = await file.read(Buffer.alloc(4), 0, 4, 0)
    return bytesRead === 4 && MACH_O.has(buffer.readUInt32BE(0))
  } finally {
    await file.close()
  }
}

/**
 * Every signable piece under `app`, deepest first: loose Mach-O files, then framework versions and nested apps. A
 * bundle's own executable is left to its bundle, since codesign given that path signs the enclosing bundle.
 */
export async function signingOrder(app: string): Promise<{ files: string[]; bundles: string[] }> {
  const files: string[] = [],
    bundles: string[] = []
  async function walk(folder: string): Promise<void> {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(path)
        if (entry.name.endsWith('.app') || (folder.endsWith('.framework/Versions') && entry.name !== 'Current')) bundles.push(path)
      } else if (entry.isFile() && !bundleExecutable(folder) && (await machO(path))) files.push(path)
    }
  }
  await walk(join(app, 'Contents'))
  const depth = (path: string) => relative(app, path).split(sep).length
  return { files: files.toSorted((a, b) => depth(b) - depth(a)), bundles: bundles.toSorted((a, b) => depth(b) - depth(a)) }
}

/**
 * Signs Latch.app for distribution with the owner's Developer ID: hardened runtime and a secure timestamp on every
 * piece, inside out. Loose binaries keep their identifiers and entitlements (`codes.latch.network`, `codes.latch.cli`, …);
 * Electron's helpers get JIT only and the app adds the microphone, which dictation's helper asks for in its name.
 * Library validation stays on: every framework now carries the same Team ID.
 */
export async function signForRelease(app: string, signing: ReleaseSigning, temporary: string): Promise<void> {
  const helper = join(temporary, 'ReleaseHelper.plist')
  const entitlements = join(temporary, 'ReleaseElectron.plist')
  await writeFile(helper, electronEntitlements())
  await writeFile(entitlements, electronEntitlements({ microphone: true }))
  const sign = (path: string, flags: string[]) =>
    run('/usr/bin/codesign', ['--force', '--timestamp', '--options', 'runtime', '--sign', signing.identity, ...flags, path], {
      env: ownerEnv(),
      timeout: 300_000,
      maxBuffer: 1024 * 1024,
    })
  const { files, bundles } = await signingOrder(app)
  for (const file of files) await sign(file, ['--preserve-metadata=identifier,entitlements'])
  for (const bundle of bundles) await sign(bundle, bundle.endsWith('.app') ? ['--entitlements', helper] : [])
  await sign(app, ['--entitlements', entitlements])
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { env: {}, timeout: 120_000, maxBuffer: 1024 * 1024 })
}

/** What `notarytool submit --output-format json` and `notarytool log` answer; only these fields are read. */
export function notaryRefusal(submission: string, log: string | undefined): string | undefined {
  let status = '没有答复'
  try {
    const answer = JSON.parse(submission) as { status?: unknown }
    if (answer.status === 'Accepted') return undefined
    if (typeof answer.status === 'string') status = answer.status
  } catch {
    // An answer that is not JSON is a refusal too.
  }
  const lines: string[] = []
  try {
    const { issues, statusSummary } = JSON.parse(log ?? '') as { issues?: unknown; statusSummary?: unknown }
    // A refusal of the account itself has no issues, only this sentence.
    if (typeof statusSummary === 'string') lines.push(`  ${statusSummary}`)
    for (const issue of Array.isArray(issues) ? issues.slice(0, 40) : []) {
      const { path, message } = issue as { path?: unknown; message?: unknown }
      if (typeof path === 'string' && typeof message === 'string') lines.push(`  ${path}: ${message}`)
    }
  } catch {
    // The log is only there to explain; the refusal stands without it.
  }
  return [`Apple 没有通过公证（${status}）。`, ...lines].join('\n')
}

/**
 * notarytool exits 0 for a submission Apple refused, so the status is read from its answer; a refusal is reported with
 * Apple's own list of what is wrong, which is otherwise only reachable by the submission id.
 */
async function submitForNotarization(path: string, signing: ReleaseSigning): Promise<void> {
  const profile = ['--keychain-profile', signing.notaryProfile]
  const { stdout } = await run('/usr/bin/xcrun', ['notarytool', 'submit', path, ...profile, '--wait', '--output-format', 'json'], {
    env: ownerEnv(),
    timeout: 3_600_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (!notaryRefusal(stdout, undefined)) return
  let id: unknown
  try {
    id = (JSON.parse(stdout) as { id?: unknown }).id
  } catch {
    id = undefined
  }
  const log =
    typeof id === 'string' && /^[0-9a-f-]{36}$/u.test(id)
      ? await run('/usr/bin/xcrun', ['notarytool', 'log', id, ...profile], {
          env: ownerEnv(),
          timeout: 300_000,
          maxBuffer: 16 * 1024 * 1024,
        }).then(
          result => result.stdout,
          () => undefined,
        )
      : undefined
  throw new Error(notaryRefusal(stdout, log))
}

/** notarytool takes an archive, not an app: zip it with ditto, wait for Apple's answer, then staple the ticket to the app. */
export async function notarize(app: string, signing: ReleaseSigning, temporary: string): Promise<void> {
  const archive = join(temporary, 'Latch-notarize.zip')
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, archive], { env: {}, timeout: 600_000, maxBuffer: 1024 * 1024 })
  await submitForNotarization(archive, signing)
  await run('/usr/bin/xcrun', ['stapler', 'staple', app], { env: ownerEnv(), timeout: 300_000, maxBuffer: 1024 * 1024 })
  await run('/usr/bin/xcrun', ['stapler', 'validate', app], { env: ownerEnv(), timeout: 120_000, maxBuffer: 1024 * 1024 })
}

/** The disk image carries its own Developer ID signature and ticket; the app inside was stapled before it was copied in. */
async function notarizeImage(dmg: string, signing: ReleaseSigning): Promise<void> {
  await run('/usr/bin/codesign', ['--force', '--timestamp', '--sign', signing.identity, dmg], {
    env: ownerEnv(),
    timeout: 300_000,
    maxBuffer: 1024 * 1024,
  })
  await submitForNotarization(dmg, signing)
  await run('/usr/bin/xcrun', ['stapler', 'staple', dmg], { env: ownerEnv(), timeout: 300_000, maxBuffer: 1024 * 1024 })
  await run('/usr/bin/xcrun', ['stapler', 'validate', dmg], { env: ownerEnv(), timeout: 120_000, maxBuffer: 1024 * 1024 })
  // What Gatekeeper decides for a downloaded image: accepted only as a notarized Developer ID.
  await run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', dmg], {
    env: {},
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  })
}

/** What a package that Apple has not notarized tells the person who opens its disk image. */
const UNNOTARIZED_NOTE = `Latch 测试版（未经 Apple 公证）

这个版本没有 Apple Developer ID 签名，也没有经过 Apple 公证。macOS 第一次打开时会拦住它：

1. 把 Latch 拖到「应用程序」，然后打开一次，在提示里点「完成」。
2. 打开「系统设置 › 隐私与安全性」，在底部找到 Latch，点「仍要打开」。

这是只供验收的测试包，不是正式发布的版本，也不能自动更新。正式版本请从 https://latch.codes 或
https://github.com/latch-code/latch/releases 下载。

Latch preview (not notarized by Apple)

This build has no Apple Developer ID signature and is not notarized, so macOS blocks its first launch:

1. Drag Latch to Applications, open it once and click Done.
2. Open System Settings > Privacy & Security, find Latch at the bottom and click Open Anyway.

This is a test build, not a published release, and it cannot update itself. Get the released version from
https://latch.codes or https://github.com/latch-code/latch/releases.
`

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * The files a release publishes, in a new directory: `Latch-<arch>.dmg` for a first install (the app, a link to
 * /Applications and, when Apple has not notarized it, a note saying so and how to open it), `Latch-<arch>.zip` for the
 * updater, and `SHA256SUMS`. Names carry no version so `releases/latest/download/<name>` stays one address. Only
 * system tools; the image is mounted read-only afterwards and the app inside must still verify. With `release` the
 * image itself is signed, notarized and stapled as well: it is what a browser downloads and Gatekeeper sees first.
 */
export async function writeArtifacts(
  app: string,
  directory: string,
  options: { version: string; arch?: string; release?: ReleaseSigning },
): Promise<string[]> {
  const arch = options.arch ?? process.arch
  if (
    await access(directory).then(
      () => true,
      () => false,
    )
  )
    throw new Error('安装包目录已存在；请使用新的 --artifacts <目录> 路径')
  await mkdir(directory, { recursive: true })
  const zip = join(directory, `Latch-${arch}.zip`),
    dmg = join(directory, `Latch-${arch}.dmg`)
  const tools = { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir() }, timeout: 900_000, maxBuffer: 4 * 1024 * 1024 }
  // ditto keeps the symbolic links inside frameworks, extended attributes and the stapled ticket; zip(1) does not.
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip], tools)
  const staging = await mkdtemp(join(directory, '.dmg-'))
  try {
    await run('/usr/bin/ditto', [app, join(staging, 'Latch.app')], tools)
    await symlink('/Applications', join(staging, 'Applications'))
    if (!options.release) await writeFile(join(staging, '首次打开请先读我 Read me first.txt'), UNNOTARIZED_NOTE)
    // hdiutil now and then answers "Resource busy" while the system still reads the staged app; the same call then works.
    for (let attempt = 1; ; attempt++) {
      try {
        await run(
          '/usr/bin/hdiutil',
          ['create', '-volname', `Latch ${options.version}`, '-srcfolder', staging, '-fs', 'APFS', '-format', 'ULFO', '-ov', dmg],
          tools,
        )
        break
      } catch (error) {
        if (attempt === 3) throw error
        await new Promise(resolve => setTimeout(resolve, 2_000))
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  if (options.release) await notarizeImage(dmg, options.release)
  const mount = await mkdtemp(join(tmpdir(), 'latch-dmg-'))
  try {
    await run('/usr/bin/hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount], tools)
    try {
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(mount, 'Latch.app')], { ...tools, env: {} })
    } finally {
      await run('/usr/bin/hdiutil', ['detach', mount], tools)
    }
  } finally {
    await rm(mount, { recursive: true, force: true })
  }
  const sums = join(directory, 'SHA256SUMS')
  await writeFile(sums, `${await sha256(dmg)}  ${basename(dmg)}\n${await sha256(zip)}  ${basename(zip)}\n`)
  return [dmg, zip, sums]
}
