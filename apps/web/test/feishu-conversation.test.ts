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
    expect(html).toContain('飞书群聊')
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
      expect(html).toContain('助手工作记录')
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
