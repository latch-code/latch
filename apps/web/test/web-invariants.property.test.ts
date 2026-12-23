// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, AttachmentRef, TaskDetail } from '@latch-code/protocol'
import { forAll, gen } from '@latch-code/testkit/property'
import { promptChips, type PromptCatalogue } from '../src/composer/prompt-tokens.ts'
import { fencedParts } from '../src/conversation/fencedParts.ts'
import { pageApi } from '../src/core/api.ts'
import { sendingMessageFor } from '../src/core/sendingMessage.ts'
import {
  clearAllAttachmentTrays,
  pruneSessionAttachmentTrays,
  useAttachments,
  type AttachmentDraftController,
} from '../src/hooks/useAttachments.ts'
import { closeInline } from '../src/markdown/closeInline.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  clearAllAttachmentTrays(false)
  vi.clearAllMocks()
})

const hasLoneSurrogate = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

describe('property: closeInline streaming markdown recovery', () => {
  it('never crashes, never introduces lone surrogates from well-formed astral text, and never lets a trailing odd backslash escape appended closers', () => {
    const cleanUnits = ['a', '中', '😀', '🚀', '*', '_', '~', '`', '\\', '[', ']', '(', ')', '|', ' ', '\n', '-', '“', '”']
    forAll(
      gen.adversarialString({ max: 60, units: cleanUnits }),
      input => {
        const out = closeInline(input)
        expect(typeof out).toBe('string')
        expect(hasLoneSurrogate(out)).toBe(false)
      },
      { runs: 250, seed: 601 },
    )

    // Explicit counterexamples for trailing odd backslashes and astral emojis:
    forAll(
      gen.record({
        marker: gen.constantFrom('*', '**', '__', '~~'),
        body: gen.string({ min: 1, max: 12, alphabet: 'abc中123' }),
        slashes: gen.int(1, 5),
      }),
      ({ marker, body, slashes }) => {
        const input = `${marker}${body}${'\\'.repeat(slashes)}`
        const out = closeInline(input)
        expect(out.endsWith(marker)).toBe(true)
        const beforeCloser = out.slice(0, out.length - marker.length)
        const trailingSlashes = /\\+$/u.exec(beforeCloser)?.[0].length ?? 0
        // Even number of trailing backslashes before the synthetic closing delimiter guarantees it is never escaped.
        expect(trailingSlashes % 2).toBe(0)
      },
      { runs: 100, seed: 602 },
    )

    // Astral emoji next to emphasis delimiter must be treated as \p{S} (symbol/punctuation), never a lone surrogate.
    expect(closeInline('😀**重点')).toBe('😀**重点**')
  })
})

describe('property: fencedParts linear time & exact source offsets', () => {
  it('always produces exact source offsets and non-overlapping ordered parts', () => {
    const lineArb = gen.oneOf(
      gen.constant('```'),
      gen.constant('```ts'),
      gen.constant('````'),
      gen.constant('````md'),
      gen.string({ min: 0, max: 20, alphabet: 'abc `~>\t' }),
    )
    forAll(
      gen.array(lineArb, { min: 1, max: 25 }),
      lines => {
        const text = lines.join('\n')
        const parts = fencedParts(text)
        let lastEnd = 0
        for (const part of parts) {
          expect(part.from).toBeGreaterThanOrEqual(lastEnd)
          expect(text.slice(part.from, part.from + part.text.length)).toBe(part.text)
          lastEnd = part.from + part.text.length
        }
      },
      { runs: 200, seed: 603 },
    )
  })

  it('runs in strictly linear time on thousands of unclosed fence openers', () => {
    const hostile = Array.from({ length: 5000 }, () => '```ts').join('\n')
    const started = performance.now()
    const parts = fencedParts(hostile)
    expect(performance.now() - started).toBeLessThan(200)
    expect(parts).toEqual([{ kind: 'text', text: hostile, from: 0 }])
  })
})

describe('property: promptChips ordering, non-overlap & uniform fence suppression', () => {
  const catalogue: PromptCatalogue = {
    commands: [{ name: 'compact' }],
    skills: [{ name: 'check', invocation: '$check' }],
    members: [{ token: '@alice', name: 'Alice', title: 'Reviewer' }],
  }
  const refs = [{ root: 'default', path: 'src/app.ts' }]
  const convRef = '[conversation-ref:00000000-0000-4000-8000-000000000000] Earlier · read_conversation_reference'

  it('always returns strictly ordered, non-overlapping chips and suppresses all non-quote chips inside fenced code blocks', () => {
    const tokenArb = gen.constantFrom('@alice', '$check', '@default:src/app.ts', convRef, 'plain', '中文', '\n```ts\n', '\n```\n', ' ')
    forAll(
      gen.array(tokenArb, { min: 1, max: 20 }),
      pieces => {
        const text = pieces.join(' ')
        const chips = promptChips(text, catalogue, refs)
        let prevEnd = 0
        for (const chip of chips) {
          expect(chip.start).toBeGreaterThanOrEqual(prevEnd)
          expect(chip.end).toBeGreaterThan(chip.start)
          expect(chip.end).toBeLessThanOrEqual(text.length)
          prevEnd = chip.end
        }
      },
      { runs: 200, seed: 604 },
    )

    // Explicit regression check: every chip kind inside a fenced code block stays literal.
    const fenced = ['```ts', `@alice $check @default:src/app.ts`, convRef, '```', 'outside @default:src/app.ts $check @alice'].join('\n')
    const chips = promptChips(fenced, catalogue, refs)
    const afterFence = fenced.indexOf('outside')
    expect(chips.map(c => c.kind)).toEqual(['file', 'skill', 'member'])
    expect(chips.every(c => c.start >= afterFence)).toBe(true)
  })
})

describe('property: sendingMessageFor key-order-independent fileRefs equality', () => {
  it('confirms delivery regardless of fileRefs property insertion order', () => {
    const refArb = gen.record({
      root: gen.string({ min: 1, max: 10, alphabet: 'abcdef0123' }),
      path: gen.string({ min: 1, max: 20, alphabet: 'abcdef/._' }),
    })
    forAll(
      gen.array(refArb, { min: 0, max: 6 }),
      refs => {
        const snapshot = { catalog: { features: { messageIdentity: true } } } as unknown as AppSnapshot
        const reversedKeys = refs.map(r => ({ path: r.path, root: r.root }))
        const submission = {
          requestId: 'req-1',
          sessionId: 's-1',
          prompt: 'hello',
          fileRefs: refs,
        }
        const detail = {
          summary: { id: 's-1' },
          messages: [{ id: 'u1', role: 'user', requestId: 'req-1', text: 'hello', fileRefs: reversedKeys }],
          approvals: [],
          liveText: '',
          cursor: 1,
        } as unknown as TaskDetail
        expect(sendingMessageFor(snapshot, { submission, sessionId: 's-1', state: 'sending', startedAt: 0 }, 's-1', detail)).toBeNull()
      },
      { runs: 100, seed: 605 },
    )
  })
})

describe('draft attachment preservation across session switches (useAttachments)', () => {
  it('keeps ready and in-flight attachments across session switches without issuing DELETE, and prunes deleted sessions cleanly', async () => {
    const apiMock = vi.mocked(pageApi)
    const uploadMock = vi.mocked(pageApi.uploadAttachment)
    apiMock.mockImplementation(async (path: string) => {
      if (path.startsWith('attachments/capabilities')) {
        return {
          capabilities: { images: true, text: true, textBytes: 256 * 1024, fileBytes: 10 * 1024 * 1024, imageBytes: 5 * 1024 * 1024 },
        }
      }
      return {}
    })

    let resolveUploadB!: (value: AttachmentRef) => void
    let uploadCount = 0
    uploadMock.mockImplementation(async () => {
      uploadCount++
      if (uploadCount === 1) {
        return {
          id: 'att-a1',
          name: 'a.txt',
          mime: 'text/plain',
          size: 5,
          kind: 'text',
          sha256: 'a'.repeat(64),
        }
      }
      return await new Promise<AttachmentRef>(resolve => {
        resolveUploadB = resolve
      })
    })

    const controllers = new Map<string, AttachmentDraftController>()
    function Harness({ sessionId }: { sessionId: string }) {
      const controller = useAttachments({
        enabled: true,
        selection: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
        sessionId,
        trayKey: `session:${sessionId}`,
        locked: false,
      })
      controllers.set(sessionId, controller)
      return null
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      // 1. Mount session A, wait for capabilities, add a file (completes immediately -> ready).
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'sess-a' }))
      })
      await act(async () => {
        await Promise.resolve()
      })
      const fileA = new File(['hello'], 'a.txt', { type: 'text/plain' })
      await act(async () => {
        controllers.get('sess-a')!.add([fileA])
        await Promise.resolve()
      })
      expect(controllers.get('sess-a')!.items).toHaveLength(1)
      expect(controllers.get('sess-a')!.items[0]!.status).toBe('ready')

      // 2. Switch to session B, start an upload that stays in-flight.
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'sess-b' }))
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(controllers.get('sess-b')!.items).toHaveLength(0)
      const fileB = new File(['world'], 'b.txt', { type: 'text/plain' })
      await act(async () => {
        controllers.get('sess-b')!.add([fileB])
        await Promise.resolve()
      })
      expect(controllers.get('sess-b')!.items).toHaveLength(1)
      expect(controllers.get('sess-b')!.items[0]!.status).toBe('uploading')

      // 3. Switch back to session A while B's upload is still running: A's ready attachment MUST still be there,
      //    ZERO DELETE calls may have been made, and B's in-flight upload finishes in the background!
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'sess-a' }))
      })
      expect(controllers.get('sess-a')!.items).toHaveLength(1)
      expect(controllers.get('sess-a')!.items[0]!.ref?.id).toBe('att-a1')
      expect(apiMock.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'DELETE')).toHaveLength(0)

      await act(async () => {
        resolveUploadB({
          id: 'att-b1',
          name: 'b.txt',
          mime: 'text/plain',
          size: 5,
          kind: 'text',
          sha256: 'b'.repeat(64),
        })
        await Promise.resolve()
      })

      // 4. Switch back to session B: its background upload completed and is now ready!
      await act(async () => {
        root.render(createElement(Harness, { sessionId: 'sess-b' }))
      })
      expect(controllers.get('sess-b')!.items).toHaveLength(1)
      expect(controllers.get('sess-b')!.items[0]!.status).toBe('ready')
      expect(controllers.get('sess-b')!.items[0]!.ref?.id).toBe('att-b1')

      // 5. Prune deleted session A: only att-a1 is DELETEd, session B's tray remains intact.
      await act(async () => {
        pruneSessionAttachmentTrays(pageApi, new Set(['sess-b']))
      })
      const deletes = apiMock.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'DELETE')
      expect(deletes.map(([path]) => path)).toEqual(['attachments/att-a1'])
      expect(controllers.get('sess-b')!.items).toHaveLength(1)
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })
})
