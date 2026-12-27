import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { comparePending, pendingText, scanPending } from '../scripts/i18n-coverage.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('interface translation coverage', () => {
  it('locates Chinese string, template and JSX text, including attributes', () => {
    const source = ["const one = '新会话' as const", 'const count = `${n} 个文件`', 'const node = <p title="关闭">设置</p>'].join('\n')
    expect(pendingText('view.tsx', source)).toEqual([
      { line: 1, text: '新会话' },
      { line: 2, text: ' 个文件' },
      { line: 3, text: '关闭' },
      { line: 3, text: '设置' },
    ])
  })

  it('ignores bilingual tables, comments, types, imports, regular expressions and logs', () => {
    const source = [
      '// 新会话',
      "import copy from './词表'",
      "export { default } from './词表'",
      "type Name = '新会话'",
      "const COPY = defineCopy({ a: '新会话' }, { a: 'New session' })",
      'const pattern = /分钟|小时/u',
      "console.warn('出错')",
      "console['warn']('仍然出错')",
      "const translated = 'New session'",
    ].join('\n')
    expect(pendingText('view.tsx', source)).toEqual([])
  })

  it('ignores paired recorded and English tool titles without hiding Chinese-only text', () => {
    const source = [
      'const TITLES = {',
      "  list_files: ['列出文件', 'List files'],",
      "  untranslated: '缺少英文标题',",
      "  missingEnglish: ['只保留中文', ''],",
      "  notATitle: ['保留这个', '---'],",
      '}',
    ].join('\n')
    expect(pendingText('apps/web/src/conversation/toolTitles.ts', source)).toEqual([
      { line: 3, text: '缺少英文标题' },
      { line: 4, text: '只保留中文' },
      { line: 5, text: '保留这个' },
    ])
    expect(pendingText('apps/web/src/example.ts', "const titles = [['列出文件', 'List files']]")).toEqual([{ line: 1, text: '列出文件' }])
  })

  it('ignores complete locale pairs and paired built-in plugin descriptions only', () => {
    const localized = [
      "const action = english ? 'Continue' : '继续'",
      'const date = zh ? `${year}年${month}月${day}日` : `${year}/${month}/${day}`',
      "const month = zh ? `${date.getMonth() + 1}月${date.getDate()}日 ${clock}` : `${date.toLocaleDateString('en', { month: 'short', day: 'numeric' })} ${clock}`",
      "const missing = english ? '' : '继续'",
      "const extraButton = english ? ['Cancel', 'Send'] : ['取消', '发送', '稍后发送']",
      "const emptyButton = english ? ['Cancel', ''] : ['取消', '发送']",
      "const programmingLanguage = language === 'rust' ? 'Rust' : 'Rust 编程语言'",
      "const untranslated = ready ? 'Ready' : '仍需翻译'",
    ].join('\n')
    expect(pendingText('apps/desktop/src/main.cjs', localized)).toEqual([
      { line: 4, text: '继续' },
      { line: 5, text: '取消' },
      { line: 5, text: '发送' },
      { line: 5, text: '稍后发送' },
      { line: 6, text: '取消' },
      { line: 6, text: '发送' },
      { line: 7, text: 'Rust 编程语言' },
      { line: 8, text: '仍需翻译' },
    ])

    const pluginCopy = [
      "const paired = { name: '浏览器', englishName: 'Browser', description: '本地页面', englishDescription: 'Local page' }",
      "const missing = { name: '仍需翻译' }",
    ].join('\n')
    expect(pendingText('apps/web/src/settings/PluginDetailView.tsx', pluginCopy)).toEqual([{ line: 2, text: '仍需翻译' }])

    const screenshots = "const filename = imageName('区域', url)\nconst label = '区域'"
    expect(pendingText('apps/web/src/panel/browser/BrowserPanel.tsx', screenshots)).toEqual([{ line: 2, text: '区域' }])

    const mentionParser = "function splitRoomMentions() { return '用户' }\nconst visibleLabel = '你'"
    expect(pendingText('apps/web/src/agents/rooms/roomsModel.ts', mentionParser)).toEqual([{ line: 2, text: '你' }])

    const roomPromptParser = "function parseRoomPromptTrigger() { return { speaker: '用户', body: '本轮对话上下文' } }"
    expect(pendingText('apps/web/src/agents/rooms/AgentRoomDrawer.tsx', roomPromptParser)).toEqual([
      { line: 1, text: '用户' },
      { line: 1, text: '本轮对话上下文' },
    ])

    const sshErrors = "function stop() { return ['远端操作超时，请稍后重试。', '远端返回内容过大。'] }"
    expect(pendingText('apps/desktop/src/ssh-control.cjs', sshErrors)).toEqual([
      { line: 1, text: '远端操作超时，请稍后重试。' },
      { line: 1, text: '远端返回内容过大。' },
    ])
  })

  it('checks native dialog text but leaves transport errors and logs for their existing consumers', () => {
    const source = [
      "log('后台退出')",
      "const refusal = { ok: false, error: 'forbidden', message: '请求被拒绝' }",
      "const dialog = { title: '选文件夹', message: '请选择文件夹' }",
    ].join('\n')
    expect(pendingText('apps/desktop/src/example.cjs', source).map(item => item.text)).toEqual(['选文件夹', '请选择文件夹'])
    expect(pendingText('apps/web/src/example.ts', source).map(item => item.text)).toContain('请求被拒绝')
  })

  it('limits an allowance to the source file and phrase it names', () => {
    const source = "const label = '新内容哈希'; const hint = '核对新内容哈希'"
    expect(pendingText('apps/web/src/core/contentHash.ts', source).map(item => item.text)).toEqual(['核对新内容哈希'])
    expect(pendingText('apps/web/src/panel/copy.ts', source).map(item => item.text)).toEqual(['新内容哈希', '核对新内容哈希'])
  })

  it('counts product sources across Web, UI and desktop without traversing Host or declaration files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-i18n-coverage-'))
    try {
      const files = {
        'apps/web/src/view.tsx': 'const view = <p>设置</p>',
        'packages/ui/src/close.ts': "export const close = '关闭'",
        'packages/ui/src/skip.d.ts': "export declare const close = '关闭'",
        'apps/desktop/src/menu/items.cjs': "module.exports = [{ label: '关闭' }]",
        'apps/host/src/data.ts': "export const label = '主机数据'",
      }
      for (const [path, source] of Object.entries(files)) {
        const file = join(root, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, source)
      }
      expect(await scanPending(root)).toEqual({
        'apps/web/src/view.tsx': 1,
        'packages/ui/src/close.ts': 1,
        'apps/desktop/src/menu/items.cjs': 1,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports growth per file even when the total pending count is lower', () => {
    expect(comparePending({ 'a.ts': 2, 'b.ts': 5, 'same.ts': 1 }, { 'a.ts': 3, 'new.ts': 1, 'same.ts': 1 })).toEqual({
      increased: [
        { path: 'a.ts', previous: 2, current: 3 },
        { path: 'new.ts', previous: 0, current: 1 },
      ],
      reduced: [{ path: 'b.ts', previous: 5, current: 0 }],
    })
  })

  it('keeps the checked-in repository baseline synchronized with product sources', async () => {
    const baseline = JSON.parse(await readFile(join(ROOT, 'scripts/i18n-pending.json'), 'utf8')) as Record<string, number>
    expect(comparePending(baseline, await scanPending(ROOT))).toEqual({ increased: [], reduced: [] })
  })
})
