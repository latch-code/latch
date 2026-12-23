import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalSummary } from '@latch-code/protocol'
import { atPrompt, FILL_MAX_CHARS, fillCommand, fillRefusal, fillTab, isShellLanguage, pasteData } from '../src/panel/terminal/fill.ts'
import { CommandRuns, runFinished } from '../src/panel/terminal/runs.ts'
import { pageApi, type ApiOptions, type HostApi } from '../src/core/api.ts'
import { DETACHED, TerminalFills } from '../src/panel/terminal/fills.ts'
import { TerminalLink, type TerminalSink } from '../src/panel/terminal/link.ts'
import { FillPlace } from '../src/panel/terminal/fills.ts'
import { MessageContent, ReasoningContent } from '../src/MessageContent.tsx'
import { fakeHostApi } from './host-api.ts'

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

  const api = fakeHostApi()
  const other = fakeHostApi('b'.repeat(52))

  it('waits for the surface of its place, which takes it once; a newer request replaces it, and the deadline ends it', async () => {
    vi.useFakeTimers()
    const fills = new TerminalFills(1000)
    const first = fills.request(api, 's1', 'pnpm test')
    expect(fills.waiting(api, 's2')).toBeUndefined()
    expect(fills.waiting(api, DETACHED)).toBeUndefined()
    // The same place on another computer is another place.
    expect(fills.waiting(other, 's1')).toBeUndefined()
    const asked = fills.waiting(api, 's1')!
    expect(asked.command).toBe('pnpm test')
    const second = fills.request(api, 's1', 'pnpm build')
    await expect(first).rejects.toThrow('已换成新的命令')
    const taken = fills.waiting(api, 's1')!
    fills.take(taken)
    expect(fills.waiting(api, 's1')).toBeUndefined()
    taken.settle()
    await expect(second).resolves.toBeUndefined()
    const late = fills.request(api, DETACHED, 'npm i -g x')
    vi.advanceTimersByTime(1000)
    await expect(late).rejects.toThrow('终端没有准备好')
    expect(fills.waiting(api, DETACHED)).toBeUndefined()
  })

  it('tells when a Host-started update run is over: the terminal exited, failed or went', () => {
    expect(runFinished(summary({ status: 'running', busy: true }))).toBe(false)
    expect(runFinished(summary({ status: 'running', busy: false }))).toBe(false)
    expect(runFinished(summary({ status: 'exited', exitCode: 0 }))).toBe(true)
    expect(runFinished(summary({ status: 'exited', exitCode: 1 }))).toBe(true)
    expect(runFinished(summary({ status: 'failed' }))).toBe(true)
    expect(runFinished(undefined)).toBe(true)
  })

  /** A Host with one project's update terminals: what was asked, and the list it answers with. */
  function fakeHost(created: TerminalSummary & { workspaceId: string }) {
    const calls: Array<{ method: string; path: string; body?: unknown }> = []
    const host = {
      calls,
      listed: [] as TerminalSummary[],
      refuse: undefined as string | undefined,
      keys: undefined as string[] | undefined,
      request: async <T>(path: string, options?: ApiOptions): Promise<T> => {
        calls.push({ method: options?.method ?? 'GET', path, ...(options?.body === undefined ? {} : { body: options.body }) })
        if (options?.method !== 'POST') return { terminals: host.listed } as T
        if (path === 'harnesses/update-terminal') {
          if (host.refuse) throw new Error(host.refuse)
          host.listed = [created]
          const ids = (options.body as { ids: string[] }).ids
          return { terminal: created, keys: host.keys ?? ids } as T
        }
        return {} as T
      },
    }
    return Object.assign(host, { api: fakeHostApi().mockImplementation(host.request as HostApi) })
  }
  const workspaceSummary = (patch: Partial<TerminalSummary & { workspaceId: string }> = {}): TerminalSummary & { workspaceId: string } => ({
    id: 't1',
    workspaceId: 'default',
    shell: 'zsh',
    folder: 'latch',
    cols: 80,
    rows: 24,
    status: 'running',
    busy: true,
    services: [],
    sizeOwner: true,
    createdAt: '2026-11-16T00:00:00.000Z',
    ...patch,
  })

  it('asks the Host to start an update terminal out of view and keeps the output of what did not update', async () => {
    const host = fakeHost(workspaceSummary({ id: 't1' }))
    let ticking: (() => void) | undefined
    const runs = new CommandRuns(run => {
      ticking = run
      return () => (ticking = undefined)
    })
    const finished = vi.fn(async () => ['pi'])
    const started = runs.run(host.api, {
      place: { workspaceId: 'default' },
      title: 'Codex, pi',
      keys: ['codex', 'pi'],
      onFinished: finished,
    })
    // Busy from the press, before the Host answers.
    expect(runs.running(host.api, 'codex') && runs.running(host.api, 'pi') && runs.anyRunning(host.api)).toBe(true)
    await started
    expect(host.calls).toEqual([
      {
        method: 'POST',
        path: 'harnesses/update-terminal',
        body: { ids: ['codex', 'pi'], workspaceId: 'default', cols: 80, rows: 24 },
      },
    ])
    expect(runs.title('t1')).toBe('Codex, pi')
    expect(runs.viewable(host.api, 'codex') && runs.viewable(host.api, 'pi')).toBe(true)
    expect(ticking).toBeDefined()
    // A key already running is not run twice.
    await runs.run(host.api, { place: { workspaceId: 'default' }, title: 'pi', keys: ['pi'], onFinished: finished })
    expect(host.calls.filter(call => call.method === 'POST')).toHaveLength(1)

    // Another computer lists the same Harness; its run is its own.
    expect(runs.running(other, 'codex') || runs.anyRunning(other) || runs.viewable(other, 'codex')).toBe(false)

    await runs.poll()
    expect(finished).not.toHaveBeenCalled()
    host.listed = [workspaceSummary({ id: 't1', status: 'exited', exitCode: 1, busy: false })]
    await runs.poll()
    await vi.waitFor(() => expect(runs.failed(host.api, 'pi')).toBe(true))
    expect(finished).toHaveBeenCalledWith(['codex', 'pi'])
    // Codex updated; pi did not, and its output is there to read.
    expect(runs.running(host.api, 'codex') || runs.running(host.api, 'pi') || runs.anyRunning(host.api)).toBe(false)
    expect(runs.failed(host.api, 'codex')).toBe(false)
    expect(runs.viewable(host.api, 'pi')).toBe(true)
    expect(ticking).toBeUndefined()

    runs.reveal(host.api, 'pi')
    expect(runs.revealed()).toMatchObject({ workspaceId: 'default', title: 'Codex, pi', running: false, at: { terminalId: 't1' } })
    // Closing the output: it was read, and the terminal goes.
    runs.dismiss()
    expect(runs.revealed()).toBeUndefined()
    expect(runs.failed(host.api, 'pi')).toBe(false)
    expect(runs.title('t1')).toBeUndefined()
    expect(host.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t1/close', body: {} })
  })

  it('closes the terminal of a run that did what it was for, and of one a later check finds updated after all', async () => {
    const host = fakeHost(workspaceSummary({ id: 't1' }))
    const runs = new CommandRuns(() => () => undefined)
    await runs.run(host.api, {
      place: { workspaceId: 'default' },
      title: 'Antigravity',
      keys: ['agy'],
      onFinished: async () => [],
    })
    host.listed = [workspaceSummary({ id: 't1', status: 'exited', exitCode: 0, busy: false })]
    await runs.poll()
    await vi.waitFor(() => expect(host.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t1/close', body: {} }))
    expect(runs.failed(host.api, 'agy') || runs.viewable(host.api, 'agy')).toBe(false)

    // The read after it did not come: every key keeps the output, until a later check no longer lists them.
    const again = fakeHost(workspaceSummary({ id: 't2' }))
    const later = new CommandRuns(() => () => undefined)
    await later.run(again.api, {
      place: { workspaceId: 'default' },
      title: 'Codex, Antigravity',
      keys: ['codex', 'agy'],
      onFinished: async () => Promise.reject(new Error('offline')),
    })
    again.listed = [workspaceSummary({ id: 't2', status: 'exited', exitCode: 0, busy: false })]
    await later.poll()
    await vi.waitFor(() => expect(later.failed(again.api, 'codex') && later.failed(again.api, 'agy')).toBe(true))
    later.settle(again.api, ['codex'])
    expect([later.failed(again.api, 'codex'), later.failed(again.api, 'agy')]).toEqual([true, false])
    expect(again.calls.some(call => call.path.endsWith('/close'))).toBe(false)
    later.settle(again.api, [])
    expect(later.failed(again.api, 'codex')).toBe(false)
    expect(again.calls.at(-1)).toEqual({ method: 'POST', path: 'workspaces/default/terminals/t2/close', body: {} })
  })

  it('lets go of the keys when the project or Host refused to start, and drops unstarted keys', async () => {
    const finished = vi.fn(async () => [])
    const input = { title: 'Antigravity', keys: ['agy'], onFinished: finished }
    const host = fakeHost(workspaceSummary({ id: 't1' }))
    const runs = new CommandRuns(() => () => undefined)
    await expect(
      runs.run(host.api, { ...input, place: { workspaceId: 'default', unavailable: '默认项目的文件夹不在了' } }),
    ).rejects.toThrow('默认项目的文件夹不在了')
    host.refuse = '已有 8 个终端'
    await expect(runs.run(host.api, { ...input, place: { workspaceId: 'default' } })).rejects.toThrow('已有 8 个终端')
    expect(runs.running(host.api, 'agy') || runs.viewable(host.api, 'agy')).toBe(false)
    expect(runs.title('t1')).toBeUndefined()
    expect(finished).not.toHaveBeenCalled()

    // Host only started the key that still had an update command.
    host.refuse = undefined
    host.keys = ['codex']
    await runs.run(host.api, { place: { workspaceId: 'default' }, title: 'Codex, pi', keys: ['codex', 'pi'], onFinished: finished })
    expect(runs.running(host.api, 'codex')).toBe(true)
    expect(runs.running(host.api, 'pi')).toBe(false)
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
    const link = new TerminalLink(pageApi, 's', 't', sink)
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
