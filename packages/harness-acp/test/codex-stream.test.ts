import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { MESSAGE_REPLACED_UPDATE } from '../src/protocol.ts'
import { setCodexStopLimits } from '../src/wires/codex.ts'
import { groupsSince } from '../src/wires/process.ts'
import { codexHome, waitFor } from './helpers/codex-wire.ts'

afterEach(() => setCodexStopLimits(undefined))

/** A session whose turn runs until it is stopped. */
async function working() {
  const home = await codexHome()
  let exits = 0
  const codex = await home.start({}, { exit: () => void exits++ })
  await codex.open()
  const turn = codex.prompt('sleep')
  const native = () => (codex.wire as unknown as { turn?: { id?: string } }).turn?.id
  await waitFor(() => expect(native()).toBeTruthy())
  const turnId = native()!
  return { home, codex, turn, turnId, exits: () => exits }
}

describe('when the connection to the model is lost', () => {
  const lost = { willRetry: true, error: { message: 'Reconnecting... 1/5' } }

  it('takes back what it was writing once Codex writes it anew, and nothing that was whole', async () => {
    const { codex, turn, turnId } = await working()
    const said = (type: string, id: string, text: string) =>
      codex.report('item/completed', { turnId, item: { type, id, text, summary: [text] } })
    codex.report('item/reasoning/summaryTextDelta', { turnId, itemId: 'whole-thought', delta: 'whole' })
    said('reasoning', 'whole-thought', 'whole')
    codex.report('item/reasoning/summaryTextDelta', { turnId, itemId: 'half-thought', delta: 'ha' })
    codex.report('item/agentMessage/delta', { turnId, itemId: 'half', delta: 'ha' })
    codex.report('item/plan/delta', { turnId, itemId: 'half-plan', delta: 'ha' })
    codex.report('error', { turnId, ...lost })
    expect(codex.of(MESSAGE_REPLACED_UPDATE)).toEqual([])
    codex.report('item/agentMessage/delta', { turnId, itemId: 'anew', delta: 'half' })
    codex.report('item/agentMessage/delta', { turnId, itemId: 'anew', delta: ' and half' })
    expect(codex.of(MESSAGE_REPLACED_UPDATE)).toMatchObject([{ messageId: 'half', text: '' }])
    // One that comes whole, with nothing streamed, takes its place as well.
    said('reasoning', 'thought-anew', 'half')
    said('plan', 'plan-anew', 'plan')
    expect(codex.of(MESSAGE_REPLACED_UPDATE).slice(1)).toMatchObject([
      { messageId: 'half-thought', thought: '' },
      { messageId: 'half-plan', text: '' },
    ])
    await codex.cancel()
    await turn
    expect(codex.lines()).not.toContain('有一段回复没有写完')
  })

  it('leaves a reply that is not written anew, and says it is not whole', async () => {
    const { codex, turn, turnId } = await working()
    codex.report('item/agentMessage/delta', { turnId, itemId: 'half', delta: 'ha' })
    codex.report('error', { turnId, ...lost })
    codex.report('turn/completed', { turn: { id: turnId, status: 'completed' } })
    await turn
    expect(codex.of(MESSAGE_REPLACED_UPDATE)).toEqual([])
    expect(codex.lines()).toContain('有一段回复没有写完')
  })
})

describe('a turn whose end Codex never reports', () => {
  it('ends as its record says', async () => {
    setCodexStopLimits({ idleMs: 50 })
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('lost-end')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(await home.sent('thread/read')).toHaveLength(1)
    await expect(codex.prompt('echo after')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(await home.sent('thread/read')).toHaveLength(1)
  })

  it('goes on while its record says nothing of an end, and is not asked about once the thread works again', async () => {
    setCodexStopLimits({ idleMs: 50 })
    const { home, codex, turn } = await working()
    codex.report('thread/status/changed', { status: { type: 'idle' } })
    codex.report('thread/status/changed', { status: { type: 'active', activeFlags: [] } })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(await home.sent('thread/read')).toHaveLength(0)
    codex.report('thread/status/changed', { status: { type: 'idle' } })
    await waitFor(async () => expect(await home.sent('thread/read')).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((codex.wire as unknown as { turn?: object }).turn).toBeTruthy()
    await codex.cancel()
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
  })
})

describe('a stop over a command that never ran', () => {
  const begun = { type: 'commandExecution', id: 'phantom', command: 'true', cwd: '/', status: 'inProgress' }

  it('does not wait for it, and keeps the process', async () => {
    setCodexStopLimits({ commandMs: 100 })
    const { home, codex, turn, turnId, exits } = await working()
    codex.report('item/started', { turnId, item: begun })
    await codex.cancel()
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(await home.sent('thread/backgroundTerminals/list')).toHaveLength(2)
    expect(exits()).toBe(0)
    await expect(codex.prompt('echo after')).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('finds what began in a group of its own since the turn', async () => {
    const began = Date.now()
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    onTestFinished(() => void child.kill('SIGKILL'))
    expect(await groupsSince(process.pid, began)).toContain(child.pid)
    expect(await groupsSince(process.pid, began + 60_000)).not.toContain(child.pid)
  })
})
