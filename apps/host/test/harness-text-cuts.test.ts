import { expect, it } from 'vitest'
import type { AgentRoomMessage } from '@latch-code/protocol'
import { buildRoomTurnPrompt, cleanRoomReply, formatRemoteHandoffPrompt, formatRemoteRoomPrompt } from '../src/agent-rooms.ts'
import { projectGuide, projectLedger } from '../src/project-brief.ts'
import type { ActiveProject } from '../src/project-coordinators.ts'
import type { WorkItemRecord } from '../src/work-items.ts'

// Half an emoji, written as JSON, is an escape that a strict reader refuses, and with it the whole message. Of these,
// one is cut inside an emoji wherever the cut falls, counted from the start or from the end.
const texts = ['😀'.repeat(8_000), `a${'😀'.repeat(8_000)}`, `${'😀'.repeat(8_000)}a`]

it.each(texts)('never cuts an emoji in half in what a room or a project says to a Harness', text => {
  const message = { id: 'rmsg_1', author: { kind: 'person' }, text } as AgentRoomMessage
  const room = { title: '联调房', relayLimit: 6, consecutiveBotTurns: 0 }
  const recipient = { agentId: 'agt_1', name: '推荐官', harnessLabel: 'Latch', isSelf: true }
  const replyTo = { speaker: '用户', text }
  const agentNames = new Map<string, string>()
  const remote = { roomTitle: '联调房', recipientName: '推荐官', memberNames: [], agentNames, replyTo }
  const project = { projectId: 'p1', goal: '', memories: [{ text }] } as unknown as ActiveProject
  const item = { id: 'itm_1', title: text, sessionIds: [], projectId: 'p1' } as unknown as WorkItemRecord
  const said = {
    room: buildRoomTurnPrompt({ room, recipient, roster: [recipient], recentMessages: [message], agentNames, replyTo, isRelay: false }),
    remote: formatRemoteRoomPrompt({ ...remote, recentMessages: [message], latestText: '继续' }),
    remoteAlone: formatRemoteRoomPrompt({ ...remote, recentMessages: [], latestText: text }),
    handoff: formatRemoteHandoffPrompt({ roomTitle: '联调房', speakerName: '推荐官', text }),
    reply: cleanRoomReply(text),
    ledger: projectLedger('p1', [], [item], new Set(), () => false),
    guide: projectGuide(project, '', ''),
  }
  for (const [name, words] of Object.entries(said)) {
    expect(words, name).toContain('😀')
    // It throws on half a pair.
    expect.soft(() => encodeURIComponent(words), name).not.toThrow()
  }
})
