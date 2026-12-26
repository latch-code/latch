import { MACOS_MINIMUM } from './native-target.ts'
import { RELEASE_ARCH } from './release-plan.ts'

/**
 * The Markdown of a version's GitHub Release page, made from what a release already has: its version, the notes signed
 * into the update feed and GitHub's own list of pull requests.
 */

const REPOSITORY = 'https://github.com/latch-code/latch'
/** Not thanked by name on their own release. */
const OWNER = 'Nirvana-Jie'
/** GitHub's list writes a bot with or without its `[bot]`. */
const BOT = /\[bot\]$|^(?:dependabot|renovate|github-actions|copilot)$/iu

interface Notes {
  readonly lead: string
  readonly items: ReadonlyArray<{ readonly title?: string; readonly text: string }>
  readonly after: readonly string[]
}

/** The update notes as they are written: a lead line, one `· Title: text` line for each change, then what to know before updating. */
function readNotes(text: string): Notes {
  const lines = text.split('\n').flatMap(line => line.trim() || [])
  const items: Array<{ title?: string; text: string }> = []
  const before: string[] = []
  const after: string[] = []
  for (const line of lines) {
    const item = /^[·•-]\s+(.+)$/u.exec(line)?.[1]
    if (item === undefined) (items.length ? after : before).push(line)
    else {
      const named = /^([^:：]{1,60})(?::\s|：)(.+)$/u.exec(item)
      items.push(named ? { title: named[1]!, text: named[2]! } : { text: item })
    }
  }
  return { lead: before.join(' '), items, after }
}

/** Who is thanked, with their pull requests, out of the list GitHub generates; and its comparison link. */
function readGenerated(text: string): { thanked: string[]; compare?: string } {
  const newcomers = new Set([...text.matchAll(/^\* @(\S+) made their first contribution in /gmu)].map(match => match[1]!))
  const pulls = new Map<string, string[]>()
  for (const [, author, number] of text.matchAll(/^\* .+ by @(\S+) in \S+\/pull\/(\d+)$/gmu))
    if (author !== OWNER && !BOT.test(author!)) pulls.set(author!, [...(pulls.get(author!) ?? []), `#${number}`])
  const compare = /^\*\*Full Changelog\*\*: (https:\/\/\S+)$/mu.exec(text)?.[1]
  return {
    thanked: [...pulls].map(
      ([author, numbers]) => `@${author} (${[...numbers, ...(newcomers.has(author) ? ['first contribution'] : [])].join(', ')})`,
    ),
    ...(compare ? { compare } : {}),
  }
}

/**
 * Notes are text: only `code` keeps a meaning in Markdown. The comment after an @ is what stops GitHub from notifying
 * whoever has that name; a backslash does not.
 */
const plain = (text: string): string =>
  text.replace(/`[^`]*`|[\\<>[\]*_~&]|@(?=\w)/gu, match => (match === '@' ? '@<!-- -->' : match.length > 1 ? match : `\\${match}`))

/** The notes start with what matters most: that many are on the page, the rest are a click away. */
const HEADLINES = 4

const MACOS = MACOS_MINIMUM.replace(/\.0$/u, '')
const IMAGE = `Latch-${RELEASE_ARCH}.dmg`

const list = (items: Notes['items'], colon: string): string =>
  items.map(({ title, text }) => `- ${title ? `**${plain(title)}**${colon}` : ''}${plain(text)}`).join('\n')
const quote = (lines: readonly string[]): string => lines.map(line => `> ${plain(line)}`).join('\n>\n')
const fold = (title: string, body: string): string => `<details>\n<summary>${title}</summary>\n\n${body}\n\n</details>`

/** The page's Markdown. `generated` is what GitHub's generate-notes API answers for this tag. */
export function releasePage(input: { version: string; notes: { 'zh-CN': string; en: string }; generated: string }): string {
  const { version } = input
  const en = readNotes(input.notes.en)
  const zh = readNotes(input.notes['zh-CN'])
  const { thanked, compare } = readGenerated(input.generated)
  const more = en.items.slice(HEADLINES)
  return `${[
    `### ${plain(en.lead)}`,
    list(en.items.slice(0, HEADLINES), ': '),
    ...(more.length ? [fold(`More changes (${more.length})`, list(more, ': '))] : []),
    // GitHub draws its alert box only at the top level of the page, so the folded language quotes plainly.
    fold('简体中文', [`**${plain(zh.lead)}**`, list(zh.items, '：'), ...(zh.after.length ? [quote(zh.after)] : [])].join('\n\n')),
    ...(en.after.length ? [`> [!IMPORTANT]\n${quote(en.after)}`] : []),
    [
      `**Mac** (Apple silicon, macOS ${MACOS} or later): [${IMAGE}](${REPOSITORY}/releases/download/v${version}/${IMAGE})`,
      `**Linux** (x64, arm64): \`npm install --global --ignore-scripts @latch-code/cli@${version}\``,
    ].join('  \n'),
    ...(thanked.length ? [`Thanks to ${new Intl.ListFormat('en').format(thanked)}.`] : []),
    [...(compare ? [`[Full changelog](${compare})`] : []), `[Contribute](${REPOSITORY}/blob/main/CONTRIBUTING.md)`].join(' · '),
  ].join('\n\n')}\n`
}
