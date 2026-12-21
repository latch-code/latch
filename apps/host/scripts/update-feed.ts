import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { PLUGIN_PACKAGE_FORMATS } from '../src/plugin-packages.ts'
import { HOST_PROTOCOL } from '../src/update-window.ts'
import { REPOSITORY_ROOT } from './host-bundle.ts'

/**
 * Where a released Latch.app looks for updates: the signed feed and the archive are files of this project's GitHub
 * Releases. Each released build carries these values, so changing any of them strands the builds already installed.
 */
const REPOSITORY = 'latch-code/latch'
export const UPDATE_FEED_NAME = 'latch-update.json'
const UPDATE_FEED_URL = `https://github.com/${REPOSITORY}/releases/latest/download/${UPDATE_FEED_NAME}`
export const UPDATE_ASSET_BASE = `https://github.com/${REPOSITORY}/releases/download/`
/** A release download answers with a redirect to GitHub's file store; it has used both of these names. */
const UPDATE_REDIRECT_HOSTS: readonly string[] = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']
/**
 * The owner's Ed25519 release key, public half, as base64 SPKI DER (`pnpm release:feed -- key` prints it). The private
 * half never enters the repository. Null until the owner has made the key: no release is built without it.
 */
export const UPDATE_PUBLIC_KEY: string | null = 'MCowBQYDK2VwAyEApIdqXRc/mYZz9886H/RJB1rvp4G1XsYUeq+dGLNDdrA='
/**
 * The Apple Developer Team that signs releases. Public, like the key above: it is in every signature. The disk image is
 * not covered by the feed's signature, so this is what ties a downloaded one to the owner when a release is checked.
 */
export const RELEASE_TEAM = '63F8B7HD5F'

/** A feed is refused after this long, so an old signed one cannot hold updates back forever; the owner signs it again before. */
export const FEED_VALID_DAYS = 90
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u
export const NOTES_LIMIT = 4_000

export interface UpdateSource {
  feedUrl: string
  publicKey: string
  signed: true
  redirectHosts: readonly string[]
  assetBase: string
}

/** What a release build's `update-source.cjs` holds; throws while the release key is not in the repository. */
export function releaseUpdateSource(publicKey: string | null = UPDATE_PUBLIC_KEY): UpdateSource {
  if (!publicKey)
    throw new Error(
      '正式发布需要更新公钥：请先运行 pnpm release:feed -- key --out <仓库外的新文件>，再把它打印的公钥写入 apps/host/scripts/update-feed.ts 的 UPDATE_PUBLIC_KEY。',
    )
  publicKeyOf(publicKey)
  return { feedUrl: UPDATE_FEED_URL, publicKey, signed: true, redirectHosts: UPDATE_REDIRECT_HOSTS, assetBase: UPDATE_ASSET_BASE }
}

/** The packaged `apps/desktop/src/update-source.cjs`, replacing the source copy that carries nothing. */
export function updateSourceModule(source: UpdateSource): string {
  return `'use strict'\n// Written by pnpm package:desktop -- --release. See the source copy for what these mean.\nmodule.exports = Object.freeze(${JSON.stringify(
    source,
    null,
    2,
  )})\n`
}

function publicKeyOf(base64: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('更新公钥必须是 Ed25519。')
  return key
}

export interface FeedRelease {
  version: string
  notes: { 'zh-CN': string; en: string }
  minHostProtocol: number
  host: { version: string; protocol: number }
  pluginApi: { formats: number[] }
  assets: Array<{ platform: 'darwin'; arch: string; url: string; sha512: string; size: number }>
  publishedAt: string
  expiresAt: string
}

async function sha512(path: string): Promise<string> {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function expiry(now: number, validDays: number): string {
  if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) throw new Error('--valid-days 必须是 1 到 365 的整数。')
  return new Date(now + validDays * 86_400_000).toISOString()
}

/** The release as the updater reads it: this version's archive on its own GitHub Release, and what its Host speaks. */
export async function feedRelease(input: {
  version: string
  archive: string
  arch: string
  notes: { 'zh-CN': string; en: string }
  now?: number
  validDays?: number
}): Promise<FeedRelease> {
  if (!VERSION.test(input.version)) throw new Error(`版本 ${input.version} 不是稳定的 x.y.z。`)
  for (const text of Object.values(input.notes)) if (text.length > NOTES_LIMIT) throw new Error(`更新说明最多 ${NOTES_LIMIT} 个字符。`)
  const now = input.now ?? Date.now()
  const name = `Latch-${input.arch}.zip`
  return {
    version: input.version,
    notes: input.notes,
    minHostProtocol: HOST_PROTOCOL,
    host: { version: input.version, protocol: HOST_PROTOCOL },
    pluginApi: { formats: [...PLUGIN_PACKAGE_FORMATS] },
    assets: [
      {
        platform: 'darwin',
        arch: input.arch,
        url: `${UPDATE_ASSET_BASE}v${input.version}/${name}`,
        sha512: await sha512(input.archive),
        size: (await stat(input.archive)).size,
      },
    ],
    publishedAt: new Date(now).toISOString(),
    expiresAt: expiry(now, input.validDays ?? FEED_VALID_DAYS),
  }
}

/** `{ payload, sig }`: the release as JSON and an Ed25519 signature over those bytes, checked against `publicKey`. */
export function signFeed(release: FeedRelease, privateKey: KeyObject, publicKey: string): string {
  checkReleaseKey(privateKey, publicKey)
  const payload = Buffer.from(JSON.stringify(release))
  const signature = sign(null, payload, privateKey)
  return `${JSON.stringify({ payload: payload.toString('base64'), sig: signature.toString('base64') })}\n`
}

/** Throws unless the private key is the pair of the public one: found before a build, not after it. */
export function checkReleaseKey(privateKey: KeyObject, publicKey: string): void {
  const probe = Buffer.from('latch-release-key')
  if (!verify(null, probe, publicKeyOf(publicKey), sign(null, probe, privateKey))) throw new Error('这把私钥与仓库里的更新公钥不是一对。')
}

/** The release inside a feed this key signed, for signing again with a later expiry. */
export function readFeed(text: string, publicKey: string): FeedRelease {
  const document = JSON.parse(text) as { payload?: unknown; sig?: unknown }
  if (typeof document.payload !== 'string' || typeof document.sig !== 'string') throw new Error('更新源格式不对。')
  const payload = Buffer.from(document.payload, 'base64')
  if (!verify(null, payload, publicKeyOf(publicKey), Buffer.from(document.sig, 'base64'))) throw new Error('更新源的签名与更新公钥不符。')
  return JSON.parse(payload.toString('utf8')) as FeedRelease
}

export function renewFeed(release: FeedRelease, options: { now?: number; validDays?: number } = {}): FeedRelease {
  return { ...release, expiresAt: expiry(options.now ?? Date.now(), options.validDays ?? FEED_VALID_DAYS) }
}

async function outsideRepository(path: string): Promise<string> {
  const absolute = resolve(path)
  const folder = await realpath(dirname(absolute))
  const root = await realpath(REPOSITORY_ROOT)
  if (folder === root || folder.startsWith(root + sep)) throw new Error('私钥文件不能放在仓库目录里。')
  return absolute
}

/** Makes the release key in a new 0600 file outside the repository and returns the public half. The private half is never printed. */
export async function createReleaseKey(path: string): Promise<string> {
  const absolute = await outsideRepository(path)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const file = await open(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    await file.writeFile(privateKey.export({ format: 'pem', type: 'pkcs8' }))
    await file.sync()
  } finally {
    await file.close()
  }
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
}

/** The owner's private key: their own regular file, readable by nobody else, outside the repository. */
export async function readReleaseKey(path: string): Promise<KeyObject> {
  const absolute = await outsideRepository(path)
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    const link = await lstat(absolute)
    if (!info.isFile() || !link.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new Error('私钥文件必须是你自己的普通文件，权限为 0600。')
    const key = createPrivateKey({ key: await file.readFile('utf8'), format: 'pem' })
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('私钥必须是 Ed25519。')
    return key
  } finally {
    await file.close()
  }
}
