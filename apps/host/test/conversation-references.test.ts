import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as files from '@latch-code/core/node-kit'
import {
  codeContextQuote,
  CONVERSATION_REFERENCE_ERRORS as errors,
  type CustomAgent,
  type Message,
  type TaskDetail,
} from '@latch-code/protocol'
import { AppError, selectConversationText, type ModelProvider } from '@latch-code/sdk'
import {
  ConversationReferences,
  privateReferenceSource,
  REFERENCE_TOOL,
  referenceMarker,
  referenceReadError,
} from '../src/conversation-references.ts'
import { classifyStandardCall } from '../src/risk.ts'
import { startTestHost } from './helpers/host.ts'

const { setKnownSecrets } = files

describe('explicit on-demand conversation references', () => {
  it('never treats quoted async question text as a grant or falls back to a past turn', () => {
    const marker = referenceMarker(randomUUID())
    const rows: Message[] = [
      { id: 'prompt', role: 'user', text: marker, turnId: 'first' },
      { id: 'question', role: 'assistant', text: marker },
      { id: 'answer', role: 'user', text: '> ' + marker + '\n\nYes', questionReplyTo: 'question', turnId: 'next' },
    ]
    expect(selectConversationText(rows, 'prompt')).toEqual([])
    expect(selectConversationText(rows, 'all')).toHaveLength(3)
    expect(selectConversationText(rows.slice(0, 2), 'prompt')).toMatchObject([{ id: 'prompt' }])
  })
  it('keeps source privacy from the personal or agent identity, even without a separate private flag', () => {
    const ordinary = { id: 'source' }
    const publicAtHost = () => false
    expect(privateReferenceSource(ordinary, publicAtHost)).toBe(false)
    expect(privateReferenceSource(ordinary, () => true)).toBe(true)
    expect(privateReferenceSource({ ...ordinary, agent: { customAgentId: 'helper' } }, publicAtHost)).toBe(true)
    expect(privateReferenceSource({ ...ordinary, personal: { assistantId: 'assistant', groupId: 'group' } }, publicAtHost)).toBe(true)
  })
  it('classifies the read the Host offered as a read, and any other tool of the same name as unknown', () => {
    const call = { toolName: REFERENCE_TOOL.name, args: {}, demo: false, folders: [] }
    const unknown = { risk: 'R2', reason: 'unlisted-tool' }
    expect(classifyStandardCall({ ...call, pluginId: undefined, hostReference: true })).toEqual({ risk: 'R0' })
    expect(classifyStandardCall({ ...call, pluginId: 'someone-else', hostReference: true })).toEqual(unknown)
    // A plugin switched off mid-run leaves its tool without an owner; the Host offered nothing in that run.
    expect(classifyStandardCall({ ...call, pluginId: undefined })).toEqual(unknown)
  })
  it('accepts one copied label from this prompt without guessing a different grant or disclosing it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-reference-input-'))
    const store = await ConversationReferences.open(dir)
    try {
      const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
      const add = (source: string) =>
        store.add(actor, 'dest', source, randomUUID(), [{ id: 'answer', role: 'assistant', text: source }], () => {}, false, 'all-settled')
      const first = await add('one')
      const second = await add('two')
      const marker = referenceMarker(first)
      const title = marker + ' Source ' + '🙂'.repeat(200)
      const label = title + ' · read_conversation_reference'
      const other = referenceMarker(second) + ' Source · read_conversation_reference'
      const prompt = '对照 ' + other + ' 和 ' + label + ' 继续'
      const parse = (reference: string, text = prompt) => store.forRead('dest', { reference }, text)
      for (const value of [first, first.toUpperCase(), 'conversation-ref:' + first, marker, title, label]) {
        expect(parse('  ' + value + '\n')).toMatchObject({ ref: { source: 'one' }, input: { reference: first } })
      }
      expect(parse(other).ref.source).toBe('two')
      expect(() => parse(label, other)).toThrow(errors.missing)
      expect(() => parse(marker + ' Source · read_conversation_reference')).toThrow(errors.invalid)
      expect(() => parse(other + ' 和 ' + label)).toThrow(errors.invalid)
      const mixed = other + ' 和 ' + label.replace(marker, marker.toUpperCase())
      expect(() => parse(mixed, mixed)).toThrow(errors.invalid)
      expect(() => parse('Source')).toThrow(errors.invalid)
      expect(() => store.forRead('elsewhere', { reference: label }, prompt)).toThrow(errors.unavailable)
      await store.revoke('dest', actor.deviceId, first, () => {})
      expect(() => parse(label)).toThrow(errors.unavailable)
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('gives the agent fixed recovery instructions without exposing driver errors', () => {
    expect(referenceReadError(new Error('private path')).message).toBe(errors.failed)
    expect(referenceReadError(new AppError(404, 'task-not-found', 'private title')).message).toBe(errors.unavailable)
    expect(referenceReadError(new AppError(409, 'queue-paused', 'private device')).message).toBe(errors.verification)
  })

  it('retains message identities across restart, excludes new and changed text and restricts the caller to its named reference', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-session-ref-'))
    const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
    const messages: Message[] = [
      { role: 'assistant', id: 'answer', text: 'Initial answer' },
      { role: 'tool', id: 'tool', text: 'Tool payload' },
      { role: 'user', id: 'question', text: 'a'.repeat(8100) },
    ]
    try {
      const first = await ConversationReferences.open(dir)
      const request = randomUUID()
      const reference = await first.add(actor, 'dest', 'source', request, messages, () => {})
      expect(await first.add(actor, 'dest', 'source', request, messages, () => {})).toBe(reference)
      await expect(first.add(actor, 'dest', 'another', request, messages, () => {})).rejects.toMatchObject({ code: 'request-conflict' })
      await first.close()
      const path = join(dir, 'handoffs', 'conversation-references.json')
      const journal = await readFile(path, 'utf8')
      expect(journal).not.toContain('Initial answer')
      // Simulate an existing grant that recorded only the role and original text digest.
      const legacy = JSON.parse(journal)
      delete legacy.refs[0].visibleDigest
      await writeFile(path, JSON.stringify(legacy))
      const restored = await ConversationReferences.open(dir)
      const marker = referenceMarker(reference)
      expect(restored.forRead('dest', { reference: marker }, marker).ref.id).toBe(reference)
      expect(() => restored.forRead('dest', { reference: marker }, 'another prompt')).toThrow()
      expect(() => restored.forRead('dest', { reference: marker + ' extra' }, marker)).toThrow()
      expect(() => restored.forRead('other', { reference }, marker)).toThrow()
      expect(() => restored.forRead('dest', { reference }, 'only a draft')).toThrow()
      const { ref } = restored.forRead('dest', { reference }, marker)
      messages[0]!.text = 'Changed answer'
      messages.push({ role: 'user', id: 'later', text: 'After the grant' })
      const page = JSON.parse(await restored.read(ref, { reference }, async selection => selectConversationText(messages, selection)))
      expect(page.text).not.toMatch(/Changed answer|Tool payload|After the grant/u)
      expect(page.nextOffset).toBe(8000)
      expect(
        JSON.parse(
          await restored.read(ref, { reference, offset: page.nextOffset }, async selection => selectConversationText(messages, selection)),
        ).text.length,
      ).toBeLessThan(200)
      expect(restored.owned('dest', 'other')).toEqual([])
      await restored.revoke('dest', 'other', reference, () => {})
      expect(restored.owned('dest', actor.deviceId)).toEqual([{ reference, source: 'source' }])
      await restored.revoke('dest', actor.deviceId, reference, () => {})
      expect(restored.owned('dest', actor.deviceId)).toEqual([])
      await expect(restored.add(actor, 'dest', 'source', request, messages, () => {})).rejects.toMatchObject({ code: 'reference-revoked' })
      await restored.add(actor, 'dest', 'source', randomUUID(), messages, () => {})
      await restored.forget('source')
      expect(() => restored.forRead('dest', { reference }, marker)).toThrow()
      await restored.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['offset', 'search and cursor'])(
    'keeps masked values outside a 128-message grant after restart and reconfiguration via %s',
    async mode => {
      const dir = await mkdtemp(join(tmpdir(), 'latch-ref-masked-'))
      const source = randomUUID(),
        secret = 'integration-value-' + randomUUID()
      const messages: Message[] = [
        { id: 'masked', role: 'assistant', text: 'evidence private ' + secret },
        { id: 'visible', role: 'user', text: 'ordinary evidence' },
      ]
      let store = await ConversationReferences.open(dir)
      try {
        setKnownSecrets(source, [secret])
        const reference = await store.add(
          { deviceId: 'reader', dataScope: 'all', listener: 'unix' },
          'dest',
          'source',
          randomUUID(),
          messages,
          () => {},
        )
        await store.close()
        setKnownSecrets(source, [])
        store = await ConversationReferences.open(dir)
        const read = async (options: { offset?: number; query?: string; cursor?: string }) => {
          const { ref, input } = store.forRead('dest', { reference, ...options }, referenceMarker(reference))
          const result = await store.read(ref, input, async selection => selectConversationText(messages, selection))
          expect(result).not.toContain(secret)
          return JSON.parse(result)
        }
        if (mode === 'offset') {
          expect((await read({ offset: 1 })).text).toContain('ordinary evidence')
        } else {
          expect((await read({ query: 'evidence' })).matches).toMatchObject([{ text: 'ordinary evidence' }])
          expect((await read({ cursor: 'a0.0' })).messages).toMatchObject([{ text: 'ordinary evidence' }])
        }
      } finally {
        setKnownSecrets(source, [])
        await store.close()
        await rm(dir, { recursive: true, force: true })
      }
    },
  )

  it('keeps draft grants unreadable across restart and binds an entire selection just once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-draft-refs-'))
    const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
    const messages: Message[] = [{ role: 'user', id: 'question', text: 'Original conversation' }]
    const start = 'a'.repeat(64)
    try {
      const store = await ConversationReferences.open(dir)
      const a = await store.add(actor, null, 'one', randomUUID(), messages, () => {}, false, 'all-settled')
      const b = await store.add(actor, null, 'two', randomUUID(), messages, () => {})
      await store.close()
      const refs = await ConversationReferences.open(dir)
      const bind = (target: string, known = false, authorize = () => {}) =>
        refs.bindDrafts(
          actor,
          [a, b],
          target,
          start,
          () => known,
          authorize,
          async () => {},
        )
      expect(refs.owned(null, 'reader').map(ref => ref.reference)).toEqual([a, b])
      expect(() => refs.forRead('dest', { reference: a }, referenceMarker(a))).toThrow()
      await expect(
        bind('dest', false, () => {
          throw new Error('access revoked')
        }),
      ).rejects.toThrow('access revoked')
      expect(refs.has('dest')).toBe(false)
      await bind('interrupted')
      await bind('dest')
      expect(refs.has('interrupted')).toBe(false)
      expect(refs.owned(null, 'reader')).toEqual([])
      expect(refs.owned('dest', 'reader').map(ref => ref.reference)).toEqual([a, b])
      await expect(bind('another', true)).rejects.toMatchObject({ code: 'conversation-reference-unavailable' })
      await expect(refs.revoke(null, 'reader', a, () => {})).rejects.toMatchObject({ code: 'reference-bound' })
      expect(refs.forRead('dest', { reference: a }, referenceMarker(a)).ref.source).toBe('one')
      await refs.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('searches frozen history including early evidence, reads exact passages, and keeps old grants narrow', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-session-ref-'))
    const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
    const messages: Message[] = Array.from({ length: 2048 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      id: 'row-' + i,
      text: 'Discussion ' + i,
    }))
    const long = '🙂'.repeat(9000) + ' revision.[v2] remains open.'
    messages[0]!.text = 'revision.[v2] original requirement.'
    messages[1024]!.text = long
    messages.at(-1)!.text = 'revision.[v2] corrected the deadline.'
    messages[20]!.text = 'confidential sk-' + 'a'.repeat(46)
    messages.push(
      { role: 'assistant', id: 'ongoing', state: 'running', text: 'revision.[v2] streaming' },
      { role: 'tool', id: 'tool', text: 'revision.[v2] tool payload' },
    )
    const redaction = randomUUID()
    const configuredSecret = 'fixture-' + randomUUID()
    messages[18]!.text = 'was masked at grant ' + configuredSecret
    setKnownSecrets(redaction, [configuredSecret])
    let store = await ConversationReferences.open(dir)
    try {
      const legacyRequest = randomUUID()
      const legacy = await store.add(actor, 'target', 'source', legacyRequest, messages, () => {})
      await expect(store.add(actor, 'target', 'source', legacyRequest, messages, () => {}, false, 'all-settled')).rejects.toMatchObject({
        code: 'request-conflict',
      })
      const grant = () => store.add(actor, 'target', 'source', randomUUID(), messages, () => {}, false, 'all-settled')
      const reference = await grant()
      const another = await grant()
      const indexed = async () => (await readdir(join(dir, 'handoffs'))).filter(name => name.startsWith('conversation-ref-'))
      expect(await indexed()).toHaveLength(16)
      await store.close()
      store = await ConversationReferences.open(dir)
      const page = async (
        id: string,
        options: { query?: string; order?: 'oldest' | 'newest'; cursor?: string; limit?: number; offset?: number } = {},
      ) => {
        const { ref, input } = store.forRead('target', { reference: id, ...options }, referenceMarker(id))
        const result = await store.read(ref, input, async selection => selectConversationText(messages, selection))
        expect(result.length).toBeLessThan(8000)
        return JSON.parse(result)
      }
      setKnownSecrets(redaction, [])
      expect((await page(reference, { query: configuredSecret })).matches).toEqual([])
      const query = 'ReViSiOn.[v2]'
      expect((await page(legacy, { query })).matches.map((row: { text: string }) => row.text)).toEqual([
        'revision.[v2] corrected the deadline.',
      ])
      expect((await page(reference)).messages[0].text).toContain('corrected')
      expect((await page(reference, { order: 'oldest' })).messages[0].text).toContain('original')
      const first = await page(reference, { order: 'oldest', query: '  ', cursor: '', limit: 1 })
      expect(first.messages).toMatchObject([{ message: 1 }])
      expect((await page(reference, { cursor: ' ' + first.nextCursor + ' ', limit: 1 })).messages).toMatchObject([{ message: 2 }])
      const latest = await page(reference, { limit: 100, offset: 0 })
      expect(latest.messages).toHaveLength(32)
      expect((await page(reference, { cursor: latest.nextCursor, limit: 1 })).messages).toMatchObject([{ message: 2016 }])
      const hits = await page(reference, { query: 'Discussion', limit: 20 })
      expect(hits.matches).toHaveLength(8)
      expect(hits.searchComplete).toBe(false)
      expect((await page(reference, { query: 'Discussion', cursor: hits.nextCursor, limit: 1 })).matches).toMatchObject([{ message: 2039 }])
      await expect(page(reference, { query: 'a'.repeat(161) })).rejects.toThrow(errors.query)
      for (const options of [{ offset: 1 }, { cursor: 'bad' }, { cursor: 'd2048.0' }])
        await expect(page(reference, options)).rejects.toThrow(errors.pagination)
      for (const limit of [0, -1, 1.5]) await expect(page(reference, { limit })).rejects.toThrow(errors.invalid)
      let found = await page(reference, { query })
      const snippets: { text: string; cursor: string }[] = [...found.matches]
      let calls = 1
      while (found.nextCursor) {
        found = await page(reference, { query, cursor: found.nextCursor })
        snippets.push(...found.matches)
        calls++
      }
      expect(calls).toBe(1)
      expect(snippets.map(item => item.text)).toEqual([
        'revision.[v2] corrected the deadline.',
        expect.stringContaining('remains open.'),
        'revision.[v2] original requirement.',
      ])
      expect((await page(reference, { cursor: snippets[1]!.cursor })).messages[0].text).toContain('remains open.')
      // Moving older rows after the grant cannot shift a continuation or authorize a new row.
      let current = await page(reference, { cursor: 'a1024.0' })
      let collected = current.messages[0].text
      messages.splice(1, 1)
      messages.push({ role: 'user', id: 'later', text: 'revision.[v2] future' })
      while (current.nextCursor && collected.length < long.length) {
        current = await page(reference, { cursor: current.nextCursor })
        collected += current.messages
          .filter((row: { message: number }) => row.message === 1025)
          .map((row: { text: string }) => row.text)
          .join('')
      }
      expect(collected).toBe(long)
      messages[0]!.text = 'revision.[v2] rewritten'
      messages.find(item => item.id === 'ongoing')!.state = 'completed'
      const afterEdit = await page(reference, { query, order: 'oldest' })
      expect(afterEdit.matches.map((row: { message: number }) => row.message)).toEqual([1025, 2048])
      expect((await page(reference, { query: 'a'.repeat(20), order: 'oldest' })).matches).toEqual([])
      expect((await page(reference, { query: 'confidential', order: 'oldest' })).matches[0].text).toMatch(/redacted/iu)
      const miss = await page(reference, { query: 'no-such-phrase' })
      expect(miss.matches).toEqual([])
      expect(miss).toMatchObject({ searchComplete: true })
      const journal = await readFile(join(dir, 'handoffs', 'conversation-references.json'), 'utf8')
      expect(journal).not.toContain('Discussion')
      await store.revoke('target', actor.deviceId, another, () => {})
      expect(await indexed()).toHaveLength(16)
      const last = JSON.parse(journal)
        .refs.find((ref: { id: string }) => ref.id === reference)
        .manifest.blocks.at(-1)
      await writeFile(join(dir, 'handoffs', 'conversation-ref-' + last + '.json'), '[]')
      await expect(page(reference)).rejects.toMatchObject({ code: 'reference-index-unavailable' })
      await store.revoke('target', actor.deviceId, reference, () => {})
      expect(await indexed()).toEqual([])
    } finally {
      setKnownSecrets(redaction, [])
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('syncs all index batches once before publication, retries a failed sync and verifies shared blocks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-ref-sync-'))
    const folder = join(dir, 'handoffs')
    const store = await ConversationReferences.open(dir)
    const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
    const messages: Message[] = Array.from({ length: 1025 }, (_, i) => ({ role: 'user', id: 'm-' + i, text: 'notes ' + i }))
    const grant = (requestId: string) => store.add(actor, 'dest', 'source', requestId, messages, () => {}, false, 'all-settled')
    const writes = vi.spyOn(files, 'writeFileAtomic')
    const sync = vi.spyOn(files, 'syncDirectory').mockRejectedValueOnce(new Error('Directory sync failed'))
    try {
      const requestId = randomUUID()
      await expect(grant(requestId)).rejects.toThrow('Directory sync failed')
      expect(store.has('dest')).toBe(false)
      expect(await readdir(folder)).toEqual(['conversation-references.json'])
      expect(writes).toHaveBeenCalledTimes(9)
      expect(writes.mock.calls.every(([, , options]) => options?.syncParent === false)).toBe(true)

      sync.mockClear()
      const reference = await grant(requestId)
      expect(sync).toHaveBeenCalledExactlyOnceWith(folder)
      expect(await grant(requestId)).toBe(reference)
      writes.mockClear()
      await grant(randomUUID())
      expect(writes).toHaveBeenCalledTimes(1)
      expect(writes.mock.calls[0]![0]).toBe(join(folder, 'conversation-references.json'))
      expect(sync).toHaveBeenCalledTimes(1)

      const path = join(
        folder,
        (await readdir(folder)).find(name => name.startsWith('conversation-ref-'))!,
      )
      const original = await readFile(path)
      await writeFile(path, Buffer.alloc(original.length))
      await grant(randomUUID())
      expect(await readFile(path)).toEqual(original)
      expect(sync).toHaveBeenCalledTimes(2)
    } finally {
      sync.mockRestore()
      writes.mockRestore()
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('finds corrections in the same long message and rechecks earlier hits after reading later batches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-ref-corrections-'))
    const store = await ConversationReferences.open(dir)
    const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
    const messages: Message[] = Array.from({ length: 1100 }, (_, index) => ({ id: String(index), role: 'user', text: 'other notes' }))
    const marker = 'Gate.N'
    messages[3]!.text = marker + ' first agreement'
    const gap = '🙂'.repeat(180)
    messages[610]!.text = Array.from({ length: 10 }, (_, index) => marker + ' revision ' + index + gap).join('')
    messages[1098]!.text = marker + ' latest correction'
    try {
      const reference = await store.add(actor, 'target', 'source', randomUUID(), messages, () => {}, false, 'all-settled')
      const read = async (
        options: { query?: string; cursor?: string; limit?: number; order?: 'oldest' | 'newest' },
        onFetch?: (n: number) => void,
      ) => {
        const { ref, input } = store.forRead('target', { reference, ...options }, referenceMarker(reference))
        return JSON.parse(
          await store.read(ref, input, async selection => {
            onFetch?.(selection.length)
            return selectConversationText(messages, selection)
          }),
        )
      }
      const batches: number[] = []
      const oldest = await read({ query: marker, order: 'oldest', limit: 1 }, n => batches.push(n))
      expect(batches).toEqual([128])
      expect(oldest).toMatchObject({ matches: [{ text: marker + ' first agreement' }], searchComplete: false })
      const following = await read({ query: marker, cursor: oldest.nextCursor, limit: 1 })
      expect(following.matches).toHaveLength(1)
      expect(following.matches[0].text).toContain('revision 0')
      expect((await read({ query: marker, cursor: following.nextCursor, limit: 1 })).matches[0].text).toContain('revision 1')
      const first = await read({ query: marker })
      expect(first).toMatchObject({ contentScope: 'user-assistant-only', searchComplete: false })
      expect(first.matches).toHaveLength(8)
      expect(first.matches[0].text).toContain('latest correction')
      const next = await read({ query: marker, cursor: first.nextCursor })
      expect(next).toMatchObject({ searchComplete: true })
      expect(next.matches.at(-1).text).toContain('first agreement')
      const revisions = [...first.matches, ...next.matches].filter(row => row.message === 611)
      expect(revisions.map(row => /revision (\d+)/u.exec(row.text)?.[1])).toEqual(Array.from({ length: 10 }, (_, i) => String(i)))
      for (const row of revisions) expect(row.text).not.toMatch(/[\uD800-\uDFFF]/u)
      const target = revisions.at(-1)
      expect((await read({ cursor: target.cursor }, n => expect(n).toBeLessThanOrEqual(32))).messages[0].text).toContain('revision 9')
      let calls = 0
      const corrected = await read({ query: 'correction' }, () => {
        if (++calls === 2) messages[1098]!.text = 'edited after the first batch'
      })
      expect(corrected).toMatchObject({ searchComplete: true, matches: [] })
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('recovers unfinished grants and keeps a search for a middle passage across empty batches inside the Host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-ref-search-'))
    const store = await ConversationReferences.open(dir)
    const actor = { deviceId: 'reader', dataScope: 'all', listener: 'unix' } as const
    const messages: Message[] = Array.from({ length: 12_288 }, (_, index) => ({
      id: 'm-' + index,
      role: 'assistant',
      text: 'notes ' + index + ' ' + '.'.repeat(256),
    }))
    messages[5831]!.text = 'release gate 5831'
    try {
      let checks = 0
      await expect(
        store.add(
          actor,
          'dest',
          'source',
          randomUUID(),
          messages,
          () => {
            if (++checks === 3) throw new Error('window closed')
          },
          false,
          'all-settled',
        ),
      ).rejects.toThrow('window closed')
      expect((await readdir(join(dir, 'handoffs'))).filter(name => name.startsWith('conversation-ref-'))).toEqual([])
      const reference = await store.add(actor, 'dest', 'source', randomUUID(), messages, () => {}, false, 'all-settled')
      const { ref, input } = store.forRead('dest', { reference, query: 'release gate' }, referenceMarker(reference))
      let batches = 0
      let response = ''
      do {
        response = await store.read(ref, input, async selection => {
          batches++
          expect(selection.length).toBeLessThanOrEqual(1024)
          return selectConversationText(messages, selection)
        })
        const page = JSON.parse(response)
        if (page.matches.length || page.searchComplete) break
        expect(page.nextCursor).toBeTruthy()
        input.cursor = page.nextCursor
      } while (true)
      expect(batches).toBeGreaterThan(5)
      expect(JSON.parse(response).matches).toMatchObject([{ text: 'release gate 5831' }])
      expect(Buffer.byteLength(response)).toBeLessThan(300)
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('delivers referenced messages only through the tool and refuses the next read after the granting device loses run', async () => {
    const outputs: string[] = []
    const inputs: string[] = []
    const provider: ModelProvider = {
      id: 'reference-model',
      name: 'References',
      model: 'fake',
      async *stream({ messages, tools }) {
        const last = messages.at(-1)
        const body = last?.content ?? ''
        if (last?.role === 'tool') {
          outputs.push(body)
          yield { type: 'text', text: 'Processed reference' }
        } else {
          inputs.push(body)
          const reference = /\[conversation-ref:([0-9a-f-]{36})\]/u.exec(body)?.[1]
          if (reference) {
            expect(tools?.some(tool => tool.name === REFERENCE_TOOL.name)).toBe(true)
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: REFERENCE_TOOL.name, arguments: { reference: referenceMarker(reference) } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: 'Answer to ' + body }
        }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const host = await startTestHost({
      providerId: provider.id,
      plugins: [
        {
          id: 'ref-fixture',
          name: 'References',
          version: '1',
          description: '',
          activate(ctx) {
            ctx.registerProvider(provider)
          },
        },
      ],
    })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const reader = await host.enroll({ scopes: ['view', 'run'] })
      const sourceText = 'From yesterday’s review: keep the original revision.'
      const start = async (prompt: string, customAgentId?: string) => {
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { requestId: randomUUID(), prompt, mode: 'agent', workspaceId: 'default', ...(customAgentId ? { customAgentId } : {}) },
        })
        await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
        return sessionId
      }
      const source = await start(sourceText)
      const target = await start('New task')
      const add = { requestId: randomUUID(), source, history: 'all-settled' }
      const result = await reader.json<{ reference: string }>(`tasks/${target}/conversation-references`, { method: 'POST', body: add })
      const noRun = await host.enroll({ scopes: ['view'] })
      expect(
        (await noRun.request(`tasks/${target}/conversation-references`, { method: 'POST', body: { ...add, requestId: randomUUID() } }))
          .status,
      ).toBe(403)
      const ask = async (destination = target, prompt = referenceMarker(result.reference)) => {
        await owner.json(`tasks/${destination}/prompt`, {
          method: 'POST',
          body: { requestId: randomUUID(), prompt },
        })
        // The read is the Host's own and never asks: the turn settles with nobody deciding anything.
        await expect
          .poll(async () => {
            const detail = await owner.json<TaskDetail>(`tasks/${destination}`)
            expect(detail.approvals).toEqual([])
            return detail.summary.status
          })
          .toBe('idle')
        return owner.json<TaskDetail>(`tasks/${destination}`)
      }
      // The first model call can already use a draft grant, even before the HTTP client learns the target ID.
      const prepare = async () =>
        (
          await reader.json<{ reference: string }>('conversation-references', {
            body: { ...add, requestId: randomUUID() },
          })
        ).reference
      const draft = await prepare()
      const revoked = await prepare()
      const first = {
        requestId: randomUUID(),
        mode: 'agent',
        prompt: 'Compare ' + referenceMarker(draft),
        conversationRefIds: [draft],
      }
      expect((await noRun.request('conversation-references')).status).toBe(403)
      expect(await owner.json('conversation-references')).toEqual({ references: [] })
      expect((await owner.request('tasks', { body: { ...first, requestId: randomUUID() } })).status).toBe(403)
      await reader.json('conversation-references', { method: 'DELETE', body: { reference: revoked } })
      for (const change of [
        { mode: 'chat' },
        { prompt: 'The marker is gone' },
        { prompt: first.prompt + referenceMarker(revoked), conversationRefIds: [draft, revoked] },
        { prompt: referenceMarker(result.reference), conversationRefIds: [result.reference] },
      ])
        expect((await reader.request('tasks', { body: { ...first, ...change, requestId: randomUUID() } })).status).toBe(403)
      expect(await reader.json('conversation-references')).toEqual({ references: [{ reference: draft, source }] })
      expect(inputs).not.toContain(first.prompt)
      const narrowing = await host.enroll({ scopes: ['view', 'run'], dataScope: 'all' })
      const held = await narrowing.json<{ reference: string }>('conversation-references', { body: { ...add, requestId: randomUUID() } })
      const summary = host.host.bridge.summary.bind(host.host.bridge)
      let narrowed = false
      const changeScope = vi.spyOn(host.host.bridge, 'summary').mockImplementation(async id => {
        if (id === source && !narrowed) {
          narrowed = true
          await owner.json('devices/' + narrowing.id, { method: 'PATCH', body: { dataScope: 'work' } })
        }
        return summary(id)
      })
      try {
        const changed = await narrowing.request('tasks', {
          body: {
            ...first,
            prompt: referenceMarker(held.reference),
            requestId: randomUUID(),
            conversationRefIds: [held.reference],
          },
        })
        expect(narrowed).toBe(true)
        expect(changed.status).toBe(403)
        expect(inputs).not.toContain(referenceMarker(held.reference))
      } finally {
        changeScope.mockRestore()
      }
      const create = () => reader.json<{ sessionId: string }>('tasks', { body: first })
      const [created, repeated] = await Promise.all([create(), create()])
      expect(repeated).toEqual(created)
      const opened = 'tasks/' + created.sessionId
      await expect.poll(async () => (await reader.json<TaskDetail>(opened)).summary.status).toBe('idle')
      const initial = await reader.json<TaskDetail>(opened)
      expect(initial.messages.filter(row => row.role === 'user')).toMatchObject([{ text: first.prompt, origin: 'conversation-reference' }])
      expect(inputs.filter(text => text === first.prompt)).toHaveLength(1)
      expect(outputs.at(-1)).toContain(sourceText)
      expect(await reader.json('conversation-references')).toEqual({ references: [] })
      expect(await reader.json(opened + '/conversation-references')).toEqual({ references: [{ reference: draft, source }] })
      expect((await reader.request('tasks', { body: { ...first, requestId: randomUUID() } })).status).toBe(403)
      expect((await owner.request('tasks', { body: first })).status).toBe(409)
      await reader.json(opened + '/conversation-references', { method: 'DELETE', body: { reference: draft } })
      expect(await create()).toEqual(created)
      expect(await reader.json(opened + '/conversation-references')).toEqual({ references: [] })

      const read = await ask()
      expect(inputs.at(-1)).toBe(referenceMarker(result.reference))
      expect(outputs.at(-1)).toContain(sourceText)
      const call = read.messages.findLast(message => message.role === 'tool')
      expect(call).toMatchObject({ toolName: REFERENCE_TOOL.name, state: 'completed' })
      expect(call?.tool?.decision).toBeUndefined()
      // Unasked, the turn still says what entered it: the Host marked the context before handing the text over.
      expect(read.messages.findLast(message => message.role === 'user')).toMatchObject({ origin: 'conversation-reference' })
      const originalRead = host.host.bridge.conversationText.bind(host.host.bridge)
      let promptReads = 0
      const revised = vi.spyOn(host.host.bridge, 'conversationText').mockImplementation(async (id, selection) => {
        const result = await originalRead(id, selection)
        if (id === target && selection === 'prompt' && ++promptReads === 2)
          result.messages = result.messages.map(message => ({ ...message, text: 'Removed the reference in this same turn.' }))
        return result
      })
      await ask()
      expect(promptReads).toBe(2)
      expect(outputs.at(-1)).not.toContain(sourceText)
      revised.mockRestore()

      const assistant = await owner.json<CustomAgent>('custom-agents', {
        body: { requestId: randomUUID(), name: 'Fixed reader', harnessId: 'standard', mode: 'agent' },
      })
      const fixedChat = await start('Start the fixed chat', assistant.id)
      expect(
        (await owner.request('conversation-references', { body: { ...add, requestId: randomUUID(), source: fixedChat } })).status,
      ).toBe(403)
      const approved = await owner.json<{ reference: string }>(`tasks/${fixedChat}/conversation-references`, {
        body: { ...add, requestId: randomUUID() },
      })
      const marker = referenceMarker(approved.reference)
      const quote = codeContextQuote(marker, 'en')
      await ask(fixedChat, `${marker}\n\n${quote}`)
      expect(outputs.at(-1)).toContain(sourceText)
      const quoted = await ask(fixedChat, `Consider the selected text\n\n${quote}`)
      expect(quoted.messages.findLast(message => message.role === 'tool')).toMatchObject({ toolName: REFERENCE_TOOL.name, state: 'failed' })
      expect(outputs.at(-1)).not.toContain(sourceText)

      await owner.json(`devices/${reader.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
      await ask()
      expect(outputs.at(-1)).not.toContain(sourceText)
    } finally {
      await host.close()
    }
  })
})
