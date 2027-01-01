// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { PromptQueueItem } from '@latch-code/protocol'
import { Composer } from '../src/composer/Composer.tsx'
import { promptInputOf } from '../src/composer/PromptEditor.tsx'
import { QueueDrawer } from '../src/composer/QueueDrawer.tsx'
import { MessageRow } from '../src/components/MessageRow.tsx'
import { ApiError, readPending, submissionRequest, writePending } from '../src/core/api.ts'
import { describeFailure } from '../src/core/securityCopy.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { shortcutBindings } from '../src/core/shortcutBindings.ts'
import { followUpKeyLabels } from '../src/workbenchShortcuts.ts'
// happy-dom has no popover layout. The composer still opens suggestions and handles all of the editor's keys.
vi.mock('@latch-code/ui', async importOriginal => ({ ...(await importOriginal<typeof import('@latch-code/ui')>()), Suggest: () => null }))
const noop = () => {}
const run = { approvals: 0, cancel: 'idle' as const, onRevealApprovals: noop, onCancel: noop }
const composer = (props: Partial<ComponentProps<typeof Composer>>) =>
  createElement(Composer, {
    textareaRef: { current: null },
    variant: 'session',
    label: 'Continue',
    placeholder: 'Continue',
    draft: 'Next',
    onDraft: noop,
    pending: null,
    sending: false,
    error: '',
    onRetry: noop,
    canSend: true,
    onSubmit: noop,
    onQueue: noop,
    sendKey: 'enter',
    coarse: false,
    controls: null,
    run,
    ...props,
  })
const renderComposer = (queueable: boolean, steerable = false, followUpDefault: 'steer' | 'queue' = 'steer') =>
  renderToStaticMarkup(composer({ queueable, steerable, followUpDefault }))
const item: PromptQueueItem = {
  id: 'item',
  text: 'Follow-up <script>bad()</script>',
  queuedAt: '2026-10-25T06:00:00.000Z',
  state: 'waiting',
}
const drawer = (items: PromptQueueItem[], canSend: boolean, options: Partial<ComponentProps<typeof QueueDrawer>> = {}) =>
  createElement(QueueDrawer, {
    sessionId: 'task',
    items,
    canSend,
    canRemove: true,
    running: false,
    queueControl: true,
    onRemovedUnknown: noop,
    onEdit: noop,
    onChanged: async () => {},
    ...options,
  })
function tray(...args: Parameters<typeof drawer>): string {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    act(() => root.render(drawer(...args)))
    act(() => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!.click())
    return host.innerHTML
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
}
describe('queued follow-up presentation', () => {
  it('opens directly on the first item matching the summary, even past the first batch, without focusing a send action', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      const items: PromptQueueItem[] = Array.from({ length: 40 }, (_, i) => ({ ...item, id: String(i), text: 'Next ' + i }))
      items[0]!.state = 'parked'
      items[30]!.state = 'parked'
      items[30]!.delivery = 'uncertain'
      act(() => root.render(drawer(items, true)))
      act(() => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!.click())
      expect(document.activeElement?.classList.contains('prompt-queue-row')).toBe(true)
      expect(document.activeElement?.textContent).toContain('Next 30')
      expect(document.activeElement?.textContent).toContain('发送结果未确认')
      expect(host.querySelectorAll('.prompt-queue-row')).toHaveLength(31)
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
  it('starts compact, keeps the chosen view across updates and resets when the queue empties or changes sessions', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (items: PromptQueueItem[], sessionId = 'a') => act(() => root.render(drawer(items, true, { sessionId })))
    const toggle = () => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!
    const expanded = () => toggle().getAttribute('aria-expanded')
    const other = { ...item, id: 'other', text: 'Do not reveal' }
    try {
      render([item])
      expect(expanded()).toBe('false')
      expect(host.textContent).not.toContain(item.text)
      expect(host.querySelector('.prompt-queue-list')).toBeNull()
      expect(document.getElementById(toggle().getAttribute('aria-controls')!)).not.toBeNull()
      render([item, { ...other, state: 'parked' }])
      expect(expanded()).toBe('false')
      expect(toggle().textContent).toContain('接下来 · 2')
      expect(toggle().textContent).toContain('已暂停')
      expect(toggle().textContent).not.toContain(other.text)
      act(() => toggle().click())
      expect(expanded()).toBe('true')
      expect(host.querySelectorAll('.prompt-queue-row')).toHaveLength(2)
      render([other])
      expect(expanded()).toBe('true')
      act(() => toggle().click())
      render([{ ...other, state: 'parked', delivery: 'uncertain' }])
      expect(expanded()).toBe('false')
      expect(toggle().textContent).toContain('发送结果未确认')
      act(() => toggle().click())
      render([other], 'b')
      expect(expanded()).toBe('false')
      act(() => toggle().click())
      render([], 'b')
      expect(host.textContent).toBe('')
      render([item], 'b')
      expect(expanded()).toBe('false')
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
  it('mounts long queues in batches and follows the Host order across removals and moves', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const queue = Array.from({ length: 61 }, (_, i) => ({ ...item, id: 'item-' + i, text: 'Message ' + i }))
    const render = (items: PromptQueueItem[]) =>
      act(() =>
        root.render(
          createElement(QueueDrawer, {
            sessionId: 'task',
            items,
            canSend: false,
            canRemove: false,
            running: true,
            queueControl: true,
            onEdit: undefined,
            onRemovedUnknown: noop,
            onChanged: async () => {},
          }),
        ),
      )
    const visible = () => [...host.querySelectorAll('li:not([aria-hidden]) .prompt-queue-text')].map(node => node.textContent)
    try {
      render(queue)
      expect(host.querySelector('.prompt-queue-title')?.textContent).toBe('接下来 · 61')
      expect(visible()).toEqual([])
      act(() => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!.click())
      expect(visible()).toEqual(queue.slice(0, 24).map(entry => entry.text))
      const list = host.querySelector<HTMLElement>('.prompt-queue-list')!
      Object.defineProperties(list, { scrollHeight: { value: 800 }, clientHeight: { value: 200 }, scrollTop: { value: 550 } })
      act(() => {
        list.dispatchEvent(new Event('scroll'))
      })
      expect(visible()).toHaveLength(48)
      act(() => list.querySelector('button')!.click())
      expect(visible()).toEqual(queue.map(entry => entry.text))
      const next = [queue.at(-1)!, ...queue.slice(1, -1)]
      render(next)
      expect(visible()).toEqual(next.map(entry => entry.text))
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })

  it('gives each row one menu with its order, 编辑 and 移除, and none when the row allows nothing', () => {
    const two = [item, { ...item, id: 'other', text: 'Second' }]
    const html = tray(two, true)
    expect(html.match(/role="menu" aria-label="排队消息操作"/g)).toHaveLength(2)
    for (const label of ['下移', '上移', '编辑', '移除']) expect(html).toContain(`data-label="${label}"`)
    expect(html).not.toContain(' title=')
    const bare = tray([item], false, { canRemove: false, onEdit: undefined })
    expect(bare).not.toContain('排队消息操作')
  })
  it('marks the item being edited by ID and gives attachment-only messages their own primary line', () => {
    const photo = { ...item, id: 'photo', text: '', attachmentCount: 2 }
    const html = tray([item, photo], true, { editingId: photo.id })
    const dom = new DOMParser().parseFromString(html, 'text/html')
    const current = dom.querySelector('.prompt-queue-row[aria-current="true"]')!
    expect(current.querySelector('.prompt-queue-text')?.textContent).toBe('2 个附件')
    expect(current.querySelector('.prompt-queue-editing')?.textContent).toBe('编辑中')
    expect(dom.querySelector('[draggable="true"]')).toBeNull()
    expect(dom.querySelectorAll('.prompt-queue-grip')).toHaveLength(2)
  })
  it('puts a queued draft in the stop slot on desktop and touch', () => {
    const capable = renderComposer(true)
    expect(capable).toContain('aria-label="排队发送"')
    expect(capable).not.toContain('aria-label="停止"')
    const touch = renderToStaticMarkup(composer({ queueable: true, coarse: true }))
    expect(touch).toContain('aria-label="排队发送"')
    expect(touch).not.toContain('aria-label="停止"')
    // A turn that takes nothing now: the send stays in the slot, held, until the draft is cleared.
    const regular = renderComposer(false)
    expect(regular).not.toContain('aria-label="排队发送"')
    expect(regular).not.toContain('aria-label="停止"')
    expect(regular).toMatch(/aria-label="发送"[^>]*aria-disabled="true"/u)
    expect(renderToStaticMarkup(composer({ draft: '' })).match(/aria-label="停止"/g)).toHaveLength(1)
  })
  it('describes queue limits only when the current draft can be queued', () => {
    const queueNotice = 'This message cannot search chats when queued.'
    const withDraft = renderToStaticMarkup(composer({ queueNotice, queueable: true, steerable: true }))
    expect(withDraft).toContain(queueNotice)
    expect(withDraft).toMatch(/aria-describedby="[^"]+"/u)
    expect(renderToStaticMarkup(composer({ queueNotice, queueable: true, coarse: true }))).toContain(queueNotice)
    expect(renderToStaticMarkup(composer({ queueNotice, queueable: true, draft: '' }))).not.toContain(queueNotice)
    expect(renderToStaticMarkup(composer({ queueNotice, steerable: true }))).not.toContain(queueNotice)
    expect(renderToStaticMarkup(composer({ queueNotice, queueable: true, canSend: false }))).not.toContain(queueNotice)
    expect(renderComposer(true, true)).not.toContain(queueNotice)
  })
  it('restores stop when the draft is cleared and stops once while waiting for the receipt', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const onCancel = vi.fn(),
      onDraft = vi.fn(),
      onSubmit = vi.fn(),
      onQueue = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (draft: string, cancel: 'idle' | 'cancelling' = 'idle') =>
      act(() =>
        root.render(composer({ draft, queueable: true, steerable: true, onDraft, onSubmit, onQueue, run: { ...run, cancel, onCancel } })),
      )
    const stop = () => host.querySelector<HTMLButtonElement>('button[aria-label="停止"]')
    try {
      render('Next')
      expect(stop()).toBeNull()
      expect(host.querySelector('button[aria-label="立即发送"]')).not.toBeNull()
      render('')
      expect(host.querySelector('button[aria-label="立即发送"]')).toBeNull()
      act(() => stop()!.click())
      render('', 'cancelling')
      expect(stop()?.getAttribute('aria-busy')).toBe('true')
      act(() => stop()!.click())
      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(onDraft).not.toHaveBeenCalled()
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onQueue).not.toHaveBeenCalled()
      expect(promptInputOf(host)?.value).toBe('')
      expect(promptInputOf(host)?.disabled).toBe(false)
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
  it('labels one submit button with the available default and offers both actions in its menu', () => {
    const html = renderComposer(true, true)
    expect(html).toMatch(/type="submit"[^>]*aria-label="立即发送"/u)
    expect(html).not.toMatch(/type="submit"[^>]*aria-label="排队发送"/u)
    expect(html).toContain('role="menu" aria-label="选择发送方式"')
    expect(html).toContain('data-label="排队发送"')
    expect(html).toContain('data-label="立即发送"')
    expect(html.match(/role="menuitem"/g)).toHaveLength(2)
    expect(html).toContain(`>${followUpKeyLabels(null, 'Mod+Enter', false)[0]}</kbd>`)
    expect(html).toContain('>Enter</kbd>')
    const modEnterHtml = renderToStaticMarkup(composer({ queueable: true, steerable: true, sendKey: 'mod-enter' }))
    expect(modEnterHtml).toContain(`>${followUpKeyLabels(null, 'Mod+Shift+Enter', false)[0]}</kbd>`)
    expect(renderComposer(true, true, 'queue')).toMatch(/type="submit"[^>]*aria-label="排队发送"/u)
    expect(renderComposer(false, true, 'queue')).toMatch(/type="submit"[^>]*aria-label="立即发送"/u)
    expect(renderComposer(false, true)).not.toContain('选择发送方式')
    expect(renderComposer(true)).not.toContain('选择发送方式')
    expect(renderComposer(true)).not.toMatch(/type="submit"[^>]*aria-label="立即发送"/u)
  })
  it('sends each named shortcut to its available action and keeps the primary send key', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const bindings = vi.spyOn(shortcutBindings, 'bindings').mockReturnValue({ 'send-now': 'Mod+Shift+KeyI' })
    const onSubmit = vi.fn(),
      onQueue = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const render = (props: Partial<ComponentProps<typeof Composer>> = {}) =>
      act(() => root.render(composer({ queueable: true, steerable: true, onSubmit, onQueue, ...props })))
    const key = (key: string, code: string, modifiers: KeyboardEventInit = {}) =>
      act(() => {
        host
          .querySelector<HTMLElement>('.cm-content')!
          .dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...modifiers }))
      })
    const alternate = { ctrlKey: true }
    const modShift = { ctrlKey: true, shiftKey: true }
    try {
      render()
      expect(host.querySelector('[data-label="立即发送"] kbd')?.textContent).toBe(
        followUpKeyLabels('Enter', 'Mod+Shift+KeyI', false).join(' / '),
      )
      key('Enter', 'Enter', alternate)
      expect(onQueue).toHaveBeenCalledTimes(1)
      key('I', 'KeyI', modShift)
      key('Enter', 'Enter')
      expect(onSubmit).toHaveBeenCalledTimes(2)
      render({ followUpDefault: 'queue' })
      key('I', 'KeyI', modShift)
      expect(onSubmit).toHaveBeenCalledTimes(3)
      key('Enter', 'Enter')
      expect(onQueue).toHaveBeenCalledTimes(2)
      key('Enter', 'Enter', alternate)
      key('Enter', 'Enter', { altKey: true, ctrlKey: true })
      key('I', 'KeyI', { ...modShift, isComposing: true })
      render({ steerable: false })
      key('I', 'KeyI', modShift)
      render({ sending: true })
      key('I', 'KeyI', modShift)
      render({ pending: { sessionId: 'task', requestId: 'held', prompt: 'Earlier' } })
      key('I', 'KeyI', modShift)
      const answer = vi.fn()
      render({ answer: { kind: 'question', onSubmit: answer } })
      key('Enter', 'Enter', alternate)
      expect(answer).not.toHaveBeenCalled()
      render({ queueable: false, steerable: false, answer: { kind: 'question', onSubmit: answer } })
      key('Enter', 'Enter', alternate)
      expect(answer).toHaveBeenCalledTimes(1)
      render({ draft: '/x', commands: [{ name: 'xyz', description: 'Example' }] })
      expect(host.querySelector('.cm-content')?.getAttribute('aria-autocomplete')).toBe('list')
      key('I', 'KeyI', modShift)
      render({ draft: '/clear' })
      key('I', 'KeyI', modShift)
      render({ readOnly: '只读' })
      expect(host.querySelector('.cm-content')).toBeNull()
      expect(onSubmit).toHaveBeenCalledTimes(3)
      expect(onQueue).toHaveBeenCalledTimes(2)
      bindings.mockReturnValue({ 'queue-message': 'Mod+Shift+KeyQ', sidebar: 'Mod+Shift+Enter' })
      render({ sendKey: 'mod-enter' })
      key('Enter', 'Enter', modShift)
      expect(onQueue).toHaveBeenCalledTimes(2)
      expect(onSubmit).toHaveBeenCalledTimes(3)
      key('Q', 'KeyQ', modShift)
      expect(onQueue).toHaveBeenCalledTimes(3)
    } finally {
      act(() => root.unmount())
      host.remove()
      bindings.mockRestore()
      vi.unstubAllGlobals()
    }
  })
  it('retains attachment IDs when retrying immediate delivery without text', () => {
    expect(submissionRequest({ sessionId: 'task', prompt: '', requestId: 'same', steer: true, attachmentIds: ['image'] })).toEqual({
      path: 'tasks/task/prompt',
      body: { prompt: '', requestId: 'same', steer: true, attachmentIds: ['image'] },
    })
  })
  it('keeps the queue intent in an exact retry body', () => {
    expect(submissionRequest({ sessionId: 'task', prompt: 'Next', requestId: 'same', queue: true })).toEqual({
      path: 'tasks/task/prompt',
      body: { prompt: 'Next', requestId: 'same', queue: true },
    })
  })
  it('says what waiting items wait for: the next turn, or the end of a goal', () => {
    const state = (items: PromptQueueItem[], options: Partial<ComponentProps<typeof QueueDrawer>>) =>
      new DOMParser().parseFromString(tray(items, true, options), 'text/html').querySelector('.prompt-queue-state')?.textContent
    expect(state([item], { running: false })).toBe('下一轮完成后自动发送')
    expect(state([item], { running: true })).toBeUndefined()
    expect(state([item], { running: true, goalActive: true })).toBe('目标结束后发送')
    expect(state([{ ...item, state: 'parked', reason: '请确认' }], { running: true, goalActive: true })).toBe('已暂停 · 请确认队列')
  })
  it('keeps the time of a message for later in an exact retry body, also after a reload', () => {
    const at = '2027-01-01T06:31:00.000Z'
    const later = { sessionId: 'task', prompt: 'Go on', requestId: 'same', queue: true as const, sendAt: at }
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    })
    try {
      writePending('pending', later)
      expect(submissionRequest(readPending('pending')!)).toEqual({
        path: 'tasks/task/prompt',
        body: { prompt: 'Go on', requestId: 'same', queue: true, sendAt: at },
      })
      for (const broken of [{ sendAt: 'soon' }, { sendAt: 5 }, { queue: undefined }]) {
        store.set('pending', JSON.stringify({ ...later, ...broken }))
        expect(readPending('pending')).toBeNull()
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('lets a remote full-access viewer with run remove items while hiding edit and confirm', () => {
    const html = tray([{ ...item, state: 'parked', reason: 'Host 已重启' }], false)
    expect(html).toContain('已暂停')
    expect(html).toContain('移除')
    expect(html).not.toContain('aria-label="编辑"')
    expect(html).not.toContain('确认恢复')
    expect(html).not.toContain('确认全部恢复')
  })
  it('interrupts the run for the first waiting item the run cannot take, and says in its row why it was not sent', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const calls: Array<[string, unknown]> = []
    let answer!: (error: Error) => void
    const api = vi.fn((path: string, options?: { body?: unknown }) => {
      calls.push([path, options?.body])
      return new Promise((_, reject) => (answer = reject))
    }) as unknown as ComponentProps<typeof HostScope>['api']
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const first: PromptQueueItem = { ...item, id: 'w1', contentRevision: 3 }
    const queue: PromptQueueItem[] = [
      { ...item, id: 'p0', state: 'parked', reason: '请确认' },
      first,
      { ...item, id: 'w2', contentRevision: 1 },
    ]
    const mount = (items: PromptQueueItem[], options: Partial<ComponentProps<typeof QueueDrawer>> = {}) =>
      act(() =>
        root.render(
          createElement(HostScope, {
            api,
            children: drawer(items, true, { running: true, runId: 'run-1', interruptRunId: 'run-1', ...options }),
          }),
        ),
      )
    const buttons = (name: string) => [...host.querySelectorAll('button')].filter(button => button.textContent?.trim() === name)
    const rowsWith = (name: string) => buttons(name).map(button => button.closest('.prompt-queue-row')!)
    try {
      mount(queue)
      act(() => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!.click())
      const rows = [...host.querySelectorAll('.prompt-queue-row')]
      expect(rowsWith('打断并发送')).toEqual([rows[1]])
      // A Host without it, a run that already stops, and one that takes the item.
      mount(queue, { interruptRunId: undefined })
      expect(buttons('打断并发送')).toEqual([])
      expect(host.querySelector('.prompt-queue-steer-hint')).not.toBeNull()
      mount(queue, { stopping: true })
      expect(buttons('打断并发送')).toEqual([])
      expect(host.querySelector('.prompt-queue-steer-hint')).toBeNull()
      mount([{ ...first, canSteer: true }], { steerRunId: 'run-1' })
      expect(buttons('打断并发送')).toEqual([])
      expect(buttons('引导')).toHaveLength(1)
      mount(queue)
      act(() => buttons('打断并发送')[0]!.click())
      expect(calls).toEqual([['tasks/task/queue/w1/interrupt', { runId: 'run-1', contentRevision: 3 }]])
      // Its own request stops the run: the button keeps its place meanwhile, and nothing is asked twice.
      mount(queue, { stopping: true })
      expect(buttons('打断并发送')).toHaveLength(1)
      act(() => buttons('打断并发送')[0]!.click())
      expect(calls).toHaveLength(1)
      await act(async () => answer(new ApiError(409, 'queue-run-unsettled', describeFailure(409, 'queue-run-unsettled'))))
      const held = [...host.querySelectorAll('.prompt-queue-row')].filter(row => row.textContent?.includes('没有正常结束'))
      expect(held.map(row => row.textContent)).toEqual([expect.stringContaining('这条消息没有发出')])
      expect(host.querySelector('.ui-notice')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
  it('sets the item that waits for its time apart from the order: its time in the row, sendable by hand at any place', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 1, 12, 0) })
    const calls: Array<[string, unknown]> = []
    const api = vi.fn(async (path: string, options?: { body?: unknown }) => {
      calls.push([path, options?.body])
      return {}
    }) as unknown as ComponentProps<typeof HostScope>['api']
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    // happy-dom has no popovers, which the tooltip of a focused button asks for.
    const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
    layer.showPopover ??= noop
    layer.hidePopover ??= noop
    const timed: PromptQueueItem = { ...item, id: 't', text: 'Go on', sendAt: new Date(2027, 0, 1, 14, 31).toISOString() }
    const one: PromptQueueItem = { ...item, id: 'w1', text: 'One' }
    const two: PromptQueueItem = { ...item, id: 'w2', text: 'Two' }
    const mount = (items: PromptQueueItem[], options: Partial<ComponentProps<typeof QueueDrawer>> = {}) =>
      act(() => root.render(createElement(HostScope, { api, children: drawer(items, true, options) })))
    const row = (text: string) =>
      [...host.querySelectorAll('.prompt-queue-row')].find(
        element => element.querySelector('.prompt-queue-text')?.textContent?.trim() === text,
      )!
    const button = (text: string, label: string) =>
      [...row(text).querySelectorAll('button')].find(entry => entry.textContent?.trim() === label)
    const state = () => host.querySelector('.prompt-queue-state')?.textContent
    try {
      mount([timed])
      expect(state()).toBe('14:31 发送')
      act(() => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!.click())
      expect(row('Go on').querySelector('.prompt-queue-reason')?.textContent).toBe('14:31 发送')
      await act(async () => button('Go on', '发送')!.click())
      expect(calls).toEqual([['tasks/task/queue/t/send', { contentRevision: 0 }]])

      // A turn nobody here began runs meanwhile: it is not for that one either, so nothing says why it cannot be.
      mount([timed], { running: true, runId: 'run-1', steerRunId: 'run-1' })
      expect(row('Go on').textContent).not.toContain('本轮')
      expect(button('Go on', '发送')).toBeUndefined()

      // The others keep their order among themselves.
      mount([one, two, timed])
      expect(host.querySelectorAll('.prompt-queue-grip')).toHaveLength(2)
      expect(row('Go on').querySelector('.prompt-queue-grip')).toBeNull()
      expect(row('Two').innerHTML).not.toContain('下移')
      calls.length = 0
      await act(async () => row('One').querySelector<HTMLButtonElement>('[data-label="下移"]')!.click())
      expect(calls).toEqual([['tasks/task/queue', expect.objectContaining({ baseOrder: ['w1', 'w2'], order: ['w2', 'w1'] })]])

      // What needs the person comes first. It can go on its own all the same.
      mount([{ ...one, state: 'parked', reason: '请确认' }, timed])
      expect(state()).toBe('已暂停 · 请确认队列')
      expect(button('Go on', '发送')).toBeDefined()
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
  it('restores a paused queue to normal without sending (both running and idle), cleans dropped items first, and confirms clearing all', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const calls: Array<{ path: string; options: unknown }> = []
    const api = vi.fn(async (path: string, options?: unknown) => {
      calls.push({ path, options })
      return { resumed: true, removed: true, count: 2 }
    }) as unknown as ComponentProps<typeof HostScope>['api']
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const mount = (items: PromptQueueItem[], options: Partial<ComponentProps<typeof QueueDrawer>> = {}) =>
      act(() =>
        root.render(
          createElement(HostScope, {
            api,
            children: drawer(items, true, { queueResume: true, ...options }),
          }),
        ),
      )
    try {
      const parked: PromptQueueItem[] = [
        { ...item, id: 'p1', text: 'First review', state: 'parked', reason: '上一轮没有完成，请确认队列', canSteer: true },
        { ...item, id: 'p2', text: 'Second verify', state: 'parked', reason: '上一轮没有完成，请确认队列', contentRevision: 2 },
      ]
      // Running + paused: one-click confirm arms the whole queue for the active run without steering.
      mount(parked, { running: true, runId: 'run-7', steerRunId: 'run-7' })
      expect(host.querySelector('.prompt-queue-state')?.textContent).toBe('已暂停 · 请确认队列')
      act(() => host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!.click())
      const armBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '确认全部恢复 (2)')
      expect(armBtn).toBeDefined()
      expect(host.querySelector('.prompt-queue-bar-copy')?.textContent).toContain('上一轮没有完成 · 确认后恢复排队，本轮完成将依次自动发送')
      // Shared pause reason is consolidated into the action bar instead of repeated under each row.
      expect(host.querySelectorAll('.prompt-queue-row .prompt-queue-reason')).toHaveLength(0)
      await act(async () => {
        armBtn!.click()
      })
      expect(calls.at(-1)).toEqual({
        path: 'tasks/task/queue/resume',
        options: {
          method: 'POST',
          body: {
            orderRevision: 0,
            items: [
              { id: 'p1', contentRevision: 0 },
              { id: 'p2', contentRevision: 2 },
            ],
            mode: 'arm',
            runId: 'run-7',
          },
        },
      })
      // While waiting on an approval card, the confirm button yields primary accent to the approval card.
      mount(parked, { running: true, runId: 'run-7', hasApprovals: true })
      const outlineBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '确认全部恢复 (2)')
      expect(outlineBtn?.getAttribute('data-variant')).toBe('outline')
      // Idle + paused: confirming restores the list to normal (`mode: 'arm'`, no `runId`) instead of sending immediately!
      mount(parked, { running: false })
      const armIdleBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '确认全部恢复 (2)')
      expect(armIdleBtn).toBeDefined()
      expect(host.querySelector('.prompt-queue-bar-copy')?.textContent).toContain(
        '上一轮没有完成 · 确认后恢复排队，下一轮完成将依次自动发送',
      )
      // Unconfirmed paused rows never show a row-level 发送 button that would bypass list confirmation.
      expect([...host.querySelectorAll('.prompt-queue-row button')].map(b => b.textContent)).not.toContain('发送')
      await act(async () => {
        armIdleBtn!.click()
      })
      expect(calls.at(-1)).toEqual({
        path: 'tasks/task/queue/resume',
        options: {
          method: 'POST',
          body: {
            orderRevision: 0,
            items: [
              { id: 'p1', contentRevision: 0 },
              { id: 'p2', contentRevision: 2 },
            ],
            mode: 'arm',
          },
        },
      })
      // Once confirmed normal while idle (`state: 'waiting'`), warning tone disappears, calm subtitle explains next-turn wait,
      // and row 0 offers an optional ghost 发送 button for explicit manual start.
      mount(
        [
          { ...item, id: 'p1', text: 'First review', state: 'waiting' },
          { ...item, id: 'p2', text: 'Second verify', state: 'waiting', contentRevision: 2 },
        ],
        { running: false },
      )
      expect(host.querySelector('.prompt-queue')?.getAttribute('data-tone')).toBeNull()
      expect(host.querySelector('.prompt-queue-state')?.textContent).toBe('下一轮完成后自动发送')
      expect(host.querySelector('.prompt-queue-bar')).toBeNull()
      const manualSendBtns = [...host.querySelectorAll<HTMLButtonElement>('.prompt-queue-row button')].filter(b => b.textContent === '发送')
      expect(manualSendBtns).toHaveLength(1)
      await act(async () => {
        manualSendBtns[0]!.click()
      })
      expect(calls.at(-1)).toEqual({
        path: 'tasks/task/queue/p1/send',
        options: { method: 'POST', body: { contentRevision: 0 } },
      })
      // Re-mount paused items to test inline clear confirmation.
      mount(parked, { running: false })
      const clearBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '清空')
      expect(clearBtn).toBeDefined()
      act(() => clearBtn!.click())
      const confirmClearBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '确认清空')
      expect(confirmClearBtn).toBeDefined()
      await act(async () => {
        confirmClearBtn!.click()
      })
      expect(calls.at(-1)).toEqual({
        path: 'tasks/task/queue/clear',
        options: { method: 'POST', body: { scope: 'all', orderRevision: 0, ids: ['p1', 'p2'] } },
      })
      // Any dropped item in the list (at head or in middle) prioritizes cleaning invalid items first so the whole list becomes valid.
      mount([parked[0]!, { ...item, id: 'd2', state: 'dropped', reason: '已撤销' }, parked[1]!], { running: false })
      expect(
        [...host.querySelectorAll('button')].some(b => b.textContent?.includes('确认恢复') || b.textContent?.includes('确认全部恢复')),
      ).toBe(false)
      expect(host.querySelector('.prompt-queue-bar-copy')?.textContent).toContain('有 1 条失效消息阻塞队列，移除后可确认恢复。')
      const dropBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '移除失效项')
      expect(dropBtn).toBeDefined()
      await act(async () => {
        dropBtn!.click()
      })
      expect(calls.at(-1)).toEqual({
        path: 'tasks/task/queue/clear',
        options: { method: 'POST', body: { scope: 'dropped', orderRevision: 0, ids: ['d2'] } },
      })
      // Escape cancels inline clear confirmation.
      const clearMixed = [...host.querySelectorAll('button')].find(b => b.textContent === '清空')!
      act(() => clearMixed.click())
      expect([...host.querySelectorAll('button')].some(b => b.textContent === '确认清空')).toBe(true)
      act(() => {
        host.querySelector('.prompt-queue-bar')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect([...host.querySelectorAll('button')].some(b => b.textContent === '确认清空')).toBe(false)
      // Uncertain head offers row-level 重试 (never bulk confirm).
      mount([{ ...item, id: 'u1', state: 'parked', delivery: 'uncertain', reason: '发送结果未确认' }, parked[1]!], { running: false })
      expect(
        [...host.querySelectorAll('button')].some(b => b.textContent?.includes('确认恢复') || b.textContent?.includes('确认全部恢复')),
      ).toBe(false)
      expect([...host.querySelectorAll('.prompt-queue-row button')].some(b => b.textContent === '重试')).toBe(true)
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
  it('restores keyboard focus to the drawer toggle when confirmation unmounts the bar, gates unhealthy queues, and batches 200 items smoothly', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const api = vi.fn(async () => ({ resumed: true, removed: true, count: 1 })) as unknown as ComponentProps<typeof HostScope>['api']
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    let currentItems: PromptQueueItem[] = [
      { ...item, id: 'p1', text: 'Paused head', state: 'parked', reason: '上一轮没有完成，请确认队列' },
    ]
    const mount = (items: PromptQueueItem[], running = false) => {
      currentItems = items
      act(() =>
        root.render(
          createElement(HostScope, {
            api,
            children: drawer(items, true, {
              queueResume: true,
              running,
              onChanged: async () => {
                if (currentItems.length === 1 && currentItems[0]?.state === 'parked') {
                  mount([{ ...item, id: 'p1', text: 'Paused head', state: 'waiting' }], false)
                }
              },
            }),
          }),
        ),
      )
    }
    try {
      mount(currentItems)
      const toggle = host.querySelector<HTMLButtonElement>('.prompt-queue-toggle')!
      act(() => toggle.click())
      const confirmBtn = [...host.querySelectorAll<HTMLButtonElement>('.prompt-queue-bar button')].find(b => b.textContent === '确认恢复')!
      confirmBtn.focus()
      expect(document.activeElement).toBe(confirmBtn)
      await act(async () => {
        confirmBtn.click()
      })
      expect(host.querySelector('.prompt-queue-bar')).toBeNull()
      // Keyboard focus returns to `.prompt-queue-toggle` instead of falling back to `document.body`.
      expect(document.activeElement).toBe(host.querySelector('.prompt-queue-toggle'))

      // Mixed `[waiting, parked]` queue is unhealthy: row 0 does NOT offer immediate `发送` until the paused tail is confirmed.
      mount([
        { ...item, id: 'w1', text: 'Waiting head', state: 'waiting' },
        { ...item, id: 'p2', text: 'Paused follower', state: 'parked', reason: '发送第一条后，后续消息将依次发送' },
      ])
      expect([...host.querySelectorAll('.prompt-queue-row button')].map(b => b.textContent)).not.toContain('发送')
      expect([...host.querySelectorAll('.prompt-queue-bar button')].some(b => b.textContent === '确认恢复')).toBe(true)

      // In-flight `delivery: 'sending'` suppresses `确认恢复` so users never collide with an in-flight steer/send.
      mount(
        [
          { ...item, id: 's1', text: 'In flight', state: 'waiting', delivery: 'sending', reason: '正在发送' },
          { ...item, id: 'p2', text: 'Paused follower', state: 'parked', reason: '上一轮没有完成，请确认队列' },
        ],
        true,
      )
      expect(
        [...host.querySelectorAll('button')].some(b => b.textContent?.includes('确认恢复') || b.textContent?.includes('确认全部恢复')),
      ).toBe(false)

      // Max-capacity 1,000-item queue mounts strictly the 24-row live batch across rapid updates and head removals.
      const large: PromptQueueItem[] = Array.from({ length: 1_000 }, (_, i) => ({
        ...item,
        id: `q-${i}`,
        text: `Batch item ${i}`,
        state: 'parked',
        reason: '上一轮没有完成，请确认队列',
      }))
      mount(large, false)
      expect(host.querySelectorAll('li:not([aria-hidden]) .prompt-queue-row')).toHaveLength(24)
      expect(host.querySelectorAll('.prompt-queue-row').length).toBeLessThanOrEqual(48)
      // Removing the first 10 rows keeps 24 live rows mounted immediately during the 140ms exit window.
      const trimmed = large.slice(10).map((entry, idx) => (idx === 0 ? { ...entry, orderRevision: 1 } : entry))
      mount(trimmed, true)
      expect(host.querySelectorAll('li:not([aria-hidden]) .prompt-queue-row')).toHaveLength(24)
      expect(host.querySelector('li:not([aria-hidden]) .prompt-queue-text')?.textContent).toBe('Batch item 10')
      expect(host.querySelectorAll('.prompt-queue-row').length).toBeLessThanOrEqual(48)
      mount(
        trimmed.map(entry => ({ ...entry, state: 'waiting', reason: undefined })),
        false,
      )
      expect(host.querySelectorAll('li:not([aria-hidden]) .prompt-queue-row')).toHaveLength(24)
      expect(host.querySelector('.prompt-queue-bar')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
  it('only offers per-item steering for the current run and eligible queue items', () => {
    const items = [
      item,
      { ...item, id: 'other', canSteer: true as const },
      { ...item, id: 'with-image', canSteer: true as const, attachmentCount: 1 },
    ]
    const live = { running: true, steerRunId: 'run' }
    const active = tray(items, true, live)
    expect(active.match(/>引导</g)).toHaveLength(1)
    const blocked = new DOMParser().parseFromString(tray(items, true, { ...live, deliveryBlocked: '正在切换权限' }), 'text/html')
    expect([...blocked.querySelectorAll('button[aria-disabled="true"]')].map(button => button.textContent)).toEqual(['引导'])
    expect(active).toContain('本轮不能接收附件')
    expect(active).toContain('本轮不能接收这条消息')
    expect(active).toContain('aria-label="调整顺序"')
    expect(tray(items, true, { ...live, steerAttachments: true }).match(/>引导</g)).toHaveLength(2)
    expect(tray(items, true, { ...live, queueControl: false })).not.toMatch(/>引导<|调整顺序/)
    const unsupported = tray(items, true, { running: true })
    expect(unsupported).not.toContain('>引导<')
    expect(unsupported.match(/本轮暂不能从队列引导/g)).toHaveLength(1)
    expect(tray(items, true, { ...live, running: false })).not.toMatch(/引导/)
    expect(tray(items, false, live)).not.toMatch(/引导|调整顺序/)
    const unknown = tray([{ ...item, state: 'parked', delivery: 'steer-unknown' }, items[1]!], true)
    expect(unknown).not.toMatch(/>发送<|>引导<|调整顺序/)
    expect(unknown.match(/aria-label="编辑"/g)).toHaveLength(1)
  })
  it('renders a dropped intent honestly and escapes queued text', () => {
    const html = tray([{ ...item, state: 'dropped', reason: '设备权限已变化' }], true)
    expect(html).toContain('未发送 · 请检查排队内容')
    expect(html).not.toContain('本轮完成后依次发送')
    expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;')
    expect(html).not.toContain('<script>')
  })
  it('keeps the alternate follow-up face paired with a sizer, clears stale held modifiers, ignores bare Shift, and honors Mod+click', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const outside = document.createElement('button')
    document.body.append(host, outside)
    const root = createRoot(host)
    const onSubmit = vi.fn()
    const onQueue = vi.fn()
    const shownLabel = () => host.querySelector('.queue-button-face:not([aria-hidden]) .queue-button-label')?.textContent
    const sizerLabel = () => host.querySelector('.queue-button-face[aria-hidden="true"] .queue-button-label')?.textContent
    const hold = () =>
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true, bubbles: true }))
      })
    try {
      act(() => root.render(composer({ queueable: true, steerable: true, onSubmit, onQueue })))
      const editor = host.querySelector<HTMLElement>('.cm-content')!
      editor.focus()
      expect(shownLabel()).toBe('立即发送')
      expect(sizerLabel()).toBe('排队')

      // Bare Shift never flips the follow-up button.
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true }))
      })
      expect(shownLabel()).toBe('立即发送')
      expect(sizerLabel()).toBe('排队')

      // Holding Mod previews 排队 while keeping 立即发送 as a hidden sizer.
      hold()
      expect(shownLabel()).toBe('排队')
      expect(sizerLabel()).toBe('立即发送')

      // Clicking the button while holding Mod executes the previewed alternate action (排队).
      const sendButton = host.querySelector<HTMLButtonElement>('button.queue-button')!
      act(() => {
        sendButton.dispatchEvent(new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true }))
      })
      expect(onQueue).toHaveBeenCalledTimes(1)
      expect(onSubmit).not.toHaveBeenCalled()

      // Moving the pointer while Mod is still held keeps the preview; without Mod it reconciles a missed keyup.
      act(() => window.dispatchEvent(new MouseEvent('pointermove', { ctrlKey: true, bubbles: true })))
      expect(shownLabel()).toBe('排队')
      act(() => window.dispatchEvent(new MouseEvent('pointermove', { ctrlKey: false, bubbles: true })))
      expect(shownLabel()).toBe('立即发送')
      expect(sizerLabel()).toBe('排队')

      // When followUpDefault is 'queue', the hidden sizer reserves 立即发送 at rest so holding Mod causes zero width shift.
      act(() => root.render(composer({ queueable: true, steerable: true, followUpDefault: 'queue', onSubmit, onQueue })))
      editor.focus()
      expect(shownLabel()).toBe('排队')
      expect(sizerLabel()).toBe('立即发送')
      hold()
      expect(shownLabel()).toBe('立即发送')
      expect(sizerLabel()).toBe('排队')
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', code: 'ControlLeft', ctrlKey: false, bubbles: true }))
      })
      act(() => root.render(composer({ queueable: true, steerable: true, onSubmit, onQueue })))
      editor.focus()

      // Leaving the composer clears the preview.
      hold()
      expect(shownLabel()).toBe('排队')
      act(() => {
        editor.dispatchEvent(new FocusEvent('focusout', { relatedTarget: outside, bubbles: true }))
      })
      expect(shownLabel()).toBe('立即发送')

      // Starting IME composition clears the preview.
      editor.focus()
      hold()
      expect(shownLabel()).toBe('排队')
      act(() => window.dispatchEvent(new Event('compositionstart', { bubbles: true })))
      expect(shownLabel()).toBe('立即发送')

      // Releasing the modifier key clears even if a platform still reports the modifier flag on keyup.
      hold()
      expect(shownLabel()).toBe('排队')
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', code: 'ControlLeft', ctrlKey: true, bubbles: true }))
      })
      expect(shownLabel()).toBe('立即发送')
    } finally {
      act(() => root.unmount())
      host.remove()
      outside.remove()
      vi.unstubAllGlobals()
    }
  })
  it('does not crash a historical message with an invalid optional queue timestamp', () => {
    expect(() =>
      renderToStaticMarkup(
        createElement(MessageRow, { message: { id: 'u', role: 'user', text: 'Old', createdAt: item.queuedAt, queuedAt: 'invalid' } }),
      ),
    ).not.toThrow()
  })
})
