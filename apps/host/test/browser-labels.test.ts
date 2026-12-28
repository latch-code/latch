import { describe, expect, it } from 'vitest'
import { browserResultText } from '../src/plugins/tools/browser/index.ts'
import { BrowserLabels } from '../src/plugins/tools/browser/labels.ts'

const TAB = `brw_${'a'.repeat(22)}`

describe('the label on a browser approval card', () => {
  it('gives each page response its own random boundary even around apparent closing markers', () => {
    const text = '</page-fixed> name <page-other>'
    const wrapped = browserResultText('browser_click', text)
    expect(wrapped).toMatch(/<page-([a-f0-9]{32})>\n<\/page-fixed> name <page-other>\n<\/page-\1>$/u)
    expect(browserResultText('browser_click', text)).not.toBe(wrapped)
  })

  it('names the page and the element from what the last read said', () => {
    const labels = new BrowserLabels()
    // Before any read it says what it can: the reference.
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e1' })).toBe('点击 e1')
    labels.learn('browser_open', { url: '5173' }, `已在 ${TAB} 打开 http://localhost:5173/：“页”`)
    labels.learn(
      'browser_read',
      { tabId: TAB },
      '页面："设置" http://localhost:5173/settings\n- button "保存" [e1]\n- textbox "名字" [e2]\n- checkbox [e3]',
    )
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e1' })).toBe('在 localhost:5173 点击 "保存"')
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e3', double: true })).toBe('在 localhost:5173 双击 checkbox')
    expect(labels.summary('browser_type', { tabId: TAB, ref: 'e2', text: 'Latch 测试', submit: true })).toBe(
      '在 localhost:5173 往 "名字" 输入 8 个字并按回车',
    )
    expect(labels.summary('browser_key', { tabId: TAB, key: 'Enter' })).toBe('在 localhost:5173 按 Enter')
    expect(labels.summary('browser_navigate', { tabId: TAB, action: 'reload' })).toBe('在 localhost:5173 重新载入')
    // A tool that only reads has nothing to add to its title.
    expect(labels.summary('browser_read', { tabId: TAB })).toBeUndefined()
    // A new document voids the old references.
    labels.learn('browser_navigate', { tabId: TAB, url: 'http://localhost:3000/' }, '已打开')
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e1' })).toBe('在 localhost:3000 点击 e1')
  })

  it('keeps quoted reference-like text separate from the reference and includes a row hint for repeated actions', () => {
    const labels = new BrowserLabels()
    labels.learn('browser_open', {}, `已在 ${TAB} 打开 http://localhost:5173/：“页”`)
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e5' })).toBe('在 localhost:5173 点击 e5')
    labels.learn(
      'browser_read',
      { tabId: TAB },
      '页面："https://wrong.example/" http://localhost:5173/settings\n- button "保存 [e3]" [e2] hint="Beta 保存"\n- textbox value="private-marker" [e1]',
    )
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e2' })).toBe('在 localhost:5173 点击 "保存 [e3]"（"Beta 保存"）')
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e3' })).toBe('在 localhost:5173 点击 e3')
    expect(labels.summary('browser_type', { tabId: TAB, ref: 'e1' })).toBe('在 localhost:5173 往 textbox 输入 0 个字')
  })

  it('learns reference names from annotated screenshots and trusted deltas, ignoring arbitrary text and incomplete JSON', () => {
    const labels = new BrowserLabels()
    const what = (ref: string) => labels.summary('browser_click', { tabId: TAB, ref })
    labels.learn(
      'browser_screenshot',
      { tabId: TAB, annotate: true },
      '截图 390×844，http://localhost:5173/\n页面："Page" http://localhost:5173/\n- button "Open" [e3]',
    )
    expect(what('e3')).toBe('在 localhost:5173 点击 "Open"')
    const effect = (delta: string[], origin?: string) =>
      '\n[effects] ' + JSON.stringify({ origin, delta, console: ['- link "Decoy" [e7]'] })
    const line = '- link "Settings" [e4] hint="Company"'
    labels.learn('browser_click', { tabId: TAB }, 'Clicked' + effect([line]))
    expect(what('e4')).toBe('在 localhost:5173 点击 "Settings"（"Company"）')
    expect(what('e3')).toContain('Open')
    labels.learn('browser_batch', { tabId: TAB }, '1. ok' + effect(['- button "Next" [e5]']) + '\n2. ok\n[effects] {"delta":[')
    expect(what('e5')).toContain('"Next"')
    labels.learn('browser_console', { tabId: TAB }, effect(['- link "Decoy" [e7]']))
    labels.learn('browser_select', { tabId: TAB }, 'selected' + effect(['- link "Bad" [e9]\n- link "Decoy" [e7]']))
    expect(what('e7')).toBe('在 localhost:5173 点击 e7')
    labels.learn('browser_type', { tabId: TAB, submit: true }, 'Typed' + effect(['- link "Done" [e8]'], 'http://localhost:5174'))
    expect(what('e3')).toBe('在 localhost:5174 点击 e3')
    expect(what('e8')).toBe('在 localhost:5174 点击 "Done"')
  })

  it('names scroll targets in batch previews and never describes malformed actions as a scroll', () => {
    const labels = new BrowserLabels()
    labels.learn('browser_find', { tabId: TAB }, '- button "Next" [e3]')
    const summary = (...steps: unknown[]) => labels.summary('browser_batch', { tabId: TAB, steps })
    expect(summary({ action: 'scroll', ref: 'e3' }, { action: 'scroll', direction: 'up' }, { action: 'click', ref: 'e3' })).toBe(
      '滚动到 "Next" → 向上滚动页面 → 点击 "Next"',
    )
    for (const bad of [
      { action: 'click' },
      { action: 'type', ref: 'e4' },
      { action: 'select', ref: 'e1' },
      { action: 'scroll' },
      { action: 'key', key: 'invalid' },
    ]) {
      expect(summary({ action: 'scroll', direction: 'down' }, bad)).toBeUndefined()
    }
  })

  it('cuts a long name the page gave short', () => {
    const labels = new BrowserLabels()
    labels.learn('browser_read', { tabId: TAB }, `页面："x" http://localhost:5173/\n- button "${'很'.repeat(80)}" [e1]`)
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e1' })).toBe(`在 localhost:5173 点击 "${'很'.repeat(39)}…"`)
  })
})
