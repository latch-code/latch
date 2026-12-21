import { execFile } from 'node:child_process'
import { createHash, type KeyObject } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { RELEASE_TEAM, releaseUpdateSource } from '@latch-code/host/update-feed'

// The checks a release has to pass, against the updater an installed app runs. They need a release to look at:
//   LATCH_RELEASE_ARTIFACTS=<folder>  the four files of one release, built on this Mac or downloaded from GitHub;
//   LATCH_RELEASE_LIVE=1              the feed installed apps read right now, over the network.
// LATCH_RELEASE_TAG=v<x.y.z> also pins the version either one must carry.
const artifacts = process.env.LATCH_RELEASE_ARTIFACTS
const live = process.env.LATCH_RELEASE_LIVE === '1'
const tag = process.env.LATCH_RELEASE_TAG

interface Release {
  version: string
  expiresAt: string
  asset: { url: string; sha512: string; size: number }
}
const updates = createRequire(import.meta.url)('../src/updater.cjs') as {
  publicKeyFrom(base64: string): KeyObject
  verifyFeed(
    text: string,
    options: { publicKey: KeyObject; platform: string; arch: string; feedOrigin: string; assetBase: string; now?: number },
  ): { ok: boolean; code?: string; release?: Release }
  createFeedSource(options: {
    feedUrl: string
    publicKey: string
    platform: string
    arch: string
    cacheDir: string
    redirectHosts: readonly string[]
    assetBase: string
  }): { latest(): Promise<Release> }
}

const run = promisify(execFile)
const ARCH = 'arm64'
/** A feed this close to its end is renewed now: past it, every installed app stops seeing updates. */
const RENEW_WITHIN_DAYS = 21
const tools = { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir() }, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 }
/** Developer ID Application, issued by Apple's Developer ID CA, to the owner's team. */
const SIGNED_BY_OWNER = `=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${RELEASE_TEAM}"`

const cleanup: Array<() => Promise<unknown>> = []
afterAll(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean()
})

async function digest(algorithm: 'sha256' | 'sha512', path: string): Promise<string> {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function daysLeft(release: Release): number {
  return (Date.parse(release.expiresAt) - Date.now()) / 86_400_000
}

describe.skipIf(!artifacts)('the files of a release', () => {
  const folder = artifacts ?? ''
  const source = releaseUpdateSource()
  const zip = join(folder, `Latch-${ARCH}.zip`)
  const dmg = join(folder, `Latch-${ARCH}.dmg`)

  async function feed(): Promise<Release> {
    const result = updates.verifyFeed(await readFile(join(folder, 'latch-update.json'), 'utf8'), {
      publicKey: updates.publicKeyFrom(source.publicKey),
      platform: 'darwin',
      arch: ARCH,
      feedOrigin: new URL(source.feedUrl).origin,
      assetBase: source.assetBase,
    })
    expect(result).toMatchObject({ ok: true })
    return result.release!
  }

  it('carry a feed the updater accepts, for this version, with time left', async () => {
    const release = await feed()
    if (tag) expect(`v${release.version}`).toBe(tag)
    expect(daysLeft(release)).toBeGreaterThan(RENEW_WITHIN_DAYS)
  })

  it('carry the archive the feed describes and the checksums of both downloads', async () => {
    const release = await feed()
    expect(release.asset.url).toBe(`${source.assetBase}v${release.version}/Latch-${ARCH}.zip`)
    expect((await stat(zip)).size).toBe(release.asset.size)
    expect(await digest('sha512', zip)).toBe(release.asset.sha512)
    expect(await readFile(join(folder, 'SHA256SUMS'), 'utf8')).toBe(
      `${await digest('sha256', dmg)}  Latch-${ARCH}.dmg\n${await digest('sha256', zip)}  Latch-${ARCH}.zip\n`,
    )
  })

  // What the updater installs is the app inside the archive, so that copy is the one looked at.
  it.skipIf(process.platform !== 'darwin')(
    'hold an app of that version, signed by the owner, notarized, that reads this feed',
    async () => {
      const release = await feed()
      const extracted = await mkdtemp(join(tmpdir(), 'latch-release-'))
      cleanup.push(() => rm(extracted, { recursive: true, force: true }))
      await run('/usr/bin/ditto', ['-x', '-k', zip, extracted], tools)
      const app = join(extracted, 'Latch.app')
      const plist = join(app, 'Contents/Info.plist')
      const read = async (key: string) => (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], tools)).stdout.trim()
      // A feed that names another version than the app reports would offer the same update for ever.
      expect(await read('CFBundleShortVersionString')).toBe(release.version)
      expect(await read('CFBundleIdentifier')).toBe('codes.latch.desktop')

      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R${SIGNED_BY_OWNER}`, app], tools)
      await run('/usr/bin/xcrun', ['stapler', 'validate', app], tools)
      const assessed = await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', app], tools)
      expect(`${assessed.stdout}${assessed.stderr}`).toContain('source=Notarized Developer ID')

      // dyld drops a library injected through the environment only for a hardened program under System Integrity
      // Protection. GitHub's runners have it off, so this holds where the release is built, before its tag.
      const hostile = { PATH: '/usr/bin:/bin', DYLD_INSERT_LIBRARIES: '/does-not-exist' }
      const systemDropsInjectedLibraries = await run('/usr/bin/true', [], { env: hostile, timeout: 10_000 }).then(
        () => true,
        () => false,
      )
      if (systemDropsInjectedLibraries) {
        const data = await mkdtemp(join(tmpdir(), 'latch-release-cli-'))
        cleanup.push(() => rm(data, { recursive: true, force: true }))
        const help = await run(join(app, 'Contents/Resources/bin/latch'), ['--help', '--data-dir', data], {
          cwd: data,
          env: hostile,
          timeout: 90_000,
          maxBuffer: 64 * 1024,
        })
        expect(help.stdout).toContain('用法：latch <命令>')
      }

      const packaged = createRequire(import.meta.url)(join(app, 'Contents/Resources/app/apps/desktop/src/update-source.cjs')) as unknown
      expect(packaged).toEqual(source)

      // Dictation's helper asks for the microphone in the app's name: without the entitlement macOS refuses it with no
      // prompt, and without the two texts it has nothing to show. Electron's stock requests are for nothing Latch does.
      const entitled = await run('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', app], tools)
      expect(entitled.stdout).toContain('com.apple.security.device.audio-input')
      const info = JSON.parse((await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], tools)).stdout) as Record<
        string,
        unknown
      >
      const usage = Object.keys(info).filter(key => key.endsWith('UsageDescription'))
      expect(usage.toSorted()).toEqual([
        'NSLocalNetworkUsageDescription',
        'NSMicrophoneUsageDescription',
        'NSSpeechRecognitionUsageDescription',
      ])
    },
    900_000,
  )

  it.skipIf(process.platform !== 'darwin')(
    'hold a disk image signed by the owner and notarized',
    async () => {
      await run('/usr/bin/codesign', ['--verify', '--strict', `-R${SIGNED_BY_OWNER}`, dmg], tools)
      await run('/usr/bin/xcrun', ['stapler', 'validate', dmg], tools)
      await run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', dmg], tools)
    },
    300_000,
  )
})

describe.skipIf(!live)('the feed installed apps read', () => {
  it('is reachable the way the app reaches it, accepted, and not about to expire', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'latch-feed-'))
    cleanup.push(() => rm(cacheDir, { recursive: true, force: true }))
    const release = await updates.createFeedSource({ ...releaseUpdateSource(), platform: 'darwin', arch: ARCH, cacheDir }).latest()
    if (tag) expect(`v${release.version}`).toBe(tag)
    expect(daysLeft(release)).toBeGreaterThan(RENEW_WITHIN_DAYS)
  }, 120_000)
})
