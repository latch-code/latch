import { readFileSync, readdirSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import type { DispatchPreferences } from '@latch-code/protocol'
import { DISPATCH_LEVELS, LEVEL_COPY, dispatchActions, unaskedState } from '../src/agents/dispatchLevels.ts'
import { UnaskedWord } from '../src/agents/UnaskedMark.tsx'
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

it('writes the level where it is chosen and in the two places before creation, and nowhere else on an Agent', () => {
  const root = 'apps/web/src/agents'
  const readers = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
    file => /\.tsx?$/u.test(file) && /LEVEL_COPY\.levels\b/u.test(readFileSync(`${root}/${file}`, 'utf8')),
  )
  expect(readers.sort()).toEqual(['DispatchPreferencesSetting.tsx', 'HelperCreate.tsx', 'templates.ts'])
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
  }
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

it('keeps the word on an unasked start after it settles, amber only while it can still be stopped', () => {
  const html = (props: Parameters<typeof UnaskedWord>[0]) => renderToStaticMarkup(createElement(UnaskedWord, props))
  const live = html({ handoff: { unasked: true, status: 'started' }, target: { status: 'running' } })
  const settled = html({ handoff: { unasked: true, status: 'returned' }, target: { status: 'idle' } })
  for (const word of [live, settled]) expect(word).toContain('派出时未询问')
  expect(live).toContain('data-tone="warn"')
  expect(settled).toContain('data-tone="neutral"')
  expect(html({ handoff: { status: 'started' }, target: { status: 'running' } })).toBe('')
})
