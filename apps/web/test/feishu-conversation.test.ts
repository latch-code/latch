import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, Message, PluginReplyView, TaskDetail } from '@latch-code/protocol'
import { FeishuConversationTurn, feishuAnswerAnchor } from '../src/agents/FeishuConversationTurn.tsx'
import { useTranscriptSourceReply } from '../src/agents/useAgentData.ts'
import { Transcript } from '../src/components/Transcript.tsx'

vi.mock('../src/agents/useAgentData.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/agents/useAgentData.ts')>()),
  useTranscriptSourceReply: vi.fn(),
}))

const device: AppSnapshot['device'] = {
  id: 'reader',
  name: 'Reader',
  status: 'active',
  listener: 'loopback-tcp',
  scopes: ['view'],
  dataScope: 'all',
  fingerprint: 'fixture',
  createdAt: '',
  lastSeenAt: '',
  credentialExpiresAt: '',
  renewAfter: '',
  pairedBy: { method: 'lpc' },
  current: true,
}
const source: PluginReplyView = {
  id: 'reply',
  sessionId: 'topic',
  turnRequestId: 'input',
  pluginId: 'lark',
  account: 'fixture bot',
  destination: 'fixture destination',
  message: 'Short excerpt',
  chat: { kind: 'group', title: 'Workshop', sender: 'Guest', body: 'Which chapter should we read?' },
  revision: 4,
  status: 'sent',
  text: 'The third chapter.',
  expiresAt: '',
}
const proposal: Message = { id: 'answer', role: 'assistant', text: '```latch-reply\nThe first chapter.\n```', codexPhase: 'final_answer' }

function transcript(row: PluginReplyView, read: ReturnType<typeof useTranscriptSourceReply>['read'], answer = proposal) {
  vi.mocked(useTranscriptSourceReply).mockReturnValue({ read, reload: vi.fn() })
  const detail: TaskDetail = {
    summary: { id: row.sessionId, title: 'Topic', harnessId: 'standard', status: 'idle', updatedAt: '' },
    messages: [{ id: 'incoming', role: 'user', text: 'Full internal event envelope', requestId: row.turnRequestId }, answer],
    approvals: [],
    liveText: '',
    cursor: 1,
  }
  return renderToStaticMarkup(
    createElement(Transcript, {
      detail,
      approvals: [],
      harnessName: 'Agent',
      wrapSourceTurn: (_turn, children) => createElement(FeishuConversationTurn, { row, device, open: () => {} }, children),
    }),
  )
}

describe('Feishu messages in an agent conversation', () => {
  it('shows the source and the actual edited reply once, with the timeline anchor and delivery status', () => {
    const html = transcript(source, { state: 'ready', value: { reply: source } })
    expect(html).toContain('>飞书群<')
    expect(html).toContain('Workshop')
    expect(html).toContain('Guest')
    expect(html).toContain('Which chapter should we read?')
    expect(html).toContain('已发送到飞书')
    expect(html.match(/The third chapter\./gu)).toHaveLength(1)
    expect(html).toContain('class="source-chat-outgoing" data-message-id="answer"')
    expect(html).not.toContain('Full internal event envelope')
    expect(html).not.toContain('latch-reply')
    expect(html).not.toContain('fixture destination')
  })

  it('renders the confirmed Markdown, and replaces a fenced-code proposal when the draft was edited', () => {
    const row: PluginReplyView = { ...source, format: 'markdown', receipt: 'receipt', text: '1. **Edited answer**\n2. Next item' }
    const answer: Message = { ...proposal, text: ['````latch-reply', '```ts', 'const hidden = 1', '```', '````'].join('\n') }
    const html = transcript(row, { state: 'ready', value: { reply: row } }, answer)
    expect(html).toContain('<ol>')
    expect(html.match(/<strong>Edited answer<\/strong>/gu)).toHaveLength(1)
    expect(html).not.toContain('**Edited answer**')
    expect(html).not.toContain('const hidden')
    expect(html).not.toContain('latch-reply')
  })

  it.each(['old', 'text', 'draft', 'unknown', 'missing receipt'] as const)('keeps %s delivery text literal', kind => {
    const row: PluginReplyView = {
      ...source,
      text: '**literal**',
      ...(kind !== 'missing receipt' ? { receipt: 'receipt' } : {}),
      ...(kind !== 'old' ? { format: kind === 'text' ? 'text' : 'markdown' } : {}),
      status: kind === 'draft' || kind === 'unknown' ? kind : 'sent',
    }
    const html = transcript(row, { state: 'ready', value: { reply: row } })
    expect(html).toContain('**literal**')
    expect(html).not.toContain('<strong>literal</strong>')
  })

  it('draws received Markdown as passive text, code and ordinary web links', () => {
    const text = [
      '**Format** [Docs](https://example.test/guide) [Local](./notes.md) [Scheme](javascript:alert) [Credentials](https://user@example.test/private)',
      '![Private image](project.png) ![External image](https://example.test/secret.png)',
      '<iframe src="https://example.test/frame"></iframe>',
      '```bash',
      'echo hello',
      '```',
    ].join('\n\n')
    const row: PluginReplyView = { ...source, format: 'markdown', receipt: 'receipt', text }
    const html = transcript(row, { state: 'ready', value: { reply: row } })
    const body = html.slice(html.indexOf('class="source-chat-outgoing"'), html.indexOf('class="source-chat-delivery"'))
    expect(body).toContain('<strong>Format</strong>')
    expect(body).toContain('href="https://example.test/guide"')
    expect(body).toContain('noopener noreferrer')
    expect(body).not.toContain('user@example.test')
    expect(body).toContain('Private image')
    expect(body).toContain('External image')
    expect(body).toContain('echo hello')
    expect(body).not.toMatch(/<img|<iframe|<button|href="(?:javascript:|\.\/)|file-chip|type="submit"/u)
  })

  it('keeps character references visible when Markdown decoding would hide or reorder words', () => {
    const text = '**chapter&#x202e;123**'
    const row: PluginReplyView = { ...source, format: 'markdown', receipt: 'receipt', text }
    const html = transcript(row, { state: 'ready', value: { reply: row } })
    expect(html).toContain('**chapter&amp;#x202e;123**')
    expect(html).not.toContain('\u202e')
  })

  it('shows the sender’s own words even when they start with a Latch change-note prefix', () => {
    const chat = { ...source.chat!, body: '[Latch] Book club update' }
    const row = { ...source, chat }
    const html = transcript(row, { state: 'ready', value: { reply: row } })
    expect(html).toContain(chat.body)
    expect(html).not.toContain('message-change-note')
  })

  it.each([
    ['sending', '正在发送到飞书'],
    ['unknown', '飞书发送结果未知'],
    ['draft', '待审阅'],
    ['unavailable', '无法发送到飞书'],
  ] as const)('shows Host status %s independently of the assistant’s final words', (status, label) => {
    const row = { ...source, status }
    const html = transcript(row, { state: 'ready', value: { reply: row } })
    expect(html).toContain(label)
    expect(html).not.toContain('已发送到飞书')
  })

  it('keeps raw input reachable for old rows, failed reads and truncated previews', () => {
    const { chat: _chat, ...legacy } = source
    for (const reply of [legacy, { ...source, chat: { ...source.chat!, truncated: true as const } }]) {
      const html = transcript(reply, { state: 'ready', value: { reply } })
      expect(html).toContain('原消息摘要')
      expect(html).toContain('查看原始输入')
    }
    const failed = transcript(source, { state: 'failed', message: 'offline' })
    expect(failed).toContain('重新读取来信')
    expect(failed).toContain('查看原始输入')
    expect(failed).not.toContain('class="source-chat-outgoing"')
    expect(failed).not.toMatch(/Full internal event envelope|latch-reply/u)
  })

  it('only offers retry when the bound source is missing, without presenting the transport message or draft', () => {
    const missing = transcript(source, { state: 'missing' })
    expect(missing).toContain('重新读取来信')
    expect(missing).not.toMatch(/查看原始输入|Agent 工作记录|Full internal event envelope|latch-reply/u)
  })

  it('never labels stale or mismatched bodies as delivered', () => {
    for (const reply of [
      { ...source, revision: 3, text: 'Old unapproved draft.' },
      { ...source, turnRequestId: 'other', text: 'Other conversation!' },
      { ...source, sessionId: 'other', text: 'Other conversation!' },
      { ...source, pluginId: 'another', text: 'Other conversation!' },
    ]) {
      const html = transcript(source, { state: 'ready', value: { reply } })
      expect(html).not.toContain('class="source-chat-outgoing"')
      expect(html).not.toContain(reply.text)
      expect(html).toContain('Agent 工作记录')
    }
  })

  it('keeps commentary and incomplete or unrelated answers separate from the recorded delivery', () => {
    for (const answer of [
      { ...proposal, codexPhase: 'commentary' as const },
      { ...proposal, interrupted: true as const },
      { ...proposal, text: 'A local note' },
    ]) {
      expect(feishuAnswerAnchor([answer], source.text)).toBeUndefined()
    }
    expect(feishuAnswerAnchor([proposal], undefined)).toBeUndefined()
  })
})
