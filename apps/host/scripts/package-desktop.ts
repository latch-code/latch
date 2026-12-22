import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, copyFile, cp, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { z } from 'zod'
import { presenceIdentity } from '../src/presence-identity.ts'
import { ensureBundledNode } from './bundled-node.ts'
import { electronEntitlements, notarize, releaseSigning, signForRelease, writeArtifacts, writeInfoPlist } from './desktop-release.ts'
import { hostBundleOptions, REPOSITORY_ROOT } from './host-bundle.ts'
import { MACOS_MINIMUM, swiftTarget } from './native-target.ts'
import { releaseUpdateSource, updateSourceModule } from './update-feed.ts'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const Manifest = z.object({ name: z.string(), version: z.string(), license: z.string(), engines: z.object({ node: z.string() }) })
const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX')
const NODE_FUSES = [0, 2, 3] // v1: RunAsNode, EnableNodeOptionsEnvironmentVariable, EnableNodeCliInspectArguments
const FUSE_OFF = 0x30
const FUSE_ON = 0x31

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`)
  return value
}

async function compile(source: string, output: string, extras: string[] = []) {
  await run(
    '/usr/bin/xcrun',
    ['swiftc', ...swiftTarget(), '-swift-version', '6', '-O', '-parse-as-library', '-o', output, source, ...extras],
    {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir() },
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  )
}

/**
 * A component built before the target was set (the confirmation helper is only rebuilt when its source changes) still
 * names the build machine's macOS and would not start on an older one.
 */
async function requireMinimumSystem(path: string, name: string): Promise<void> {
  const { stdout } = await run('/usr/bin/xcrun', ['vtool', '-show-build', path], { env: {}, timeout: 30_000, maxBuffer: 1024 * 1024 })
  const versions = [...stdout.matchAll(/^\s*minos (\d+)\.(\d+)/gmu)].map(match => [Number(match[1]), Number(match[2])] as const)
  const [major, minor] = MACOS_MINIMUM.split('.').map(Number) as [number, number]
  if (versions.length === 0 || versions.some(([a, b]) => a > major || (a === major && b > minor)))
    throw new Error(
      `${name} 要求的 macOS 高于 ${MACOS_MINIMUM}。请先重新构建：pnpm build:presence -- --force（会更换确认组件的 CDHash）或 pnpm build:host。`,
    )
}

async function signAdHoc(path: string, flags: string[] = []): Promise<void> {
  await run('/usr/bin/codesign', ['--force', '--sign', '-', ...flags, path], {
    env: {},
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  })
}

/** Electron documents the v1 wire in its binary. Patch the copied framework before signing and read it back afterwards. */
async function electronNodeFuses(contents: string, operation: 'disable' | 'verify'): Promise<void> {
  const executable = await realpath(join(contents, 'Frameworks/Electron Framework.framework/Versions/Current/Electron Framework'))
  if (!executable.startsWith((await realpath(contents)) + sep)) throw new Error('Electron 框架位于应用包之外，无法设置安全开关。')
  const file = await open(executable, operation === 'disable' ? 'r+' : 'r')
  try {
    const bytes = await file.readFile()
    const sentinel = bytes.indexOf(FUSE_SENTINEL)
    const header = sentinel + FUSE_SENTINEL.length
    const wire = header + 2
    // This package uses the already installed Electron for the current architecture, with one v1 fuse wire.
    if (sentinel < 0 || bytes.indexOf(FUSE_SENTINEL, header) !== -1 || bytes[header] !== 1)
      throw new Error('无法识别本机 Electron 的 v1 安全开关。')
    const length = bytes[header + 1] ?? 0
    if (length < 4 || wire + length > bytes.length) throw new Error('Electron 安全开关数据不完整。')
    const values = bytes.subarray(wire, wire + length)
    for (const index of NODE_FUSES) {
      const value = values[index]
      if (value !== FUSE_OFF && (operation === 'verify' || value !== FUSE_ON)) throw new Error('Electron 的 Node 调试入口未能关闭。')
      values[index] = FUSE_OFF
    }
    if (operation === 'disable') {
      if ((await file.write(values, 0, values.length, wire)).bytesWritten !== values.length) throw new Error('Electron 安全开关未写完整。')
      await file.sync()
    }
  } finally {
    await file.close()
  }
}

async function signLocalElectronApp(app: string, temporary: string): Promise<void> {
  const helper = join(temporary, 'AdHocHelper.plist')
  const entitlements = join(temporary, 'AdHocElectron.plist')
  await writeFile(helper, electronEntitlements({ adHoc: true }))
  await writeFile(entitlements, electronEntitlements({ adHoc: true, microphone: true }))
  const helperFlags = ['--options', 'runtime', '--entitlements', helper]
  const electronFlags = ['--options', 'runtime', '--entitlements', entitlements]
  const frameworks = join(app, 'Contents/Frameworks')
  // Electron's installed archive lacks resource seals on its bundles. Seal each framework version and helper
  // before the outer application records their signatures. The standalone binaries inside them are already signed.
  for (const entry of await readdir(frameworks, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(frameworks, entry.name)
    if (entry.name.endsWith('.framework')) {
      const versions = join(path, 'Versions')
      for (const version of await readdir(versions, { withFileTypes: true })) {
        if (version.isDirectory()) await signAdHoc(join(versions, version.name))
      }
    } else if (entry.name.endsWith('.app')) {
      await signAdHoc(path, helperFlags)
    }
  }
  await signAdHoc(app, electronFlags)
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { env: {}, timeout: 30_000, maxBuffer: 1024 * 1024 })
}

/** Copies only the installed runtime tools, retaining their exact versions and licenses. No registry access. */
async function copyTool(name: string, root: string, from = import.meta.url): Promise<string> {
  const folder = dirname(await realpath(createRequire(from).resolve(`${name}/package.json`)))
  await cp(folder, join(root, 'node_modules', name), {
    recursive: true,
    dereference: true,
    filter: path => !path.includes('/node_modules/', folder.length),
  })
  return join(folder, 'package.json')
}

async function copyBundledLicenses(inputs: string[], root: string): Promise<void> {
  const packages = new Set<string>()
  for (const input of inputs) {
    if (!input.includes('node_modules/')) continue
    let folder = dirname(resolve(REPOSITORY_ROOT, input))
    while (folder.includes('/node_modules/')) {
      const metadata = await readFile(join(folder, 'package.json'), 'utf8').then(
        text => JSON.parse(text) as { name?: unknown; version?: unknown },
        () => undefined,
      )
      if (metadata && typeof metadata.name === 'string' && typeof metadata.version === 'string') {
        packages.add(folder)
        break
      }
      folder = dirname(folder)
    }
  }
  for (const folder of packages) {
    const value = z
      .object({ name: z.string(), version: z.string() })
      .parse(JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')))
    const destination = join(root, 'licenses/bundled', `${value.name.replaceAll('/', '__')}@${value.version}`)
    await mkdir(destination, { recursive: true })
    for (const name of await readdir(folder))
      if (/^(?:licen[sc]e|copying|notice)(?:\.|$)/iu.test(name)) await cp(join(folder, name), join(destination, name), { recursive: true })
  }
}

async function packageDesktop(): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('Latch.app 的打包只支持 macOS')
  // Checked before anything is copied: a release without the owner's identity and notary profile fails closed.
  const release = releaseSigning(process.argv.slice(2), process.env)
  // A released build that cannot find its updates stays on its version for good: no release without the update key.
  const updates = release ? releaseUpdateSource() : undefined
  const team = option('--presence-team')
  if (team) presenceIdentity(team)
  const output = resolve(option('--out') ?? join(REPOSITORY_ROOT, 'out', 'Latch.app'))
  const artifacts = option('--artifacts')
  if (
    await access(output).then(
      () => true,
      () => false,
    )
  )
    throw new Error('输出路径已存在；请使用新的 --out <Latch.app> 路径')
  const manifest = Manifest.parse(JSON.parse(await readFile(join(REPOSITORY_ROOT, 'package.json'), 'utf8')))
  const nativeFiles = [
    'latch-presence',
    'latch-network',
    'latch-files',
    'latch-home',
    'latch-pty',
    'latch-simulator',
    'latch-native-tls',
    'latch-dictation',
  ]
  for (const file of nativeFiles) {
    const path = join(REPOSITORY_ROOT, 'dist/native', file)
    await access(path, constants.X_OK)
    await requireMinimumSystem(path, file)
  }
  await access(join(REPOSITORY_ROOT, 'dist/web/index.html'))
  await mkdir(dirname(output), { recursive: true })
  const temporary = await mkdtemp(join(dirname(output), '.latch-package-'))
  try {
    const app = join(temporary, 'Latch.app')
    const electron = require('electron') as string
    await cp(resolve(dirname(electron), '../..'), app, { recursive: true, dereference: false, verbatimSymlinks: true })
    const contents = join(app, 'Contents')
    const resources = join(contents, 'Resources')
    const root = join(resources, 'app')
    await rm(join(resources, 'default_app.asar'), { force: true })
    await mkdir(join(root, 'dist'), { recursive: true })
    await mkdir(join(resources, 'bin'), { recursive: true })
    await writeFile(
      join(root, 'package.json'),
      `${JSON.stringify(
        {
          ...manifest,
          type: 'module',
          main: 'apps/desktop/src/main.cjs',
          exports: {
            '.': './dist/host/index.js',
            './plugin-sdk': './dist/core/plugins.js',
            './harness-sdk': './dist/core/harness.js',
            './package.json': './package.json',
          },
        },
        null,
        2,
      )}\n`,
    )
    const bundle = await hostBundleOptions({ packaged: true, release: release !== undefined, ...(team ? { presenceTeam: team } : {}) })
    const built = await build({
      ...bundle,
      absWorkingDir: REPOSITORY_ROOT,
      entryPoints: {
        start: 'apps/host/scripts/start.ts',
        latch: 'apps/host/scripts/latch.ts',
        'desktop-launch': 'apps/host/scripts/desktop-launch.ts',
        'host/index': 'apps/host/src/server.ts',
        'core/plugins': 'src/plugin-sdk.ts',
        'core/harness': 'src/harness-sdk.ts',
        'harness/ui-validator': 'packages/harness-acp/src/ui-validator.ts',
      },
      outdir: join(root, 'dist'),
      sourcemap: false,
      metafile: true,
    })
    await copyBundledLicenses(Object.keys(built.metafile!.inputs), root)
    await cp(join(REPOSITORY_ROOT, 'dist/web'), join(root, 'dist/web'), { recursive: true })
    const indexPath = join(root, 'dist/web/index.html')
    const index = await readFile(indexPath, 'utf8')
    const sourceMarker = 'data-latch-distribution="source"'
    if (!index.includes(sourceMarker)) throw new Error('网页产物缺少命令行分发标记，请重新构建网页。')
    await writeFile(indexPath, index.replace(sourceMarker, 'data-latch-distribution="installed"'))
    await mkdir(join(root, 'dist/native'), { recursive: true })
    for (const file of nativeFiles) await copyFile(join(REPOSITORY_ROOT, 'dist/native', file), join(root, 'dist/native', file))
    // The desktop modules use only Node, Electron, and one another. No source workspace or development dependencies ship.
    const desktop = join(root, 'apps/desktop/src')
    await mkdir(desktop, { recursive: true })
    for (const file of await readdir(join(REPOSITORY_ROOT, 'apps/desktop/src'))) {
      if (file.endsWith('.cjs')) await copyFile(join(REPOSITORY_ROOT, 'apps/desktop/src', file), join(desktop, file))
    }
    // Before signing, so the feed address and key are under the app's seal like the rest of its code.
    if (updates) await writeFile(join(desktop, 'update-source.cjs'), updateSourceModule(updates))
    await mkdir(join(root, 'apps/web/public'), { recursive: true })
    await copyFile(join(REPOSITORY_ROOT, 'apps/web/public/icon.png'), join(root, 'apps/web/public/icon.png'))
    const iconset = join(temporary, 'Latch.iconset')
    await mkdir(iconset)
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2])
        await run(
          '/usr/bin/sips',
          [
            '-z',
            String(size * scale),
            String(size * scale),
            join(REPOSITORY_ROOT, 'apps/web/public/icon.png'),
            '--out',
            join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`),
          ],
          { env: {}, maxBuffer: 16 * 1024 },
        )
    }
    await run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'Latch.icns')], { env: {} })
    await copyFile(join(REPOSITORY_ROOT, 'LICENSE'), join(root, 'LICENSE'))
    const esbuild = await copyTool('esbuild', root)
    await copyTool(`@esbuild/${process.platform}-${process.arch}`, root, esbuild)
    const typescript = await copyTool('typescript', root)
    await copyTool(`@typescript/typescript-${process.platform}-${process.arch}`, root, typescript)
    const react = await copyTool('@types/react', root)
    await copyTool('csstype', root, react)
    const cli = join(resources, 'bin/latch')
    await compile(join(REPOSITORY_ROOT, 'native/macos/LatchCLI.swift'), cli)
    await chmod(cli, 0o755)
    await signAdHoc(cli, ['--options', 'runtime', '--identifier', 'codes.latch.cli'])
    // The Host's own Node, found first by the launcher above. Node.js's release signature carries entitlements a
    // process holding secrets must not have (get-task-allow, DYLD variables, no library validation), so it is signed
    // again with JIT alone, which is all V8 needs; the release signing keeps this identifier and entitlement.
    const runtime = await ensureBundledNode()
    const node = join(resources, 'bin/node')
    await copyFile(runtime.node, node)
    await chmod(node, 0o755)
    const jit = join(temporary, 'NodeJit.plist')
    await writeFile(
      jit,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
  </dict>
</plist>
`,
    )
    await signAdHoc(node, ['--options', 'runtime', '--identifier', 'codes.latch.node', '--entitlements', jit])
    const nodeLicense = join(root, 'licenses/bundled', `node@${runtime.version}`)
    await mkdir(nodeLicense, { recursive: true })
    await copyFile(runtime.license, join(nodeLicense, 'LICENSE'))
    if (team) {
      const identity = join(temporary, 'ReleaseTeam.swift')
      await writeFile(identity, `enum ReleaseTeam { static let id = "${team}" }\n`)
      await compile(join(REPOSITORY_ROOT, 'native/macos/LatchPresenceLaunch.swift'), join(root, 'dist/native/latch-presence-launch'), [
        identity,
        join(REPOSITORY_ROOT, 'native/macos/LatchPresenceChild.swift'),
        '-framework',
        'Security',
      ])
      // The Host checks the launcher by this identifier. The linker's own signature names the file instead, and the
      // release signing keeps whatever identifier it finds.
      await signAdHoc(join(root, 'dist/native/latch-presence-launch'), [
        '--options',
        'runtime',
        '--identifier',
        'codes.latch.presence-launch',
      ])
    }
    await rename(join(contents, 'MacOS/Electron'), join(contents, 'MacOS/Latch'))
    await writeInfoPlist(join(contents, 'Info.plist'), {
      CFBundleName: 'Latch',
      CFBundleDisplayName: 'Latch',
      CFBundleIdentifier: 'codes.latch.desktop',
      CFBundleExecutable: 'Latch',
      CFBundleIconFile: 'Latch.icns',
      CFBundleVersion: manifest.version,
      CFBundleShortVersionString: manifest.version,
      LSMinimumSystemVersion: MACOS_MINIMUM,
      NSMicrophoneUsageDescription: '用麦克风把你说的话转成聊天草稿。',
      NSSpeechRecognitionUsageDescription: '在这台 Mac 上把你说的话转成聊天草稿。',
    })
    await electronNodeFuses(contents, 'disable')
    // The local package is ad-hoc signed and touches no identity or keychain. `--release` signs with the owner's
    // Developer ID named in the environment and notarizes with their stored notary profile.
    if (release) await signForRelease(app, release, temporary)
    else await signLocalElectronApp(app, temporary)
    await electronNodeFuses(contents, 'verify')
    if (release) await notarize(app, release, temporary)
    await rename(app, output)
    if (artifacts) {
      const files = await writeArtifacts(output, resolve(artifacts), { version: manifest.version, ...(release ? { release } : {}) })
      console.log(`已生成安装包：${files.join('、')}`)
    }
    console.log(
      release
        ? `已生成 Developer ID 签名并完成公证的应用：${output}`
        : `已生成 ad-hoc 签名的本机应用：${output}${team ? '（发布身份组件尚需所有者签名）' : ''}`,
    )
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

await packageDesktop()
