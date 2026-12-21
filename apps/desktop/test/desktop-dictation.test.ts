import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { CHANNELS, createDictationGesture, handleDictationRequests } = require('../src/dictation.cjs')

class DictationProcess extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  commands: string[] = []
  kill = vi.fn()

  constructor() {
    super()
    this.stdin.setEncoding('utf8').on('data', chunk => this.commands.push(chunk))
  }

  send(message: object) {
    this.stdout.write(`${JSON.stringify(message)}\n`)
  }
}

function fixture(extra: { pressed?: () => boolean; openSettings?: (permission: string) => Promise<boolean> } = {}) {
  let foreground = true
  let installed = true
  const send = vi.fn()
  const frame = { send }
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => foreground })
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => true, isFocused: () => foreground })
  const event = { sender, senderFrame: frame }
  const channels = new Map<string, (...args: unknown[]) => unknown>()
  const ipcMain = { handle: (key: string, handler: (...args: unknown[]) => unknown) => channels.set(key, handler) }
  const processes: DictationProcess[] = []
  const launch = vi.fn(() => {
    const process = new DictationProcess()
    processes.push(process)
    return process
  })
  const gesture = vi.fn(() => true)
  const shell = handleDictationRequests({
    ipcMain,
    path: '/latch/native/latch-dictation',
    windowFor: ({ sender: from, senderFrame }: typeof event) => (from === sender && senderFrame === frame ? window : undefined),
    launch,
    installed: () => installed,
    takeGesture: gesture,
    ...extra,
  })
  const invoke = (channel: string, ...args: unknown[]) => channels.get(channel)!(event, ...args)
  return {
    processes,
    launch,
    gesture,
    sender,
    window,
    send,
    shell,
    channels,
    setForeground: (value: boolean) => (foreground = value),
    setInstalled: (value: boolean) => (installed = value),
    available: () => invoke(CHANNELS.available),
    start: (id = 'draft-a', locale = 'zh-CN') => invoke(CHANNELS.start, id, locale),
    stop: (id = 'draft-a') => invoke(CHANNELS.stop, id),
    cancel: (id = 'draft-a') => invoke(CHANNELS.cancel, id),
    settings: () => invoke(CHANNELS.settings),
  }
}

afterEach(() => vi.useRealTimers())

describe('desktop dictation IPC', () => {
  it('requires the exact foreground frame and a native gesture to start', () => {
    const app = fixture()
    expect(app.available()).toBe(true)
    expect(app.channels.get(CHANNELS.available)!({ sender: app.sender, senderFrame: {} })).toBe(false)
    expect(app.channels.get(CHANNELS.start)!({ sender: app.sender, senderFrame: {} }, 'draft-a', 'zh-CN')).toBe(false)
    app.setForeground(false)
    expect(app.start()).toBe(false)
    app.setForeground(true)
    app.gesture.mockReturnValueOnce(false)
    expect(app.start()).toBe(false)
    expect(app.start('draft-a', '--bad-command')).toBe(false)
    app.setInstalled(false)
    expect(app.available()).toBe(false)
    expect(app.start()).toBe(false)
    expect(app.launch).not.toHaveBeenCalled()
  })

  it('waits for focus after authorization and routes partial and final text only to its originating frame', () => {
    const app = fixture()
    expect(app.start('draft-a', 'zh-Hans-CN')).toBe(true)
    const child = app.processes[0]
    expect(app.launch).toHaveBeenCalledWith('/latch/native/latch-dictation', 'zh-Hans-CN')
    expect(app.start('draft-b')).toBe(false)
    app.setForeground(false)
    app.window.emit('blur')
    child.send({ type: 'authorized' })
    expect(child.commands).toEqual([])
    expect(app.send).not.toHaveBeenCalled()
    app.setForeground(true)
    app.sender.emit('focus')
    child.send({ type: 'ready' })
    child.stdout.write('{"type":"partial","text":"识')
    child.stdout.write('别中"}\n')
    app.stop('draft-b')
    app.stop()
    child.send({ type: 'final', text: '最后结果' })
    child.send({ type: 'final', text: '迟到结果' })
    expect(child.commands).toEqual(['begin\n', 'stop\n'])
    expect(app.send.mock.calls).toEqual([
      [CHANNELS.event, { id: 'draft-a', type: 'ready' }],
      [CHANNELS.event, { id: 'draft-a', type: 'partial', text: '识别中' }],
      [CHANNELS.event, { id: 'draft-a', type: 'final', text: '最后结果' }],
    ])
    expect(child.kill).toHaveBeenCalledOnce()
  })

  it('ends a hold released while permissions are pending without turning on the microphone', () => {
    const app = fixture()
    app.start()
    const [child] = app.processes
    app.stop()
    child.send({ type: 'authorized' })
    expect(child.kill).toHaveBeenCalledOnce()
    expect(child.commands).toEqual([])
    expect(app.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.event, { id: 'draft-a', type: 'final', text: '' })
  })

  it('opens the pane of the permission macOS refused, after a real press on this Mac’s page and with no input', async () => {
    let press = true
    const openSettings = vi.fn(async () => true)
    const app = fixture({ pressed: () => press, openSettings })
    // Nothing refused yet: the microphone is what dictation asks for first.
    expect(await app.settings()).toBe(true)
    expect(openSettings).toHaveBeenLastCalledWith('microphone')
    app.start()
    app.processes[0].send({ type: 'error', reason: 'denied', permission: 'speech' })
    // The page hears only that it was refused; which permission stays with main.
    expect(app.send).toHaveBeenLastCalledWith(CHANNELS.event, { id: 'draft-a', type: 'error', reason: 'denied' })
    expect(await app.settings()).toBe(true)
    expect(openSettings).toHaveBeenLastCalledWith('speech')
    app.start('draft-b')
    app.processes[1].send({ type: 'error', reason: 'denied', permission: 'x-apple.systempreferences:anything' })
    expect(await app.settings()).toBe(true)
    expect(openSettings).toHaveBeenLastCalledWith('speech')
    openSettings.mockClear()
    press = false
    expect(await app.settings()).toBe(false)
    expect(await app.channels.get(CHANNELS.settings)!({ sender: app.sender, senderFrame: {} })).toBe(false)
    expect(openSettings).not.toHaveBeenCalled()
    // A shell that opens nothing (an older main, another system) says so.
    expect(await fixture().settings()).toBe(false)
  })

  it('returns permission denial and tears down on blur, navigation or explicit cancellation', () => {
    const app = fixture()
    app.start()
    app.processes[0].send({ type: 'error', reason: 'denied', detail: 'private framework detail' })
    expect(app.send).toHaveBeenLastCalledWith(CHANNELS.event, { id: 'draft-a', type: 'error', reason: 'denied' })
    app.start('draft-b')
    const child = app.processes[1]
    child.send({ type: 'authorized' })
    child.send({ type: 'ready' })
    app.window.emit('blur')
    child.send({ type: 'final', text: 'private late text' })
    expect(child.kill).toHaveBeenCalledOnce()
    expect(app.send).toHaveBeenLastCalledWith(CHANNELS.event, { id: 'draft-b', type: 'canceled' })
    app.start('draft-c')
    app.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(app.processes[2].kill).toHaveBeenCalledOnce()
    app.start('draft-d')
    app.cancel('draft-d')
    expect(app.processes[3].kill).toHaveBeenCalledOnce()
    expect(app.send).toHaveBeenCalledTimes(3)
  })

  it('bounds recording and stops a helper that fails to return a final result', () => {
    vi.useFakeTimers()
    const app = fixture()
    app.start()
    const [child] = app.processes
    child.send({ type: 'authorized' })
    child.send({ type: 'ready' })
    vi.advanceTimersByTime(55_000)
    expect(child.commands).toEqual(['begin\n', 'stop\n'])
    vi.advanceTimersByTime(5000)
    expect(child.kill).toHaveBeenCalledOnce()
    expect(app.send).toHaveBeenLastCalledWith(CHANNELS.event, { id: 'draft-a', type: 'error', reason: 'failed' })
  })
})

it('accepts click, hold and keyboard activation once per press', () => {
  let now = 0
  const gesture = createDictationGesture(() => now)
  gesture.mouse({ type: 'mouseDown', button: 'left' })
  now = 250
  expect(gesture.take()).toBe(true)
  gesture.mouse({ type: 'mouseUp', button: 'left' })
  expect(gesture.take()).toBe(false)
  gesture.mouse({ type: 'mouseDown', button: 'left' })
  gesture.mouse({ type: 'mouseUp', button: 'left' })
  expect(gesture.take()).toBe(true)
  expect(gesture.take()).toBe(false)
  gesture.key({ type: 'keyDown', key: 'Enter' })
  expect(gesture.take()).toBe(true)
  gesture.key({ type: 'keyDown', key: ' ', isAutoRepeat: true })
  expect(gesture.take()).toBe(false)
  gesture.mouse({ type: 'mouseDown', button: 'left' })
  now = 1500
  expect(gesture.take()).toBe(false)
})
