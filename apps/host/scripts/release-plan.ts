import { z } from 'zod'

/** Every package.json that carries the product version; `pnpm release -- version` writes them together. */
export const VERSION_MANIFESTS = ['package.json', 'apps/desktop/package.json', 'apps/host/package.json'] as const
/** The only architecture a release is built for. */
export const RELEASE_ARCH = 'arm64'
export const RELEASE_RECORD = 'release.json'

const STABLE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u
const TAG = /^v(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/u

function parts(version: string): [number, number, number] {
  const match = STABLE.exec(version)
  if (!match) throw new Error(`版本 ${version} 不是稳定的 x.y.z。应用内更新只认稳定版本。`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(left: string, right: string): number {
  const a = parts(left),
    b = parts(right)
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1
  return 0
}

/** The product version, when every manifest states the same stable one. */
export function agreedVersion(versions: Readonly<Record<string, string>>): string {
  const distinct = [...new Set(Object.values(versions))]
  if (distinct.length !== 1)
    throw new Error(
      `版本不一致：${Object.entries(versions)
        .map(([file, version]) => `${file} 是 ${version}`)
        .join('，')}。运行 pnpm release -- version <x.y.z> 一起改。`,
    )
  parts(distinct[0]!)
  return distinct[0]!
}

export function tagOf(version: string): string {
  parts(version)
  return `v${version}`
}

export function checkTag(version: string, tag: string): void {
  if (tag !== tagOf(version)) throw new Error(`标签 ${tag} 与版本 ${version} 不符，应为 ${tagOf(version)}。`)
}

/** A release needs a version no tag has used and that is above every released one: the updater never goes back. */
export function checkUnreleased(version: string, tags: readonly string[]): void {
  const released = tags.filter(tag => TAG.test(tag)).map(tag => tag.slice(1))
  if (released.includes(version)) throw new Error(`标签 ${tagOf(version)} 已存在；发布过的版本不重发，请换一个更高的版本。`)
  const highest = released.sort(compareVersions).at(-1)
  if (highest && compareVersions(version, highest) < 0) throw new Error(`版本 ${version} 低于已发布的 ${highest}；应用不会降级。`)
}

/** The manifest text with its top-level version replaced; everything else, formatting included, is kept. */
export function withVersion(text: string, version: string): string {
  parts(version)
  const current = z.object({ version: z.string() }).parse(JSON.parse(text)).version
  const next = text.replace(/^( {2}"version": ")[^"]*(")/mu, `$1${version}$2`)
  if (z.object({ version: z.string() }).parse(JSON.parse(next)).version !== version) throw new Error(`没能改写版本 ${current}。`)
  return next
}

/** What `pnpm release -- build` leaves beside the files, so a later step knows which commit they are. */
export const ReleaseRecord = z.strictObject({
  version: z.string(),
  commit: z.string().regex(/^[0-9a-f]{40}$/u),
  arch: z.literal(RELEASE_ARCH),
  /** A rehearsal is built off the release commit rules and is never published. */
  rehearsal: z.boolean(),
})
export type ReleaseRecord = z.infer<typeof ReleaseRecord>

export const RELEASE_FILES = (arch: string): string[] => [`Latch-${arch}.dmg`, `Latch-${arch}.zip`, 'SHA256SUMS', 'latch-update.json']

/** What is already there when a draft is made: a run that failed half way is continued, not repeated. */
export interface DraftState {
  /** The commit the tag names in this checkout and on the remote, when it exists. */
  localTag?: string
  remoteTag?: string
  release?: 'draft' | 'published'
}

/** The commands that put a built release on GitHub as a draft, in order. Publishing the draft stays a separate step. */
export function draftCommands(
  record: ReleaseRecord,
  files: readonly string[],
  page: string,
  state: DraftState = {},
): Array<{ command: string; args: string[] }> {
  if (record.rehearsal) throw new Error('这是一次演练构建，不能发布。去掉 --rehearsal 在 main 的提交上重新构建。')
  const tag = tagOf(record.version)
  for (const commit of [state.localTag, state.remoteTag])
    if (commit && commit !== record.commit)
      throw new Error(`标签 ${tag} 已指向另一个提交；这个版本号已经用掉，请换一个更高的版本重新构建。`)
  if (state.release === 'published') throw new Error(`${tag} 已经发布；发布过的版本不重发。`)
  const commands: Array<{ command: string; args: string[] }> = []
  if (!state.localTag) commands.push({ command: 'git', args: ['tag', tag, record.commit] })
  if (!state.remoteTag) commands.push({ command: 'git', args: ['push', 'origin', `refs/tags/${tag}`] })
  commands.push(
    state.release === 'draft'
      ? { command: 'gh', args: ['release', 'upload', tag, '--clobber', ...files] }
      : {
          command: 'gh',
          args: ['release', 'create', tag, '--draft', '--verify-tag', '--notes-file', page, '--title', `Latch ${record.version}`, ...files],
        },
  )
  return commands
}
