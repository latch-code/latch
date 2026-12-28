import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readableText, scanGlossary, scanRepository } from '../scripts/glossary.ts'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/u, '')
const words = (source: string, path = 'a.tsx', allowances: Parameters<typeof scanGlossary>[2] = []) =>
  scanGlossary(path, source, allowances).map(finding => finding.word)

describe('glossary', () => {
  it('finds banned words in strings, template text, JSX text and JSX attributes', () => {
    expect(words(`const a = '执行端'`)).toEqual(['执行端'])
    expect(words(`const a = { b: '执行端' } as const`)).toEqual(['执行端'])
    expect(words('const a = `在 ${x} 上的 Host 里`')).toEqual(['Host'])
    expect(words('const a = <p>当前工作区</p>')).toEqual(['工作区'])
    expect(words('const a = <p title="引擎" />')).toEqual(['引擎'])
  })

  it('checks English interface terminology without matching parts of identifiers', () => {
    expect(words("const copy = { label: 'Data scope', help: 'Open the execution computer' }")).toEqual(['data scope', 'execution computer'])
    expect(words("const internalDataScope = 'process-data-scope'")).toEqual([])
  })

  it('leaves out what a person cannot read', () => {
    expect(words(`import x from 'Host'\n// Host 工作区\nconst Host = 1\ntype T = '执行端'\nconsole.warn('Host')`)).toEqual([])
    expect(words(`const a = { Host: 'ok', '工作区': 1 } as const; if (b === 'host-desktop') c()`)).toEqual([])
    expect(words(`const a = () => import('./Providers.tsx')`)).toEqual([])
  })

  it('allows a word only under the key and for the words named', () => {
    const allowance = [{ file: 'a.ts', key: 'COPY.', words: ['助手'], why: 'test' }]
    expect(words(`const COPY = { ask: '助手' }`, 'a.ts', allowance)).toEqual([])
    expect(words(`const COPY = { ask: '助手 Host' }`, 'a.ts', allowance)).toEqual(['Host'])
    expect(words(`const OTHER = { ask: '助手' }`, 'a.ts', allowance)).toEqual(['助手'])
  })

  it('does not allow other text at an exact allowance key', () => {
    const allowance = [{ file: 'a.ts', key: 'COPY.ask', words: ['助手'], text: '问助手', why: 'exact label only' }]
    expect(words("const COPY = { ask: '问助手' }", 'a.ts', allowance)).toEqual([])
    expect(words("const COPY = { ask: '我的助手' }", 'a.ts', allowance)).toEqual(['助手'])
    expect(words("const OTHER = { ask: '问助手' }", 'a.ts', allowance)).toEqual(['助手'])
    expect(words("const COPY = { ask: '问助手' }", 'b.ts', allowance)).toEqual(['助手'])
  })

  it('keeps one name for a room, a conversation, a computer, what waits and how an Agent runs', () => {
    const replaced = [
      ...['协作房间', '讨论室', '群文件', '全部聊天', '主聊天', '未命名聊天'],
      ...['工作电脑', '云电脑', '远端电脑', '远程电脑', '目标电脑', '执行电脑'],
      ...['等你处理', '待你处理', '等你点头', '等你决定'],
      ...['放手程度', '由谁运行', '场景模板', '常用角色', '人格设定', '叫醒'],
    ]
    for (const word of replaced) expect(words(`const a = '查看${word}'`), word).toEqual([word])
    // The words in their place, the names other products give their own things, and 聊天 as a verb pass.
    const kept = ['聊天室文件', '全部对话', '主对话', '绑定的其他电脑', '接手的电脑', '3 项需要你', '派活权限', '运行方式', '角色模板']
    for (const word of [...kept, '飞书私聊', '飞书群', '切换话题', '在飞书的原对话中继续聊天', '代码会话', '保持唤醒'])
      expect(words(`const a = '${word}'`), word).toEqual([])
  })

  it('calls a session that works on code 代码会话, and leaves the place Code and other tools’ names alone', () => {
    for (const text of ['新建 Code 会话', 'Code 会话', '直接开始Code会话'])
      expect(words(`const a = '${text}'`), text).toEqual(['Code 会话'])
    expect(words('const a = `已在 ${name} 创建 Code 会话`')).toEqual(['Code 会话'])
    for (const text of ['新建代码会话', '切换到 Code', 'Code 里的会话', 'Claude Code 会话'])
      expect(words(`const a = '${text}'`), text).toEqual([])
  })

  it('finds none in the scanned files and directories', async () => {
    expect(await scanRepository(root)).toEqual([])
  })

  it('scans the pages, the desktop app, the site and the relays, and lets a place use only the terms it explains', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-glossary-'))
    try {
      const files = {
        'apps/web/src/a.tsx': `export const a = <p>Host 等你处理</p>`,
        'apps/desktop/src/main.cjs': `const { app } = require('electron')\nmodule.exports = { a: 'Host 已退出，等你处理' }`,
        'apps/site/src/i18n.ts': `export const a = { b: 'Host、ACP 与极速引擎：9 个场景模板' }`,
        'apps/relay/src/push-bridge.ts': `export const a = 'Host 等你处理'`,
        'apps/relay-edge/src/push.ts': `export const a = 'Host 等你处理'`,
        'apps/host/src/server.ts': `export const a = 'Host 等你处理'`,
      }
      for (const [path, source] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), source)
      }
      expect((await scanRepository(dir)).map(({ path, word }) => `${path} ${word}`)).toEqual([
        'apps/web/src/a.tsx Host',
        'apps/web/src/a.tsx 等你处理',
        'apps/desktop/src/main.cjs 等你处理',
        'apps/site/src/i18n.ts 场景模板',
        'apps/relay/src/push-bridge.ts Host',
        'apps/relay/src/push-bridge.ts 等你处理',
        'apps/relay-edge/src/push.ts Host',
        'apps/relay-edge/src/push.ts 等你处理',
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('lock-screen alerts', () => {
  it('say the same whether the Host, a relay or the edge relay sends them', async () => {
    const said = async (path: string) =>
      readableText(path, await readFile(join(root, path), 'utf8')).flatMap(({ key, text }) =>
        /^closedAlert(?:Body|Title)$/u.test(key) ? [`${key} ${text}`] : [],
      )
    const host = await said('apps/host/src/apple-push.ts')
    expect(host.length).toBeGreaterThan(30)
    expect(await said('apps/relay/src/push-bridge.ts')).toEqual(host)
    expect(await said('apps/relay-edge/src/push.ts')).toEqual(host)
  })
})
