// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { SshToolsDialog } from '../src/panel/terminal/SshToolsDialog.tsx'
import { findTerminalLine } from '../src/panel/terminal/find.ts'
import { createLoopbackPortSniffer, createSshIoController, extractScreenText } from '../src/panel/terminal/runtime.ts'
import { terminalTheme } from '../src/panel/terminal/theme.ts'
import type { ComputerView, SshTools } from '../src/core/shell.ts'

describe('unified terminal theme, SSH runtime governance, and single-strip UI', () => {
  it('resolves light-dark() palette tokens and ANSI slots to deterministic hex/rgba values without DOM mutation', () => {
    const host = document.createElement('div')
    host.style.setProperty('--mono', 'ui-monospace, monospace')
    host.style.setProperty('--fs-term', '13px')
    host.style.setProperty('--canvas', 'light-dark(#fcfcfc, #161616)')
    host.style.setProperty('--ink', 'light-dark(#141414, #f2f2f2)')
    host.style.setProperty('--ink-2', 'light-dark(#3d3d3d, #c7c7c7)')
    host.style.setProperty('--muted', 'light-dark(#5c5c5c, #949494)')
    host.style.setProperty('--faint', '#6e6e78')
    host.style.setProperty('--ansi-red', '#f47c75')
    host.style.setProperty('--ansi-green', '#5ccc8e')
    host.style.setProperty('--ansi-yellow', '#e6c45c')
    host.style.setProperty('--ansi-blue', '#7fa6f5')
    host.style.setProperty('--ansi-magenta', '#e09ade')
    host.style.setProperty('--ansi-cyan', '#79d0d6')
    host.style.setProperty('--syn-string', '#e6b47c')
    document.body.appendChild(host)
    const prevTheme = document.documentElement.dataset.theme
    try {
      document.documentElement.dataset.theme = 'dark'
      const darkTheme = terminalTheme(host)
      expect(darkTheme.background).toBe('#161616')
      expect(darkTheme.foreground).toBe('#f2f2f2')
      expect(darkTheme.blue).toBe('#7fa6f5')
      expect(darkTheme.brightBlue).toBe('#7fa6f5')
      expect(darkTheme.green).toBe('#5ccc8e')
      expect(darkTheme.yellow).toBe('#e6c45c')
      expect(darkTheme.brightYellow).toBe('#e6b47c')
      expect(host.childElementCount).toBe(0)

      document.documentElement.dataset.theme = 'light'
      const lightTheme = terminalTheme(host)
      expect(lightTheme.background).toBe('#fcfcfc')
      expect(lightTheme.foreground).toBe('#141414')
    } finally {
      host.remove()
      if (prevTheme === undefined) delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = prevTheme
    }
  })

  it('buffers pre-mount SSH output in sequence and flushes background acks via timer without requestAnimationFrame', async () => {
    vi.useFakeTimers()
    try {
      const ack = vi.fn(async () => ({ ok: true }))
      const input = vi.fn(async () => ({ ok: true }))
      const detected: number[] = []
      const io = createSshIoController({
        transport: { ack, input },
        onInputFailed: () => {},
        onDetectedPort: port => detected.push(port),
        ackFlushMs: 16,
      })

      io.setSession('sess-1')
      const chunk1 = new TextEncoder().encode('\u001b[32mVITE\u001b[0m ready at http://localhost:517')
      const chunk2 = new TextEncoder().encode('3/ and http://127.0.0.1:8080\r\n$ ')
      // Arrive BEFORE xterm finishes mounting: must not be dropped!
      io.handleOutput('sess-1', chunk1, chunk1.byteLength)
      io.handleOutput('sess-1', chunk2, chunk1.byteLength + chunk2.byteLength)
      expect(detected).toEqual([5173, 8080])

      const written: Uint8Array[] = []
      io.attachScreen({
        write(bytes, cb) {
          written.push(bytes)
          cb?.()
        },
      })
      expect(written).toHaveLength(2)
      expect(ack).not.toHaveBeenCalled()

      // Even if window is minimized (no requestAnimationFrame), setTimeout flushes pending ack cleanly.
      await vi.advanceTimersByTimeAsync(20)
      expect(ack).toHaveBeenCalledWith('sess-1', chunk1.byteLength + chunk2.byteLength)

      // >= 32 KiB burst flushes ack immediately without waiting for timer.
      const large = new Uint8Array(32 * 1024)
      const nextSeq = chunk1.byteLength + chunk2.byteLength + large.byteLength
      io.handleOutput('sess-1', large, nextSeq)
      expect(ack).toHaveBeenLastCalledWith('sess-1', nextSeq)
      io.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('chunks >64 KiB pastes in FIFO order, recovers from transient backpressure, and halts on permanent write failure', async () => {
    const sent: Uint8Array[] = []
    let failCount = 2
    const input = vi.fn(async (_id: string, bytes: Uint8Array) => {
      if (failCount > 0) {
        failCount--
        return { ok: false }
      }
      sent.push(bytes)
      return { ok: true }
    })
    const onInputFailed = vi.fn()
    const io = createSshIoController({
      transport: { input, ack: async () => ({ ok: true }) },
      onInputFailed,
      retryDelayMs: 1,
    })

    io.setSession('sess-paste')
    const hugePaste = 'A'.repeat(70_000) + 'B'.repeat(70_000)
    io.sendText(hugePaste)

    await vi.waitFor(() => {
      const combined = new TextDecoder().decode(
        sent.reduce((acc, part) => {
          const merged = new Uint8Array(acc.length + part.length)
          merged.set(acc, 0)
          merged.set(part, acc.length)
          return merged
        }, new Uint8Array(0)),
      )
      expect(combined).toBe(hugePaste)
    })
    expect(sent.every(chunk => chunk.byteLength <= 65_536)).toBe(true)
    expect(onInputFailed).not.toHaveBeenCalled()

    // Permanent failure drops subsequent queued chunks so out-of-order writes never happen.
    failCount = 100
    const countBefore = sent.length
    io.sendText('first-chunk')
    io.sendText('second-chunk')
    await vi.waitFor(() => expect(onInputFailed).toHaveBeenCalledTimes(1))
    expect(sent.length).toBe(countBefore)
    io.dispose()
  })

  it('sniffs loopback ports across split UTF-8 chunks and redacts secrets when extracting terminal output', () => {
    const ports: number[] = []
    const sniffer = createLoopbackPortSniffer(p => ports.push(p))
    sniffer.feed(new TextEncoder().encode('Listening on http://127.0.0.1:30'))
    sniffer.feed(new TextEncoder().encode('00/api'))
    expect(ports).toEqual([3000])

    const fakeLines = ['normal output line', 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456']
    const fakeTerminal = {
      buffer: {
        active: {
          length: fakeLines.length,
          getLine: (idx: number) =>
            idx < fakeLines.length
              ? {
                  isWrapped: false,
                  translateToString: () => fakeLines[idx]!,
                }
              : undefined,
        },
      },
    } as unknown as Terminal

    const extracted = extractScreenText(fakeTerminal, '')
    expect(extracted.redacted).toBe(true)
    expect(extracted.mayContainSecret).toBe(true)
    expect(extracted.text).toContain('[已隐藏]')
    expect(extracted.text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')

    const diagLines = [
      'zengwenjie.paq@n37-028-098:~/Workspaces/ml-trainer$ python train.py',
      'Loading dataset shard 1/4...',
      'Traceback (most recent call last):',
      '  File "train.py", line 88, in <module>',
      'RuntimeError: CUDA out of memory',
      'zengwenjie.paq@n37-028-098:~/Workspaces/ml-trainer$ ',
    ]
    const diagTerminal = {
      buffer: {
        active: {
          length: diagLines.length,
          getLine: (idx: number) =>
            idx < diagLines.length
              ? {
                  isWrapped: false,
                  translateToString: () => diagLines[idx]!,
                }
              : undefined,
        },
      },
    } as unknown as Terminal
    const errorExcerpt = extractScreenText(diagTerminal, 'ignored selection when errorOnly=true', 80, true)
    expect(errorExcerpt.text).toBe(
      ['Traceback (most recent call last):', '  File "train.py", line 88, in <module>', 'RuntimeError: CUDA out of memory'].join('\n'),
    )
  })

  it('renders unified PanelTabs with peer local tabs and toggles non-occluding inline port forwarding without hiding the terminal', async () => {
    const portsSpy = vi.fn(async (op: string, _hostId: string, port?: number) => ({
      ok: true as const,
      ports: op === 'forward' && port ? [{ remotePort: port, localPort: 54321 }] : [],
    }))
    const api: SshTools = {
      subscribe: () => () => {},
      show: async () => ({ ok: true }),
      start: async () => ({ ok: true }),
      input: async () => ({ ok: true }),
      size: async () => ({ ok: true }),
      ack: async () => ({ ok: true }),
      close: async () => ({ ok: true }),
      ports: portsSpy,
    }
    const computer: ComputerView = {
      hostId: 'b'.repeat(52),
      name: 'devbox-gpu',
      local: false,
      state: 'online',
      sshTarget: 'devbox-gpu',
      sshAllowed: true,
      projects: [{ id: 'proj-1', name: 'ml-trainer' }],
    }
    const selectLocal = vi.fn()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          createElement(SshToolsDialog, {
            computer,
            api,
            open: true,
            dock: { left: 264, right: 8, bottom: 34, height: 300, onResizeHeight: () => {} },
            peerTabs: [{ id: 'local-1', label: '终端 1', busy: false, onSelect: selectLocal }],
            onClose: () => {},
          }),
        )
      })
      // Unified PanelTabs includes both the local peer tab ("终端 1") and the SSH host tab ("SSH · devbox-gpu").
      const tabButtons = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      expect(tabButtons.map(b => b.textContent?.trim())).toEqual(['终端 1', 'SSH · devbox-gpu'])

      // Clicking the local peer tab delegates cleanly back to the local terminal dock.
      act(() => tabButtons[0]!.click())
      expect(selectLocal).toHaveBeenCalledTimes(1)

      // Toggling "端口转发" reveals the inline port bar while keeping `.terminal-screens` visible underneath!
      const portsToggle = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('端口转发'))!
      act(() => portsToggle.click())
      const portsBar = container.querySelector<HTMLElement>('.ssh-ports-bar')!
      const screens = container.querySelector<HTMLElement>('.terminal-screens')!
      expect(portsBar.hidden).toBe(false)
      expect(screens.hidden).toBe(false)

      // Forwarding port 8080 updates both the inline chip and the header `.terminal-service` shortcut.
      const input = portsBar.querySelector<HTMLInputElement>('input')!
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(input, '8080')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        portsBar.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      expect(portsSpy).toHaveBeenCalledWith('forward', computer.hostId, 8080)
      expect(container.querySelector('[data-forwarded-port="8080"]')).not.toBeNull()
      expect(container.querySelector('.terminal-service')?.textContent).toContain(':8080 → :54321')

      // Dock mode matches local TerminalPanel: no duplicate panel-wide close button next to '+', while each tab owns its ×.
      expect(container.querySelector('button[aria-label="关闭"]')).toBeNull()
      expect(container.querySelector('button[aria-label="收起"]')).toBeNull()
      expect(container.querySelector('button[aria-label="关闭 SSH · devbox-gpu"]')).not.toBeNull()
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })

  it('keeps 10 MB high-throughput SSH compiler output sniffing fast and caches 5,000-line search per terminal with ring-buffer wrap invalidation', () => {
    // 1. High-throughput 10 MB ANSI compiler stream benchmark: fast-path skips regex on non-URL chunks.
    const detected: number[] = []
    const sniffer = createLoopbackPortSniffer(port => detected.push(port))
    const logChunk = new TextEncoder().encode(
      '\u001b[32m[build]\u001b[0m Compiling module src/components/WorkspaceView.tsx (142ms)\r\n'.repeat(700),
    )
    const startSniff = performance.now()
    let totalBytes = 0
    while (totalBytes < 10 * 1024 * 1024) {
      sniffer.feed(logChunk)
      totalBytes += logChunk.byteLength
    }
    sniffer.feed(new TextEncoder().encode('\u001b[36m➜\u001b[0m Local: http://localhost:4173/\r\n'))
    const sniffElapsedMs = performance.now() - startSniff
    expect(detected).toEqual([4173])
    expect(sniffElapsedMs).toBeLessThan(150)

    // 2. 5,000-line scrollback search cache + multi-tab isolation + ring-buffer wraparound invalidation.
    const makeFakeTerminal = (lines: string[]) => {
      let scans = 0
      const term = {
        rows: 24,
        clearSelection: vi.fn(),
        selectLines: vi.fn(),
        scrollToLine: vi.fn(),
        getScanCount: () => scans,
        resetScanCount: () => {
          scans = 0
        },
        buffer: {
          active: {
            get length() {
              return lines.length
            },
            baseY: 5000,
            cursorY: 23,
            cursorX: 4,
            getLine: (idx: number) =>
              idx >= 0 && idx < lines.length
                ? {
                    isWrapped: false,
                    translateToString: () => {
                      scans++
                      return lines[idx]!
                    },
                  }
                : undefined,
          },
        },
      }
      return term as unknown as Terminal & { getScanCount(): number; resetScanCount(): void }
    }

    const linesA = Array.from({ length: 5024 }, (_, idx) => (idx % 500 === 0 ? `ERROR target-alpha at row ${idx}` : `info line ${idx}`))
    const linesB = Array.from({ length: 5024 }, (_, idx) => (idx % 1000 === 0 ? `ERROR target-alpha in tab B ${idx}` : `ok ${idx}`))
    const termA = makeFakeTerminal(linesA)
    const termB = makeFakeTerminal(linesB)

    const firstHit = findTerminalLine(termA, 'target-alpha', undefined, 1)
    expect(firstHit.total).toBe(11)
    expect(termA.getScanCount()).toBeGreaterThan(5000)

    // Stepping 50 times through matches in termA hits O(1) WeakMap cache (only 2 boundary sample reads per step).
    termA.resetScanCount()
    let prev: number | undefined = firstHit.row
    const stepStart = performance.now()
    for (let i = 0; i < 50; i++) {
      prev = findTerminalLine(termA, 'target-alpha', prev, 1).row
    }
    const stepElapsedMs = performance.now() - stepStart
    expect(termA.getScanCount()).toBe(100)
    expect(stepElapsedMs).toBeLessThan(25)

    // Searching in termB keeps termA's WeakMap cache intact (zero cross-tab cache thrashing).
    expect(findTerminalLine(termB, 'target-alpha', undefined, 1).total).toBe(6)
    termA.resetScanCount()
    expect(findTerminalLine(termA, 'target-alpha', prev, 1).total).toBe(11)
    expect(termA.getScanCount()).toBe(2)

    // Ring-buffer wraparound at full 5024 lines (same length, baseY, cursorY, cursorX!) invalidates immediately!
    linesA.shift()
    linesA.push('ERROR target-alpha newly-arrived-at-full-scrollback')
    const afterWrap = findTerminalLine(termA, 'target-alpha', undefined, 1)
    expect(afterWrap.row).toBe(5023)
  })
})
