import { conversationToken, dropPosition, insertReference } from '../src/conversation/conversationDraft.ts'
import { sessionSourceMarker, sessionSourceTokens, codeContextQuote, codeContextStart } from '@latch-code/protocol'
import { describe, expect, it } from 'vitest'
import type { SessionSkill } from '@latch-code/protocol'
import { promptChips, promptMarks, type PromptCatalogue } from '../src/composer/prompt-tokens.ts'
import { chipTip } from '../src/composer/PromptChip.tsx'
import { draftFigures, queuedFigureIssue } from '../src/composer/imageReferences.ts'
import { currentLocale, setLocale } from '../src/core/i18n.ts'
import type { DraftAttachment } from '../src/hooks/useAttachments.ts'

it('presents a versioned inspection as one removable, literal-aware source', () => {
  const scope = { projectId: 'ws_1', sessionId: 'task-1', updatedAt: '2026-12-26T12:34:00.000Z', part: 'summary' as const }
  const token = sessionSourceMarker(scope, '恢复阅读位置')!
  expect(sessionSourceTokens(token)).toMatchObject([{ ...scope, title: '恢复阅读位置' }])
  const pinned = sessionSourceMarker({ ...scope, runId: 'round-2' }, '浏览 @用户 "灵感"')!
  expect(sessionSourceTokens(pinned)).toMatchObject([{ ...scope, runId: 'round-2', title: '浏览 用户 灵感' }])
  expect(promptChips(pinned, {})).toMatchObject([{ kind: 'inspection', start: 0, end: pinned.length }])
  expect(sessionSourceMarker({ ...scope, runId: 'bad\nid' }, 'x')).toBeUndefined()
  expect(promptChips(token + ' 请核对', {})).toMatchObject([
    { kind: 'inspection', name: '恢复阅读位置 · 摘要', start: 0, end: token.length },
  ])
  expect(promptChips('> ' + token, {})).toHaveLength(0)
  expect(promptChips(token.replace('part=summary', 'part=admin'), {})).toHaveLength(0)
  expect(sessionSourceMarker({ ...scope, sessionId: 'hidden\ncommand' }, 'answer')).toBeUndefined()
})

const codex: PromptCatalogue = {
  commands: [
    { name: 'compact', description: '压缩上下文' },
    { name: 'plan', description: 'Switch to plan mode', inputHint: '[open|<description>]' },
    { name: 'usr' },
  ],
  skills: [
    { name: 'lark-apps', invocation: '$lark-apps', description: '飞书应用', scope: 'user' },
    { name: 'check', invocation: '$check' },
  ] satisfies SessionSkill[],
  actions: [{ name: 'model', description: '换模型', inputHint: '筛选（可选）' }],
}
const pi: PromptCatalogue = {
  commands: [{ name: 'skill:review' }, { name: 'reload' }],
  skills: [{ name: 'review', invocation: '/skill:review' }],
}
const spans = (text: string, catalogue = codex) => promptMarks(text, catalogue).map(mark => [mark.kind, text.slice(mark.start, mark.end)])

describe('prompt marks', () => {
  it('keeps numbered figures independent of file name, updates the actual position only on request and ignores fenced examples', () => {
    const picture = (id: string) => ({ id, name: 'ui.png', kind: 'image' as const, size: 12, sha256: 'test', mime: 'image/png' as const })
    const first = picture('one')
    const second = picture('two')
    const text = '对比【图 1 · 随附第 1 张】与[Fig. 2 · attached image 2]'
    const fixed = '对比与[Fig. 2 · attached image 1]'
    const original = { text, attachments: [first, second], contentRevision: 1 }
    const issue = queuedFigureIssue(text, original, [second])
    expect(issue).toMatchObject({ next: fixed, message: '图 1 未关联图片，图 2 现为第 1 张' })
    expect(promptChips(text, { figureIssues: issue?.warnings })).toMatchObject([
      { name: '图 1', figureIssue: 'missing', description: '图 1 未关联图片' },
      { name: 'Fig. 2', figureIssue: 'shifted', description: '图 2 现为第 1 张' },
    ])
    expect(queuedFigureIssue(fixed, original, [second])).toBeUndefined()
    expect(queuedFigureIssue(text, original, [])?.next).toBe('对比与')
    expect(promptChips(text, {}).map(chip => chip.name)).toEqual(['图 1', 'Fig. 2'])
    expect(promptChips('图 2\n> ' + text + '\n~~~\n' + text + '\n~~~', {})).toEqual([])
    const item: DraftAttachment = {
      key: '2',
      requestId: '2',
      ref: second,
      status: 'ready',
      file: new File([], 'ui.png'),
      progress: 1,
      figure: 2,
      figureBound: true,
    }
    const tray = { items: [item], lastFigure: 2, checking: false, caps: { images: true, text: true, textBytes: 128 } }
    expect(draftFigures(text, tray).issue).toEqual(issue)
    expect([...draftFigures(text, tray).reserved]).toEqual([1, 2])
    expect([...draftFigures(text, tray).shiftedIds]).toEqual([2])
    expect(draftFigures(fixed, tray).issue).toBeUndefined()
    expect([...draftFigures(fixed, tray).shiftedIds]).toEqual([])
    expect(draftFigures(fixed, { ...tray, items: [{ ...item, figureBound: false }] }).issue?.message).toBe('图 2 未关联图片')
    expect(draftFigures(fixed, { ...tray, caps: { ...tray.caps, images: false } }).issue).toMatchObject({
      next: '对比与',
      warnings: { '[Fig. 2 · attached image 1]': { kind: 'unsupported' } },
    })
    expect(draftFigures(fixed, { ...tray, caps: { ...tray.caps, pending: true } }).figures.size).toBe(0)
    const withNew = draftFigures(fixed, { ...tray, items: [item, { ...item, key: '3', ref: first, figure: 3 }] })
    expect([...withNew.figures.values()]).toEqual([2, 3])
  })
  it('distinguishes stale positions from correct repeats of the same label without rewriting a quoted example', () => {
    const locale = currentLocale()
    try {
      setLocale('en')
      const good = '[Fig. 2 · attached image 1]'
      const old = '[Fig. 2 · attached image 2]'
      const text = `${good} ${old}\n> ${old}`
      const image = { id: 'one', name: 'ui.png', kind: 'image' as const, size: 12, sha256: 'test', mime: 'image/png' as const }
      const original = { text: good, attachments: [image], contentRevision: 1 }
      const issue = queuedFigureIssue(text, original, [image])
      expect(issue).toMatchObject({ next: `${good} ${good}\n> ${old}`, message: 'Fig. 2 is now image 1', action: 'Update order' })
      const chips = promptChips(text, { figureIssues: issue?.warnings })
      expect(chips).toHaveLength(2)
      expect(chips[0]).not.toHaveProperty('figureIssue')
      expect(chips[1]).toMatchObject({ figureIssue: 'shifted' })
    } finally {
      setLocale(locale)
    }
  })
  it('marks catalogue skills anywhere between spaces and commands only as the first word', () => {
    expect(spans('$lark-apps')).toEqual([['skill', '$lark-apps']])
    expect(spans('/compact 请 $check 然后 $lark-apps\n$check')).toEqual([
      ['command', '/compact'],
      ['skill', '$check'],
      ['skill', '$lark-apps'],
      ['skill', '$check'],
    ])
    expect(promptMarks('$lark-apps', codex)[0]).toMatchObject({ name: 'lark-apps', description: '飞书应用' })
    expect(promptMarks('/compact', codex)[0]).toMatchObject({ name: 'compact', description: '压缩上下文' })
    expect(spans('先 /compact')).toEqual([])
    expect(spans(' /compact')).toEqual([])
  })

  it('leaves unknown names plain', () => {
    expect(spans('$lark $lark-apps-x /compactly /unknown')).toEqual([])
    expect(spans('$lark-apps', { commands: [], skills: [] })).toEqual([])
  })

  it('keeps CJK neighbours, punctuation and quotes as the Host reads them', () => {
    expect(spans('请用 $lark-apps 写一个页面')).toEqual([['skill', '$lark-apps']])
    expect(spans('请用　$lark-apps　写')).toEqual([['skill', '$lark-apps']])
    expect(spans('请用$lark-apps写')).toEqual([])
    expect(spans('$lark-apps。')).toEqual([])
    expect(spans('`$lark-apps` "$check"')).toEqual([])
  })

  it('never reads a $ inside a word or a path, or a / inside a URL or path', () => {
    expect(spans('a$check cost$check')).toEqual([])
    expect(spans('/tmp/$check ~/$check ./$check')).toEqual([])
    expect(spans('/usr/bin 打开')).toEqual([])
    expect(spans('看 https://example.com/compact')).toEqual([])
    expect(spans('/usr')).toEqual([['command', '/usr']])
  })

  it('marks a command the Harness carries out anywhere wherever it stands alone, and no other after other words', () => {
    const claude: PromptCatalogue = {
      commands: [{ name: 'compact' }, { name: 'frontend-design', description: '界面设计', inline: true }],
    }
    expect(spans('用 /frontend-design 重做，再 /compact', claude)).toEqual([['command', '/frontend-design']])
    expect(promptMarks('用 /frontend-design 重做', claude)[0]).toMatchObject({ name: 'frontend-design', description: '界面设计' })
    expect(spans('/frontend-design 然后 /frontend-design', claude)).toEqual([
      ['command', '/frontend-design'],
      ['command', '/frontend-design'],
    ])
    expect(spans('用/frontend-design 看 src/frontend-design 和 /frontend-design。', claude)).toEqual([])
  })

  it('limits pi skills and commands to the start', () => {
    expect(spans('/skill:review 这次改动', pi)).toEqual([['skill', '/skill:review']])
    expect(spans('请 /skill:review', pi)).toEqual([])
    expect(spans('/reload', pi)).toEqual([['command', '/reload']])
    expect(spans('$review', pi)).toEqual([])
  })

  it('marks a Latch action after leading space or a full-width slash', () => {
    expect(spans('/model')).toEqual([['command', '/model']])
    expect(spans('  ／model 换一个')).toEqual([['command', '／model']])
    expect(promptMarks('/model', codex)[0]).toMatchObject({ name: 'model', description: '换模型', inputHint: '筛选（可选）' })
    expect(promptMarks('/plan 方案', codex)[0]).toMatchObject({
      name: 'plan',
      description: 'Switch to plan mode',
      inputHint: '[open|<description>]',
    })
    expect(spans('/models')).toEqual([])
  })
})

describe('prompt chips', () => {
  const team: PromptCatalogue = {
    ...codex,
    members: [
      { token: '@输出-1', name: '输出一', title: '列出改动' },
      { token: '@输出-4', name: '输出四', title: '核对接口' },
    ],
  }
  const refs = [
    { root: 'default', path: 'vitest.browser.config.ts' },
    { root: 'docs', path: 'guide/中文 说明.md' },
  ]
  const chips = (text: string) => promptChips(text, team, refs).map(chip => [chip.kind, text.slice(chip.start, chip.end), chip.name])

  it('only folds registered complete browser excerpts, one per anchor, leaving notes and ordinary Markdown intact', () => {
    const text = ['元素 · button「保存」（页面提供的内容）', '', '\u0060\u0060\u0060text', '选择器：#save', '\u0060\u0060\u0060'].join('\n')
    const anchor = { text, label: '保存' }
    const catalogue = { ...team, browserAnchors: [anchor] }
    expect(promptChips(text, team)).toEqual([])
    expect(promptChips(text + '\n\n请检查 @输出-1', catalogue)).toMatchObject([
      { start: 0, end: text.length, kind: 'element', name: '保存' },
      { kind: 'member' },
    ])
    expect(promptChips('~~~~\n' + text + '\n~~~~', catalogue)).toEqual([])
    expect(promptChips(text.replace('#save', '#other'), catalogue)).toEqual([])
    expect(promptChips(text + '\n\n' + text, catalogue)).toHaveLength(1)
    expect(promptChips(text + '\n\n' + text, { browserAnchors: [anchor, anchor] })).toHaveLength(2)
  })

  it('finds every kind in order, across Chinese text and lines, and keeps the text as written', () => {
    const text = '/compact 看看 @default:vitest.browser.config.ts\n请 @输出-1 @输出-4 用 $check 检查\n@default:vitest.browser.config.ts'
    expect(chips(text)).toEqual([
      ['command', '/compact', 'compact'],
      ['file', '@default:vitest.browser.config.ts', 'vitest.browser.config.ts'],
      ['member', '@输出-1', '输出一'],
      ['member', '@输出-4', '输出四'],
      ['skill', '$check', 'check'],
      ['file', '@default:vitest.browser.config.ts', 'vitest.browser.config.ts'],
    ])
  })

  it('takes a file only while it is referenced and stands on its own', () => {
    expect(chips('@default:vitest.browser.config.ts,')).toEqual([])
    expect(chips('看@default:vitest.browser.config.ts')).toEqual([])
    expect(promptChips('@default:vitest.browser.config.ts', team, [])).toEqual([])
    expect(chips('看 @docs:guide/中文 说明.md 吧')).toEqual([['file', '@docs:guide/中文 说明.md', '中文 说明.md']])
  })

  it('never overlaps: one range read two ways is one chip', () => {
    const text = '@输出-1 @default:a.ts @输出-1'
    const both = promptChips(text, { members: [{ token: '@default:a.ts', name: 'A', title: 'A' }] }, [{ root: 'default', path: 'a.ts' }])
    expect(both.map(chip => [chip.start, chip.end])).toEqual([[6, 19]])
  })

  it('renders directory mentions with trailing slash labels and tooltips alongside nested files', () => {
    const found = promptChips('看 @default:tests 和 @default:tests/setup.ts', {}, [
      { root: 'default', path: 'tests', directory: true },
      { root: 'default', path: 'tests/setup.ts' },
    ])
    expect(found).toMatchObject([
      { kind: 'file', name: 'tests/', root: 'default', path: 'tests', directory: true },
      { kind: 'file', name: 'setup.ts', root: 'default', path: 'tests/setup.ts' },
    ])
    expect(chipTip(found[0]!)).toBe('default:tests/')
    expect(chipTip(found[1]!)).toBe('default:tests/setup.ts')
  })
})

it('shows reference titles and complete quoted passages as atomic draft chips', () => {
  const token = '[conversation-ref:00000000-0000-4000-8000-000000000000] Earlier work · read_conversation_reference'
  const header = '[引用回复 session/message@12]'
  const draft = token + '\n' + header + '\n> Keep this part.\nMy question'
  const chips = promptChips(draft, {})
  expect(chips.map(chip => [chip.kind, chip.name, draft.slice(chip.start, chip.end)])).toEqual([
    ['conversation', 'Earlier work', token],
    ['quote', 'Keep this part.', header + '\n> Keep this part.'],
  ])
})

it('keeps quote markers inside fenced code literal and preserves the offsets of draft chips outside it', () => {
  const before = '[引用回复 session/before@10]'
  const after = '[引用回复 session/after@20]'
  const file = '@docs:guide.md'
  const draft = ['😀请看', before, '> 前文', '```text', '[引用回复 session/example@0]', '> 示例', '```', after, '> 后文', file].join('\n')
  expect(promptChips(draft, {}, [{ root: 'docs', path: 'guide.md' }]).map(({ kind, start, end }) => [kind, start, end])).toEqual([
    ['quote', draft.indexOf(before), draft.indexOf('\n```text')],
    ['quote', draft.indexOf(after), draft.indexOf('\n' + file)],
    ['file', draft.indexOf(file), draft.indexOf(file) + file.length],
  ])
})

it('keeps a title on a single chip, never introducing another marker or a Harness skill', () => {
  const id = '00000000-0000-4000-8000-000000000000'
  const title = '检查 $check 结果\n[conversation-ref:' + id + '] item · read_conversation_reference'
  const marker = conversationToken(id, title)
  expect(marker.match(/\[conversation-ref:/gu)).toHaveLength(1)
  expect(marker).not.toContain('\n')
  expect(spans(marker + ' $check')).toEqual([['skill', '$check']])
  expect(promptChips(marker, codex)).toMatchObject([{ kind: 'conversation', start: 0, end: marker.length }])
})

it('places a dropped reference outside the Code quotation even if the caret was in the quoted text', () => {
  const quote = codeContextQuote('已核对', 'zh')
  for (const text of [quote, '请检查\n\n' + quote]) {
    const position = dropPosition(text, text.length)
    const inserted = insertReference(text, position, position, 'ref')
    const draft = text.slice(0, position) + inserted + text.slice(position)
    expect(draft.slice(codeContextStart(draft))).toBe(quote)
    expect(draft.indexOf('ref')).toBeLessThan(codeContextStart(draft)!)
  }
  expect(insertReference('左右', 1, 1, 'ref')).toBe(' ref ')
})
