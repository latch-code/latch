import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalSummary } from '@latch-code/protocol'
import {
  atPrompt,
  FILL_MAX_CHARS,
  fillCommand,
  fillRefusal,
  fillTab,
  isShellLanguage,
  pasteData,
  runData,
} from '../src/panel/terminal/fill.ts'
import { CommandRuns, runFinished } from '../src/panel/terminal/runs.ts'
import type { ApiOptions } from '../src/core/api.ts'
import { DETACHED, TerminalFills } from '../src/panel/terminal/fills.ts'
import { TerminalLink, type TerminalSink } from '../src/panel/terminal/link.ts'
import { FillPlace } from '../src/panel/terminal/fills.ts'
import { MessageContent, ReasoningContent } from '../src/MessageContent.tsx'

const summary = (patch: Partial<TerminalSummary & { sessionId: string }> = {}): TerminalSummary => ({
  id: 't1',
  sessionId: 's',
  shell: 'zsh',
  folder: 'latch',
  cols: 80,
  rows: 24,
  status: 'running',
  busy: false,
  prompt: 1,
  services: [],
  sizeOwner: true,
  createdAt: '2026-11-16T00:00:00.000Z',
  ...patch,
})

describe('a command typed in at the prompt', () => {
  it('takes one plain line, the fence’s own line break aside, and nothing else', () => {
    expect(fillRefusal('pnpm test\n')).toBeUndefined()
    expect(fillCommand('pnpm test\n')).toBe('pnpm test')
    expect(fillRefusal('git log --oneline -5 | head -n 3 && echo "完成"')).toBeUndefined()
    expect(fillRefusal('pnpm test', true)).toBe('还在生成')
    expect(fillRefusal('')).toBe('没有命令')
    expect(fillRefusal('  \n')).toBe('没有命令')
    expect(fillRefusal('cd app\npnpm test')).toBe('多行命令，请复制')
    expect(fillRefusal('pnpm test\n\n')).toBe('多行命令，请复制')
    expect(fillRefusal('pnpm test\r')).toBe('多行命令，请复制')
    expect(fillRefusal('echo a\u2028rm -rf ~')).toBe('多行命令，请复制')
    expect(fillRefusal('curl https://example.test \\')).toBe('以反斜杠结尾，请复制')
    expect(fillRefusal('curl https://example.test \\  ')).toBe('以反斜杠结尾，请复制')
    expect(fillRefusal('x'.repeat(FILL_MAX_CHARS))).toBeUndefined()
    expect(fillRefusal('x'.repeat(FILL_MAX_CHARS + 1))).toBe('命令过长，请复制')
  })

  it('refuses control, invisible and direction-changing characters', () => {
    for (const hidden of [
      'echo hi\x1b[201~; rm -rf ~',
      'echo\thi',
      'echo hi\x00',
      'echo hi\x7f',
      'echo hi\x9b',
      'ls \u202egnp.exe',
      'ls\u200b -la',
      'rm\u2066 -rf\u2069 x',
      'echo \u{e0041}',
      'echo \ufeffhi',
    ])
      expect(fillRefusal(hidden), JSON.stringify(hidden)).toBe('含控制、不可见或改变方向的字符')
    // An emoji joined as it is drawn is no hidden character.
    expect(fillRefusal('echo 👩\u200d💻')).toBeUndefined()
  })

  it('never sends a line break: only the line between the paste brackets, and nothing for a refused one', () => {
    expect(pasteData('pnpm test\n')).toBe('\x1b[200~pnpm test\x1b[201~')
    const samples = ['pnpm test\n', 'npm i -g @scope/cli@latest', 'echo "a;b" && ls', 'x'.repeat(FILL_MAX_CHARS)]
    for (const sample of samples) {
      const data = pasteData(sample)!
      expect(data).toBeDefined()
      expect(data).not.toMatch(/[\r\n]/u)
      // The two brackets are the only escapes.
      expect(data.replace('\x1b[200~', '').replace('\x1b[201~', '')).not.toMatch(/[\p{Cc}]/u)
    }
    for (const refused of ['a\nb', 'a\r', 'a\x1b[201~\nb', 'a \\', 'a\u2029b', '', 'x'.repeat(FILL_MAX_CHARS + 1)])
      expect(pasteData(refused)).toBeUndefined()
  })

  it('presses Enter only for a run, once, after the closing bracket, and never for a refused line', () => {
    expect(runData('brew upgrade codex')).toBe('\x1b[200~brew upgrade codex\x1b[201~\r')
    expect(runData('npm i -g @openai/codex@latest; pi update --self')).toBe(
      '\x1b[200~npm i -g @openai/codex@latest; pi update --self\x1b[201~\r',
    )
    for (const refused of ['a\nb', 'a\r', 'a\x1b[201~\rb', 'a \\', '', 'x'.repeat(FILL_MAX_CHARS + 1)])
      expect(runData(refused)).toBeUndefined()
    // A fill never carries one.
    expect(pasteData('brew upgrade codex')).not.toContain('\r')
  })

  it('goes only to a shell waiting at its prompt with bracketed paste on', () => {
    expect(atPrompt(summary())).toBe(true)
    expect(atPrompt(summary({ busy: true, foreground: 'vim' }))).toBe(false)
    const { prompt: _prompt, ...editing } = summary()
    expect(atPrompt(editing)).toBe(false)
    expect(atPrompt(summary({ status: 'exited', exitCode: 0 }))).toBe(false)
    expect(atPrompt(summary({ login: { harnessId: 'codex', name: 'Codex' } }))).toBe(false)
    const tabs = [
      { id: 'idle', number: 1, summary: summary({ id: 'idle' }) },
      { id: 'busy', number: 2, summary: summary({ id: 'busy', busy: true }) },
    ]
    expect(fillTab(tabs, 'idle')?.id).toBe('idle')
    // A program in the active tab is never typed into: a new terminal is opened instead.
    expect(fillTab(tabs, 'busy')).toBeUndefined()
    expect(fillTab(tabs, undefined)).toBeUndefined()
    // One command per prompt: a second waits for a new prompt, or goes to a new terminal.
    const filled = new Map([['idle', 1]])
    expect(atPrompt(summary({ id: 'idle' }), filled)).toBe(false)
    expect(fillTab(tabs, 'idle', filled)).toBeUndefined()
    expect(fillTab([{ id: 'idle', number: 1, summary: summary({ id: 'idle', prompt: 2 }) }], 'idle', filled)?.id).toBe('idle')
  })

  it('offers the action on shell code blocks only', () => {
    for (const language of ['sh', 'bash', 'zsh', 'fish', 'shell', 'Bash']) expect(isShellLanguage(language)).toBe(true)
    for (const language of [undefined, 'console', 'text', 'python', 'ps1', 'js']) expect(isShellLanguage(language)).toBe(false)
  })
})

describe('fill requests', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('waits for the surface of its place, which takes it once; a newer request replaces it, and the deadline ends it', async () => {
    vi.useFakeTimers()
    const fills = new TerminalFills(1000)
    const first = fills.request('s1', 'pnpm test')
    expect(fills.waiting('s2')).toBeUndefined()
    expect(fills.waiting(DETACHED)).toBeUndefined()
    const asked = fills.waiting('s1')!
    expect(asked.command).toBe('pnpm test')
    const second = fills.request('s1', 'pnpm build')
    await expect(first).rejects.toThrow('已换成新的命令')
    const taken = fills.waiting('s1')!
    fills.take(taken)
    expect(fills.waiting('s1')).toBeUndefined()
    taken.settle()
    await expect(second).resolves.toBeUndefined()
    const late = fills.request(DETACHED, 'npm i -g x')
    vi.advanceTimersByTime(1000)
    await expect(late).rejects.toThrow('终端没有准备好')
    expect(fills.waiting(DETACHED)).toBeUndefined()
  })

  it('tells when a run is over: the shell back at a later prompt, or the terminal ended or went', () => {
    expect(runFinished({ prompt: 3 }, summary({ prompt: 3 }))).toBe(false)
    const { prompt: _prompt, ...running } = summary({ busy: true })
    expect(runFinished({ prompt: 3 }, running)).toBe(false)
    expect(runFinished({ prompt: 3 }, summary({ prompt: 4 }))).toBe(true)
    // An updater asking a question at its own prompt is still running.
    expect(runFinished({ prompt: 3 }, summary({ busy: true, foreground: 'npm', prompt: 4 }))).toBe(false)
    expect(runFinished({ prompt: 3 }, summary({ status: 'exited', exitCode: 1 }))).toBe(true)
    expect(runFinished({ prompt: 3 }, undefined)).toBe(true)
  })

  /** A Host with one project's terminals: what was asked, and the list it answers with. */
  function fakeHost(created: TerminalSummary) {
    const calls: Array<{ method: string; path: string; body?: unknown }> = []
    const host = {
      calls,
      listed: [] as TerminalSummary[],
      refuse: undefined as string | undefined,
      request: async <T>(path: string, options?: ApiOptions): Promise<T> => {
        calls.push({ method: options?.method ?? 'GET', path, ...(options?.body === undefined ? {} : { body: options.body }) })
        if (options?.method !== 'POST') return { terminals: host.listed } as T
        if (path === 'workspaces/default/terminals') {
          if (host.refuse) throw new Error(host.refuse)
          host.listed = [created]
          return { terminal: created } as T
        }
        return {} as T
      },
    }
    return host
  }
  const typed = (body: unknown) => Buffer.from((body as { data: string }).data, 'base64').toString('latin1')

  it('opens a terminal out of view, runs the line at its first prompt, and keeps the output of what did not update', async () => {
    const { prompt: _prompt, ...starting } = summary({ id: 't1' })
    const host = fakeHost(starting)
    let ticking: (() => void) | undefined
    const runs = new CommandRuns(
      host.request,
      run => {
        ticking = run
        return () => (ticking = undefined)
      },
      // The shell reaches its prompt while the run waits for it.
      async () => {
        host.listed = [summary({ id: 't1', prompt: 1 })]
      },
    )
    const finished = vi.fn(async () => ['pi'])
    const started = runs.run({
      place: { workspaceId: 'default' },
      command: 'brew upgrade codex; pi update --self',
      title: 'Codex, pi',
      keys: ['codex', 'pi'],
      onFinished: finished,
    })
    // Busy from the press, before anything was typed.
    expect(runs.running('codex') && runs.running('pi')).toBe(true)
    await started
    expect(host.calls.filter(call => call.method === 'POST')).toEqual([
      { method: 'POST', path: 'workspaces/default/terminals', body: { cols: 80, rows: 24 } },
      { method: 'POST', path: 'workspaces/default/terminals/t1/input', body: expect.anything() },
    ])
    expect(typed(host.calls.at(-1)!.body)).toBe('\x1b[200~brew upgrade codex; pi update --self\x1b[201~\r')
    expect(runs.title('t1')).toBe('Codex, pi')
    expect(ticking).toBeDefined()
    // A key already running is not run twice.
    await runs.run({ place: { workspaceId: 'default' }, command: 'pi update --self', title: 'pi', keys: ['pi'], onFinished: finished })
    expect(host.calls.filter(call => call.method === 'POST')).toHaveLength(2)

    host.listed = [summary({ id: 't1', busy: true, prompt: undefined })]
    await runs.poll()
    expect(finished).not.toHaveBeenCalled()
    host.listed = [summary({ id: 't1', prompt: 2 })]
    await runs.poll()
    await vi.waitFor(() => expect(runs.failed('pi')).toBe(true))
    expect(finished).toHaveBeenCalledTimes(1)
    // Codex updated; pi did not, and its output is there to read.
    expect(runs.running('codex') || runs.running('pi')).toBe(false)
    expect(runs.failed('codex')).toBe(false)
    expect(runs.viewable('pi')).toBe(true)
    expect(ticking).toBeUndefined()

    runs.reveal('pi')
    expect(runs.revealed()).toMatchObject({ workspaceId: 'default', title: 'Codex, pi', running: false, at: { terminalId: 't1' } })
    // Closing the output: it was read, and the terminal goes.
    runs.dismiss()
    expect(runs.revealed()).toBeUndefined()
    expect(runs.failed('pi')).toBe(false)
    expect(runs.title('t1')).toBeUndefined()
    expect(host.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t1/close', body: {} })
  })

  it('closes the terminal of a run that did what it was for, and of one a later check finds updated after all', async () => {
    const host = fakeHost(summary({ id: 't1', prompt: 1 }))
    const runs = new CommandRuns(
      host.request,
      () => () => undefined,
      async () => undefined,
    )
    await runs.run({
      place: { workspaceId: 'default' },
      command: 'agy update',
      title: 'Antigravity',
      keys: ['agy'],
      onFinished: async () => [],
    })
    host.listed = [summary({ id: 't1', prompt: 2 })]
    await runs.poll()
    await vi.waitFor(() => expect(host.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t1/close', body: {} }))
    expect(runs.failed('agy') || runs.viewable('agy')).toBe(false)

    // The read after it did not come: every key keeps the output, until a later check no longer lists them.
    const again = fakeHost(summary({ id: 't2', prompt: 1 }))
    const later = new CommandRuns(
      again.request,
      () => () => undefined,
      async () => undefined,
    )
    await later.run({
      place: { workspaceId: 'default' },
      command: 'npm i -g @openai/codex@latest; agy update',
      title: 'Codex, Antigravity',
      keys: ['codex', 'agy'],
      onFinished: async () => Promise.reject(new Error('offline')),
    })
    again.listed = [summary({ id: 't2', prompt: 2 })]
    await later.poll()
    await vi.waitFor(() => expect(later.failed('codex') && later.failed('agy')).toBe(true))
    later.settle(['codex'])
    expect([later.failed('codex'), later.failed('agy')]).toEqual([true, false])
    expect(again.calls.some(call => call.path.endsWith('/close'))).toBe(false)
    later.settle([])
    expect(later.failed('codex')).toBe(false)
    expect(again.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t2/close', body: {} })
  })

  it('lets go of the keys when the project or the terminal could not take the line, and follows nothing', async () => {
    const finished = vi.fn(async () => [])
    const input = { command: 'agy update', title: 'Antigravity', keys: ['agy'], onFinished: finished }
    const host = fakeHost(summary({ id: 't1', prompt: 1 }))
    const runs = new CommandRuns(
      host.request,
      () => () => undefined,
      async () => undefined,
    )
    await expect(runs.run({ ...input, place: { workspaceId: 'default', unavailable: '默认项目的文件夹不在了' } })).rejects.toThrow(
      '默认项目的文件夹不在了',
    )
    host.refuse = '已有 8 个终端'
    await expect(runs.run({ ...input, place: { workspaceId: 'default' } })).rejects.toThrow('已有 8 个终端')
    expect(host.calls.filter(call => call.path.endsWith('/input'))).toEqual([])

    // A shell that never reaches a prompt with bracketed paste on gets nothing, and the terminal opened for it goes.
    const { prompt: _prompt, ...silent } = summary({ id: 't3' })
    const stuck = fakeHost(silent)
    const waiting = new CommandRuns(
      stuck.request,
      () => () => undefined,
      async () => undefined,
    )
    await expect(waiting.run({ ...input, place: { workspaceId: 'default' } })).rejects.toThrow('终端没有准备好')
    expect(stuck.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t3/close', body: { force: true } })
    expect(stuck.calls.filter(call => call.path.endsWith('/input'))).toEqual([])
    expect(runs.running('agy') || waiting.running('agy') || waiting.viewable('agy')).toBe(false)
    expect(waiting.title('t3')).toBeUndefined()
    expect(finished).not.toHaveBeenCalled()
  })

  it('types the paste in one input call behind earlier keys, and says when the Host turned it down', async () => {
    const bodies: string[] = []
    let refuse = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        if (refuse) return Response.json({ error: 'host-updating', message: '正在安装更新' }, { status: 409 })
        bodies.push(Buffer.from((JSON.parse(String(init.body)) as { data: string }).data, 'base64').toString('latin1'))
        return Response.json({ accepted: true })
      }),
    )
    const failures: string[] = []
    const sink: TerminalSink = {
      write: () => undefined,
      reset: () => undefined,
      summary: () => undefined,
      closed: () => undefined,
      connection: () => undefined,
      inputFailed: text => failures.push(text),
    }
    const link = new TerminalLink('s', 't', sink)
    link.send('l')
    await link.sendWhole(pasteData('pnpm test')!)
    expect(bodies).toEqual(['l', '\x1b[200~pnpm test\x1b[201~'])
    refuse = true
    await expect(link.sendWhole(pasteData('pnpm build')!)).rejects.toThrow('正在安装更新')
    expect(failures).toEqual(['这台电脑正在安装更新，安装完成后再试。'])
  })
})

describe('the action on a reply', () => {
  const inSession = (child: ReactNode) => renderToStaticMarkup(createElement(FillPlace.Provider, { value: 's1' }, child))
  const action = /aria-label="在终端里打开"[^>]*/u

  it('sits beside copy on a settled shell block, where this Mac has the session’s terminal', () => {
    const html = inSession(createElement(MessageContent, { text: '运行：\n\n```sh\npnpm test\n```\n' }))
    expect(html).toMatch(action)
    expect(html.match(action)![0]).not.toContain('aria-disabled')
    expect(html.indexOf('在终端里打开')).toBeLessThan(html.indexOf('复制代码'))
    // Anywhere else (another device, a file's preview), only copy remains; other languages have none.
    expect(renderToStaticMarkup(createElement(MessageContent, { text: '```sh\npnpm test\n```\n' }))).not.toContain('在终端里打开')
    expect(inSession(createElement(MessageContent, { text: '```sh\npnpm test\n```\n', path: 'docs/a.md' }))).not.toContain('在终端里打开')
    expect(inSession(createElement(MessageContent, { text: '```python\nprint(1)\n```\n' }))).not.toContain('在终端里打开')
  })

  it('is turned down, with its reason, for a block that is still arriving, has more lines or hides characters', () => {
    const streaming = inSession(createElement(MessageContent, { text: '```sh\npnpm te', streaming: true }))
    expect(streaming.match(action)![0]).toContain('aria-disabled="true"')
    expect(streaming).toContain('aria-description="还在生成"')
    expect(streaming).toMatch(/role="tooltip"[^>]*><span>还在生成<\/span>/u)
    const lines = inSession(createElement(MessageContent, { text: '```bash\ncd app\npnpm test\n```\n' }))
    expect(lines.match(action)![0]).toContain('aria-disabled="true"')
    const hidden = inSession(createElement(MessageContent, { text: '```sh\nls \u202egnp.exe\n```\n' }))
    expect(hidden.match(action)![0]).toContain('aria-disabled="true"')
    expect(hidden).toContain('含控制、不可见或改变方向的字符')
  })

  it('draws a shell block in reported reasoning as a code block with the action; any other fence stays text', () => {
    const html = inSession(createElement(ReasoningContent, { text: '先装依赖：\n\n```sh\npnpm install\n```\n\n```js\nalert(1)\n```' }))
    expect(html).toMatch(action)
    expect(html.match(/aria-label="在终端里打开"/gu)).toHaveLength(1)
    expect(html).toContain('```js')
  })
})
