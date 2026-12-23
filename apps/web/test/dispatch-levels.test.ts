import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import type { DispatchPreferences } from '@latch-code/protocol'
import { DISPATCH_LEVELS, LEVEL_COPY, dispatchActions, dispatchMark, unaskedState } from '../src/agents/dispatchLevels.ts'
import { DispatchNote } from '../src/agents/parts.tsx'
import { setLocale } from '../src/core/i18n.ts'

afterEach(() => setLocale('zh-CN'))

const outcomes = (preferences: DispatchPreferences | undefined) =>
  Object.fromEntries(dispatchActions(preferences).map(row => [row.id, row.outcome]))

it('orders the three levels from asking every time to asking least, each with a name and one line', () => {
  expect(DISPATCH_LEVELS).toEqual(['always', 'smart', 'defaults'])
  expect(DISPATCH_LEVELS.map(level => LEVEL_COPY.levels[level].title)).toEqual(['先给我看', '熟活直接做', '放手做'])
  for (const level of DISPATCH_LEVELS) expect(LEVEL_COPY.levels[level].description).not.toBe('')
  setLocale('en')
  expect(DISPATCH_LEVELS.map(level => LEVEL_COPY.levels[level].title)).toEqual(['Show me first', 'Repeat work directly', 'Hands-off'])
})

it('moves only the two dispatch rows with the level and never lets delivery or merging go', () => {
  const fixed = { read: 'own', wider: 'ask', deliver: 'press', merge: 'never' }
  expect(outcomes({ mode: 'always' })).toEqual({ ...fixed, repeat: 'ask', fresh: 'ask' })
  expect(outcomes({ mode: 'smart' })).toEqual({ ...fixed, repeat: 'free', fresh: 'ask' })
  expect(outcomes({ mode: 'defaults' })).toEqual({ ...fixed, repeat: 'free', fresh: 'free' })
  // No saved preference is the Host's default level.
  expect(outcomes(undefined)).toEqual(outcomes({ mode: 'smart' }))
  expect(dispatchActions({ mode: 'defaults' }).map(row => [row.action, row.words])).toEqual([
    ['读代码、PR 和评论', '按它自己的权限'],
    ['在你确认过的项目里，用同一套配置再派活', '直接做'],
    ['第一次在一个项目里派活（默认配置）', '直接做'],
    ['团队分工、换配置、放宽编辑权限', '先问你'],
    ['提交、推送、开 PR', '要你按一下'],
    ['合并 PR', '永远要你来'],
  ])
})

it('says every new start is asked about once the saved profile allows routine edits', () => {
  const profile = { harnessId: 'standard', permission: 'rule' as const }
  for (const mode of DISPATCH_LEVELS) {
    expect(outcomes({ mode, profile })).toMatchObject({ repeat: 'ask', fresh: 'ask' })
    expect(dispatchMark({ mode, profile })).toBeUndefined()
  }
})

it('marks the frame amber only when new work starts unasked, neutral for remembered work, and not at all when it always asks', () => {
  expect(dispatchMark({ mode: 'always' })).toBeUndefined()
  expect(dispatchMark({ mode: 'smart' })).toMatchObject({ tone: 'neutral', words: '熟活直接派' })
  expect(dispatchMark(undefined)).toEqual(dispatchMark({ mode: 'smart' }))
  const open = dispatchMark({ mode: 'defaults' })!
  expect(open).toMatchObject({ tone: 'warn', words: '派活不先问你' })
  // What stays a person's press closes both popovers.
  expect(open.lines.at(-1)).toBe('提交、推送、开 PR 要你按一下，合并 PR 永远要你来。')
  expect(dispatchMark({ mode: 'smart' })!.lines.at(-1)).toBe(open.lines.at(-1))
  setLocale('en')
  expect(dispatchMark({ mode: 'defaults' })).toMatchObject({ tone: 'warn', words: 'Dispatches unasked' })
  expect(dispatchMark({ mode: 'smart' })).toMatchObject({ tone: 'neutral', words: 'Repeat work unasked' })
})

it('draws the frame mark with its words: amber as the warning the phone frame makes room for, neutral with words that can give way', () => {
  const html = (mode: DispatchPreferences['mode']) =>
    renderToStaticMarkup(createElement(DispatchNote, { mark: dispatchMark({ mode })!, onSettings: () => {} }))
  expect(html('defaults')).toContain('agent-dispatch-note agent-boundary-trigger is-warn')
  expect(html('defaults')).toContain('<span class="agent-dispatch-note-words">派活不先问你</span>')
  expect(html('smart')).toContain('agent-dispatch-note agent-boundary-trigger is-neutral')
  expect(html('smart')).toContain('<span class="agent-dispatch-note-words">熟活直接派</span>')
  expect(html('smart')).toContain('aria-label="熟活直接派：说明"')
})

it('keeps an unasked start open only while it can still be stopped', () => {
  expect(unaskedState(undefined, { status: 'running' })).toBeUndefined()
  expect(unaskedState({ status: 'started' }, { status: 'running' })).toBeUndefined()
  expect(unaskedState({ unasked: true, status: 'starting' }, undefined)).toBe('open')
  expect(unaskedState({ unasked: true, status: 'started' }, { status: 'running' })).toBe('open')
  expect(unaskedState({ unasked: true, status: 'started' }, { status: 'waiting-approval' })).toBe('open')
  expect(unaskedState({ unasked: true, status: 'started' }, { status: 'idle' })).toBe('past')
  expect(unaskedState({ unasked: true, status: 'started' }, { status: 'running', archived: true })).toBe('past')
  expect(unaskedState({ unasked: true, status: 'started' }, undefined)).toBe('past')
  expect(unaskedState({ unasked: true, status: 'returned' }, { status: 'running' })).toBe('past')
})
