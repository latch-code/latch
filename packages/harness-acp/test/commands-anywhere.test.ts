import { expect, it } from 'vitest'
import { withHarnessPromptSource } from '../src/prompt-source.ts'
import { withoutCommands } from '../src/runtime/commands-anywhere.ts'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

const names = new Set(['goal', 'grill-me'])
const hidden = (name: string) => `/\u200b${name}`

it('hides a known command that stands alone, and changes nothing else', () => {
  expect(withoutCommands('/goal\n> said /grill-me twice: /goal /goal\u3000', names)).toBe(
    `${hidden('goal')}\n> said ${hidden('grill-me')} twice: ${hidden('goal')} ${hidden('goal')}\u3000`,
  )
  for (const text of ['/usr/goal /goal/x a/goal', 'https://x.test/goal', '`/goal` (/goal) /goal, /goal。', '/foo /GOAL', 'goal', ''])
    expect(withoutCommands(text, names)).toBe(text)
})

it('reaches what Latch adds to a prompt of Antigravity’s, never the person’s words, and no other Harness', async () => {
  for (const [presetId, modes, shown] of [
    ['antigravity', 'default,accept-edits,auto,plan', hidden('goal')],
    ['qwen', 'plan,default,auto-edit,auto,yolo', '/goal'],
  ] as const) {
    const env = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: modes, FAKE_ACP_INITIAL_MODE: 'default' }
    const fixture = await fakeAgent(env, {}, { presetId })
    const bridge = await fixture.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: fixture.workspace })
    const agentContext = {
      instructions: '',
      revision: 'r',
      brief: { segments: [{ source: 'latch' as const, text: 'brief /goal' }] },
      note: { key: 'n', segments: [{ source: 'latch' as const, text: 'note /goal' }] },
    }
    const base = { cwd: fixture.workspace, expectedLaunchHash: launchHash, agentContext }
    const { sessionId } = await bridge.createTask({ ...base, prompt: '', requestId: 'seeded', seed: 'record /goal\n\n' })
    const text = 'mine: /goal'
    await withHarnessPromptSource({ method: 'prompt', sessionId, requestId: 'mine', text }, () =>
      bridge.prompt(sessionId, `undone /goal\n\n${text}`, 'mine', { turnGuide: 'guide /goal' }),
    )
    await settled(bridge, sessionId)
    const sent = (await fixture.log()).find(entry => entry.event === 'prompt-blocks')
    expect((sent!.blocks as Array<{ text: string }>).map(block => block.text)).toEqual([
      `brief ${shown}`,
      `note ${shown}`,
      `record ${shown}\n\nundone ${shown}\n\nmine: /goal`,
      `\n\nguide ${shown}`,
    ])
  }
})
