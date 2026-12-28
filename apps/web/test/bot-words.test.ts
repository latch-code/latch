// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { BotWords } from '../src/agents/BotWords.tsx'
import { setLocale } from '../src/core/i18n.ts'
import { parsePreferences, readPreferences, setPreference } from '../src/preferences.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const KEY = 'latch.preferences'
// A few of the words the interface never uses (the full list is the repository's glossary check).
const NEVER = ['Host', '助手', '工作区', '预设', '引擎', '自动化', '变更', '本机', '群聊', 'Provider', 'group chat', 'permission ceiling']

describe('the words a newcomer from chat bots brings', () => {
  let root: Root | undefined
  let host: HTMLElement | undefined

  const mount = (fold?: boolean) => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => {
      root!.render(createElement(BotWords, fold === undefined ? {} : { fold }))
    })
    return host
  }
  const unmount = () => {
    act(() => {
      root?.unmount()
    })
    root = undefined
    host?.remove()
    host = undefined
  }
  const words = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-word]')].map(row => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent])
  const button = (container: HTMLElement, name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name)

  afterEach(() => {
    unmount()
    setPreference('botWordsDismissed', undefined)
    localStorage.clear()
    setLocale('zh-CN')
  })

  it('lists each word next to the one used here, under one title', () => {
    const container = mount(false)
    const card = container.querySelector('[data-bot-words]')!
    const title = document.getElementById(card.getAttribute('aria-labelledby')!)
    expect(title?.textContent).toBe('从 Bot 过来？这几个词对一下')
    expect(words(container)).toEqual([
      ['Bot', 'Agent'],
      ['Trigger（触发器）', '自动开始（按时间或按事件）'],
      ['Needs you', '需要你'],
      ['一次 Run', '一段对话'],
      ['Full access', '派活权限，在 Agent 设置里选'],
      ['Workspace', '它的默认文件夹和工作树'],
    ])
    // One quiet button and nothing else to press.
    expect([...container.querySelectorAll('button')].map(item => item.textContent)).toEqual(['知道了'])
    expect(container.querySelector('[data-variant="primary"]')).toBeNull()
  })

  it('uses none of the words the interface never uses, in either language', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale)
      const text = mount(false).textContent ?? ''
      expect(text.length).toBeGreaterThan(40)
      expect(NEVER.filter(word => text.includes(word))).toEqual([])
      unmount()
    }
    setLocale('en')
    const container = mount(false)
    expect(container.querySelector('h3')?.textContent).toBe('Coming from bots? Match up a few words')
    expect(words(container)).toHaveLength(6)
    expect(container.textContent).not.toMatch(/\p{Script=Han}/u)
  })

  it('goes for good on 知道了: the dismissal is a preference of this device', () => {
    const container = mount(false)
    expect(readPreferences().botWordsDismissed).toBeUndefined()
    act(() => {
      button(container, '知道了')!.click()
    })
    expect(container.querySelector('[data-bot-words]')).toBeNull()
    expect(container.textContent).toBe('')
    expect(readPreferences().botWordsDismissed).toBe(true)
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ botWordsDismissed: true })
    expect(parsePreferences(localStorage.getItem(KEY)).botWordsDismissed).toBe(true)
    unmount()

    // Another place that would show it, or the next visit, draws nothing.
    expect(mount(true).childElementCount).toBe(0)
    unmount()
    expect(mount().childElementCount).toBe(0)
  })

  it('reads the dismissal only as an explicit true', () => {
    expect(parsePreferences('{"botWordsDismissed":true}').botWordsDismissed).toBe(true)
    for (const raw of [null, '{}', '{"botWordsDismissed":false}', '{"botWordsDismissed":"true"}', '{"botWordsDismissed":1}'])
      expect(parsePreferences(raw)).not.toHaveProperty('botWordsDismissed')
  })

  it('starts as one line unless told otherwise, and opens on its title', () => {
    const container = mount()
    const card = container.querySelector('[data-bot-words]')!
    const title = document.getElementById(card.getAttribute('aria-labelledby')!)!
    expect(title.tagName).toBe('BUTTON')
    expect(title.textContent).toBe('从 Bot 过来？这几个词对一下')
    expect(title.getAttribute('aria-expanded')).toBe('false')
    // The rows are not drawn until the card is opened.
    expect(words(container)).toEqual([])
    expect(button(container, '知道了')).toBeUndefined()
    act(() => {
      title.click()
    })
    expect(title.getAttribute('aria-expanded')).toBe('true')
    expect(button(container, '知道了')).toBeDefined()
    expect(words(container)).toHaveLength(6)
  })
})
