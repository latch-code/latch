import { expect, it } from 'vitest'
import { releasePage } from '../scripts/release-page.ts'

const pull = (title: string, author: string, number: number) =>
  `* ${title} by @${author} in https://github.com/latch-code/latch/pull/${number}`
const compare = 'https://github.com/latch-code/latch/compare/v0.2.0...v0.3.0'
const generated = (...lines: string[]) => ["## What's Changed", ...lines, '', '', `**Full Changelog**: ${compare}`].join('\n')
const notes = {
  'zh-CN': '一句话。\n\n· 甲：一。\n· 乙：二。\n· 丙：三。\n· 丁：四。\n· 戊：五。\n\n旧版本打不开。',
  en: 'One line.\n\n· First: one.\n· Second: <b> for @someone and `@code`.\n· Third: three.\n· Fourth: four.\n· Fifth: five.\n\nOlder versions cannot open it.',
}
const page = (text: string) => releasePage({ version: '0.3.0', notes, generated: text })

it('shows the first changes and the warning, and folds the rest and the other language', () => {
  const text = page(generated())
  expect(text).toContain(`(${compare})`)
  expect(text).not.toContain('Thanks')
  const folds = [...text.matchAll(/<details>.*?<\/details>/gsu)].map(match => match[0])
  const shown = folds.reduce((rest, fold) => rest.replace(fold, ''), text)
  expect(shown).toContain('- **Fourth**: four.')
  expect(shown).toContain('> [!IMPORTANT]\n> Older versions cannot open it.')
  expect(shown).not.toMatch(/Fifth|甲/u)
  expect(folds).toHaveLength(2)
  expect(folds[0]).toContain('- **Fifth**: five.')
  expect(folds[1]).toContain('- **戊**：五。')
  expect(folds[1]).toContain('> 旧版本打不开。')
  // GitHub prints the marker as text inside a fold.
  expect(folds[1]).not.toContain('[!')
})

it('keeps notes from drawing on the page or notifying a stranger', () => {
  expect(page(generated())).toContain('- **Second**: \\<b\\> for @<!-- -->someone and `@code`.')
})

it('thanks everyone from outside once, with all their pull requests', () => {
  const text = page(
    generated(
      pull('feat(web): a new page', 'Nirvana-Jie', 1),
      pull('chore(deps): bump a package', 'dependabot', 2),
      pull('chore: sync', 'github-actions[bot]', 3),
      pull('fix(web): stop pinging @someone', 'newcomer', 4),
      pull('docs: say it again', 'regular', 5),
      pull('docs: and again', 'regular', 6),
      '',
      '## New Contributors',
      '* @newcomer made their first contribution in https://github.com/latch-code/latch/pull/4',
    ),
  )
  expect(text).toContain('Thanks to @newcomer (#4, first contribution) and @regular (#5, #6).')
  expect(text).not.toMatch(/Nirvana-Jie|dependabot|github-actions|@someone/u)
})
