import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { BUNDLED_NODE, ensureBundledNode } from '../scripts/bundled-node.ts'
import {
  BONJOUR_SERVICES,
  electronEntitlements,
  LOCAL_NETWORK_USAGE,
  notaryRefusal,
  releaseSigning,
  signingOrder,
  writeArtifacts,
  writeInfoPlist,
} from '../scripts/desktop-release.ts'
import { hostBundleOptions } from '../scripts/host-bundle.ts'
import { pluginManifestSchema } from '../src/plugin-packages.ts'
import { MACOS_MINIMUM, swiftTarget } from '../scripts/native-target.ts'
import {
  createReleaseKey,
  feedRelease,
  readFeed,
  readReleaseKey,
  releaseUpdateSource,
  renewFeed,
  signFeed,
  UPDATE_ASSET_BASE,
  updateSourceModule,
} from '../scripts/update-feed.ts'

const run = promisify(execFile)
const cleanup: string[] = []
afterEach(async () => {
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true })
})
const identity = 'Developer ID Application: Example Person (ABCDE12345)'

it('builds the local package without --release and refuses a release without the owner’s identity or notary profile', () => {
  expect(releaseSigning(['--out', '/tmp/Latch.app'], { LATCH_SIGN_IDENTITY: identity })).toBeUndefined()
  const argv = ['--release', '--presence-team', 'ABCDE12345']
  expect(() => releaseSigning(argv, {})).toThrow('LATCH_SIGN_IDENTITY')
  expect(() => releaseSigning(argv, { LATCH_SIGN_IDENTITY: '  ' })).toThrow('LATCH_SIGN_IDENTITY')
  expect(() => releaseSigning(argv, { LATCH_SIGN_IDENTITY: '-' })).toThrow('Developer ID Application')
  expect(() => releaseSigning(argv, { LATCH_SIGN_IDENTITY: 'Apple Development: Example (ABCDE12345)' })).toThrow('Developer ID')
  expect(() => releaseSigning(argv, { LATCH_SIGN_IDENTITY: identity })).toThrow('LATCH_NOTARY_PROFILE')
  expect(() => releaseSigning(argv, { LATCH_SIGN_IDENTITY: identity, LATCH_NOTARY_PROFILE: 'a b' })).toThrow('LATCH_NOTARY_PROFILE')
  expect(() => releaseSigning(['--release'], { LATCH_SIGN_IDENTITY: identity, LATCH_NOTARY_PROFILE: 'latch' })).toThrow('--presence-team')
  expect(() =>
    releaseSigning(['--release', '--presence-team', 'ZZZZZ99999'], { LATCH_SIGN_IDENTITY: identity, LATCH_NOTARY_PROFILE: 'latch' }),
  ).toThrow('Team ID 不一致')
  expect(() => releaseSigning(['--release=yes'], { LATCH_SIGN_IDENTITY: identity, LATCH_NOTARY_PROFILE: 'latch' })).toThrow('不带值')
  expect(() => releaseSigning(['--release', '--release'], { LATCH_SIGN_IDENTITY: identity, LATCH_NOTARY_PROFILE: 'latch' })).toThrow(
    '只能出现一次',
  )
  expect(releaseSigning(argv, { LATCH_SIGN_IDENTITY: identity, LATCH_NOTARY_PROFILE: 'latch-notary' })).toEqual({
    identity,
    notaryProfile: 'latch-notary',
  })
  const sha = 'A'.repeat(40)
  expect(releaseSigning(argv, { LATCH_SIGN_IDENTITY: sha, LATCH_NOTARY_PROFILE: 'latch' })).toEqual({
    identity: sha,
    notaryProfile: 'latch',
  })
})

it.skipIf(process.platform !== 'darwin')('writes the Local Network description and the Bonjour type into Info.plist', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'latch-plist-'))
  cleanup.push(folder)
  const plist = join(folder, 'Info.plist')
  await writeFile(
    plist,
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleName</key><string>Electron</string>'
      // Electron's stock requests: a permission Latch never uses must not be on offer under its name.
      + '<key>NSCameraUsageDescription</key><string>This app needs access to the camera</string>'
      + '<key>NSAudioCaptureUsageDescription</key><string>This app needs access to audio capture</string></dict></plist>\n',
  )
  await writeInfoPlist(plist, { CFBundleName: 'Latch' })
  const { stdout } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { env: {} })
  expect(JSON.parse(stdout)).toEqual({
    CFBundleName: 'Latch',
    NSLocalNetworkUsageDescription: LOCAL_NETWORK_USAGE,
    NSBonjourServices: BONJOUR_SERVICES,
  })
  expect(BONJOUR_SERVICES).toEqual(['_latch._tcp', '_ssh._tcp'])
})

it('lets only the app record, since macOS answers dictation’s helper by the app that started it', () => {
  const helper = electronEntitlements()
  const app = electronEntitlements({ microphone: true })
  expect(helper).toContain('com.apple.security.cs.allow-jit')
  expect(helper).not.toContain('com.apple.security.device')
  expect(helper).not.toContain('disable-library-validation')
  expect(app).toContain('<key>com.apple.security.device.audio-input</key>\n    <true/>')
  // Only an ad-hoc package loads frameworks without a Team ID.
  expect(app).not.toContain('disable-library-validation')
  expect(electronEntitlements({ adHoc: true })).toContain('com.apple.security.cs.disable-library-validation')
})

it('calls only the Host of a release package a release', async () => {
  const flag = async (options: Parameters<typeof hostBundleOptions>[0]) => (await hostBundleOptions(options)).define?.__LATCH_RELEASE__
  expect(await flag({ packaged: true, release: true })).toBe('true')
  expect(await flag({ packaged: true })).toBe('false')
  expect(await flag({ release: true })).toBe('false')
  expect(await flag({})).toBe('false')
  // The Host reads it from the build alone, and calls itself a development build without it.
  const read = async () => {
    vi.resetModules()
    return (await import('../src/distribution.ts')).RELEASE
  }
  try {
    expect(await read()).toBe(false)
    vi.stubGlobal('__LATCH_RELEASE__', true)
    expect(await read()).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

it('signs every Mach-O piece inside out and skips links and other files', async () => {
  const app = join(await mkdtemp(join(tmpdir(), 'latch-sign-')), 'Latch.app')
  cleanup.push(join(app, '..'))
  const machO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
  const version = join(app, 'Contents/Frameworks/Electron Framework.framework/Versions/A')
  const helper = join(app, 'Contents/Frameworks/Latch Helper.app')
  for (const folder of [
    version,
    join(helper, 'Contents/MacOS'),
    join(app, 'Contents/MacOS'),
    join(app, 'Contents/Resources/app/dist/native'),
  ])
    await mkdir(folder, { recursive: true })
  await writeFile(join(version, 'Electron Framework'), machO)
  await mkdir(join(version, 'Helpers'), { recursive: true })
  await writeFile(join(version, 'Helpers/chrome_crashpad_handler'), machO)
  await mkdir(join(version, 'Libraries'), { recursive: true })
  await writeFile(join(version, 'Libraries/libffmpeg.dylib'), machO)
  await symlink('A', join(app, 'Contents/Frameworks/Electron Framework.framework/Versions/Current'))
  await writeFile(join(helper, 'Contents/MacOS/Latch Helper'), machO)
  await writeFile(join(app, 'Contents/MacOS/Latch'), machO)
  await writeFile(join(app, 'Contents/Resources/app/dist/native/latch-network'), machO)
  await writeFile(join(app, 'Contents/Resources/app/dist/native/README'), 'text')
  const order = await signingOrder(app)
  const local = (path: string) => path.slice(app.length + 1)
  // A bundle's own executable is signed with its bundle, never as a loose file.
  expect(order.files.map(local).toSorted()).toEqual(
    [
      'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler',
      'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
      'Contents/Resources/app/dist/native/latch-network',
    ].toSorted(),
  )
  // Deeper files before shallower ones, and a framework version and helper app after their own contents.
  expect(local(order.files.at(-1)!)).toBe('Contents/Resources/app/dist/native/latch-network')
  expect(order.bundles.map(local)).toEqual([
    'Contents/Frameworks/Electron Framework.framework/Versions/A',
    'Contents/Frameworks/Latch Helper.app',
  ])
})

it('refuses a Node.js archive whose SHA-256 is not the pinned one and leaves nothing in the cache', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'latch-node-cache-'))
  cleanup.push(cacheDir)
  let asked = ''
  await expect(
    ensureBundledNode({
      cacheDir,
      arch: 'arm64',
      fetchArchive: async url => {
        asked = url
        return new TextEncoder().encode('not the release archive')
      },
    }),
  ).rejects.toThrow(/SHA-256.*不符/u)
  expect(asked).toBe(`https://nodejs.org/dist/v${BUNDLED_NODE.version}/${BUNDLED_NODE.assets.arm64.file}`)
  expect(await readdir(cacheDir)).toEqual([])
  await expect(ensureBundledNode({ cacheDir, arch: 'riscv64' })).rejects.toThrow(/riscv64/u)
})

it('builds for this architecture at the minimum macOS', () => {
  expect(swiftTarget('arm64')).toEqual(['-target', `arm64-apple-macos${MACOS_MINIMUM}`])
  expect(swiftTarget('x64')).toEqual(['-target', `x86_64-apple-macos${MACOS_MINIMUM}`])
  expect(() => swiftTarget('ia32')).toThrow()
})

it.skipIf(process.platform !== 'darwin')(
  'writes a disk image with the app, the Applications link and the not-notarized note, an archive and their checksums',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'latch-artifacts-'))
    cleanup.push(folder)
    const app = join(folder, 'Latch.app')
    await mkdir(join(app, 'Contents/MacOS'), { recursive: true })
    await writeFile(
      join(app, 'Contents/Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Latch</string><key>CFBundleIdentifier</key><string>codes.latch.test</string></dict></plist>\n',
    )
    await copyFile('/usr/bin/true', join(app, 'Contents/MacOS/Latch'))
    await run('/usr/bin/codesign', ['--force', '--sign', '-', app], { env: {} })
    const directory = join(folder, 'artifacts')
    const files = await writeArtifacts(app, directory, { version: '1.2.3', arch: 'arm64' })
    expect(files.map(file => basename(file))).toEqual(['Latch-arm64.dmg', 'Latch-arm64.zip', 'SHA256SUMS'])
    const sums = await readFile(join(directory, 'SHA256SUMS'), 'utf8')
    for (const name of ['Latch-arm64.dmg', 'Latch-arm64.zip'])
      expect(sums).toContain(
        `${createHash('sha256')
          .update(await readFile(join(directory, name)))
          .digest('hex')}  ${name}\n`,
      )
    const mount = join(folder, 'mount')
    await mkdir(mount)
    await run('/usr/bin/hdiutil', [
      'attach',
      join(directory, 'Latch-arm64.dmg'),
      '-readonly',
      '-nobrowse',
      '-noautoopen',
      '-mountpoint',
      mount,
    ])
    try {
      expect((await readdir(mount)).filter(name => !name.startsWith('.')).toSorted()).toEqual(
        ['Applications', 'Latch.app', '首次打开请先读我 Read me first.txt'].toSorted(),
      )
      expect(await readlink(join(mount, 'Applications'))).toBe('/Applications')
    } finally {
      await run('/usr/bin/hdiutil', ['detach', mount])
    }
    await expect(writeArtifacts(app, directory, { version: '1.2.3' })).rejects.toThrow(/已存在/u)
  },
  120_000,
)

it('builds no release without the update key and writes the feed address, key and hosts into a release build', async () => {
  expect(() => releaseUpdateSource(null)).toThrow('UPDATE_PUBLIC_KEY')
  expect(() =>
    releaseUpdateSource(generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')),
  ).toThrow('Ed25519')
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const directory = await mkdtemp(join(tmpdir(), 'latch-update-source-'))
  cleanup.push(directory)
  const file = join(directory, 'update-source.cjs')
  await writeFile(file, updateSourceModule(releaseUpdateSource(publicKey)))
  expect(createRequire(import.meta.url)(file)).toEqual({
    feedUrl: 'https://github.com/latch-code/latch/releases/latest/download/latch-update.json',
    publicKey,
    signed: true,
    redirectHosts: ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'],
    assetBase: 'https://github.com/latch-code/latch/releases/download/',
  })
})

it('keeps the release key in a private file outside the repository and signs a feed only that key answers for', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'latch-release-key-'))
  cleanup.push(directory)
  await expect(createReleaseKey(join(import.meta.dirname, 'release.key'))).rejects.toThrow('仓库')
  const keyFile = join(directory, 'release.key')
  const publicKey = await createReleaseKey(keyFile)
  expect((await stat(keyFile)).mode & 0o777).toBe(0o600)
  await expect(createReleaseKey(keyFile)).rejects.toThrow()
  const privateKey = await readReleaseKey(keyFile)
  await chmod(keyFile, 0o644)
  await expect(readReleaseKey(keyFile)).rejects.toThrow('0600')

  const archive = join(directory, 'Latch-arm64.zip')
  await writeFile(archive, 'archive')
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const release = await feedRelease({ version: '0.2.0', archive, arch: 'arm64', notes: { 'zh-CN': '修复。', en: 'Fixes.' }, now })
  // Exactly the fields the desktop updater accepts (apps/desktop/src/updater.cjs parseRelease).
  expect(Object.keys(release).toSorted()).toEqual(
    ['assets', 'expiresAt', 'host', 'minHostProtocol', 'notes', 'pluginApi', 'publishedAt', 'version'].toSorted(),
  )
  expect(release.assets).toEqual([
    {
      platform: 'darwin',
      arch: 'arm64',
      url: `${UPDATE_ASSET_BASE}v0.2.0/Latch-arm64.zip`,
      sha512: createHash('sha512').update('archive').digest('hex'),
      size: 7,
    },
  ])
  expect(release.expiresAt).toBe('2027-03-01T00:00:00.000Z')
  // An installed app turns off every plugin whose format the feed leaves out: each format the Host loads has to be there.
  for (const formatVersion of [1, 2]) {
    const manifest = { formatVersion, id: 'notes', name: 'Notes', version: '1.0.0', description: 'Notes.' }
    expect(pluginManifestSchema.safeParse(manifest).error?.issues).toBeUndefined()
    expect(release.pluginApi.formats).toContain(formatVersion)
  }
  expect(
    pluginManifestSchema.safeParse({ formatVersion: 3, id: 'notes', name: 'Notes', version: '1.0.0', description: 'Notes.' }).success,
  ).toBe(false)
  expect(release.pluginApi.formats).not.toContain(3)
  await expect(feedRelease({ version: '0.2.0-beta.1', archive, arch: 'arm64', notes: { 'zh-CN': '', en: '' } })).rejects.toThrow('x.y.z')

  const feed = signFeed(release, privateKey, publicKey)
  const { payload, sig } = JSON.parse(feed) as { payload: string; sig: string }
  expect(verify(null, Buffer.from(payload, 'base64'), privateKey, Buffer.from(sig, 'base64'))).toBe(true)
  expect(readFeed(feed, publicKey)).toEqual(release)
  const other = generateKeyPairSync('ed25519')
  const otherPublic = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  expect(() => signFeed(release, other.privateKey, publicKey)).toThrow('不是一对')
  expect(() => readFeed(feed, otherPublic)).toThrow('签名')

  const later = renewFeed(readFeed(feed, publicKey), { now: Date.parse('2027-02-01T00:00:00.000Z'), validDays: 30 })
  expect(later).toEqual({ ...release, expiresAt: '2027-03-03T00:00:00.000Z' })
  expect(() => renewFeed(release, { validDays: 0 })).toThrow('--valid-days')
})

it('treats any notarization answer but Accepted as a refusal and lists what Apple found', () => {
  expect(notaryRefusal('{"id":"a","status":"Accepted"}', undefined)).toBeUndefined()
  expect(notaryRefusal('not json', undefined)).toContain('没有答复')
  const refusal = notaryRefusal(
    '{"id":"a","status":"Invalid"}',
    JSON.stringify({ issues: [{ path: 'Latch.zip/Latch.app/Contents/Resources/bin/node', message: 'The signature is not valid.' }] }),
  )
  expect(refusal).toContain('Invalid')
  expect(
    notaryRefusal('{"id":"a","status":"Rejected"}', '{"statusSummary":"Team is not yet configured for notarization.","issues":null}'),
  ).toContain('Team is not yet configured for notarization.')
  expect(refusal).toContain('Contents/Resources/bin/node: The signature is not valid.')
})
