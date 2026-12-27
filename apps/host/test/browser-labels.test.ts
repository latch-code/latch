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

  it('cuts a long name the page gave short', () => {
    const labels = new BrowserLabels()
    labels.learn('browser_read', { tabId: TAB }, `页面："x" http://localhost:5173/\n- button "${'很'.repeat(80)}" [e1]`)
    expect(labels.summary('browser_click', { tabId: TAB, ref: 'e1' })).toBe(`在 localhost:5173 点击 "${'很'.repeat(39)}…"`)
  })
})
