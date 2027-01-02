import { describe, expect, it } from 'vitest'
import { clipOutput } from '../src/mapping.ts'
import { changeFromResult, textContent } from '../src/wires/claude-tools.ts'
import { commandOutput, type CommandOutput } from '../src/wires/codex-output.ts'
import { codexHome, waitFor, type Update } from './helpers/codex-wire.ts'

const KIB = 1024
/** Shaped like a device credential, and built here so the file holds none. */
const TOKEN = ['lmg1', 'x'.repeat(43)].join('.')
/** Numbered lines of `units` characters in all. */
const lines = (units: number) => Array.from({ length: units / 8 }, (_, index) => `${String(index).padStart(7, '0')}\n`).join('')
const print = (whole: string, size: number, each: (shown: string, end: number) => void = () => {}) => {
  let output: CommandOutput | undefined
  for (let end = size; end - size < whole.length; end += size) {
    output = commandOutput(whole.slice(end - size, end), output)
    each(output.shown, Math.min(end, whole.length))
  }
  return output!
}

describe('the output of a command that runs', () => {
  it('goes on past the limit: only longer than before, apart from a cut every 4 KiB', () => {
    const whole = lines(256 * KIB)
    let before = ''
    let rewrites = 0
    print(whole, 1000, (shown, end) => {
      if (!shown.startsWith(before)) rewrites++
      if (end <= 64 * KIB) expect(shown).toBe(whole.slice(0, end))
      expect(shown.endsWith(whole.slice(Math.max(0, end - 40 * KIB), end))).toBe(true)
      before = shown
    })
    expect(rewrites).toBe(48)
    expect(before).toBe(print(whole, 7777).shown)
  })

  it.each([
    ['lines', (at: number) => `${lines(at - (at % 8))}key ${TOKEN} end\n${lines(32 * KIB)}`],
    ['one line without an end', (at: number) => `${'ab,'.repeat(at / 3)} ${TOKEN} ${'cd,'.repeat(30 * KIB)}`],
  ])('hides a credential wherever the pieces and the cuts fall, in %s', (_, text) => {
    for (const at of [30 * KIB, 60 * KIB, 64 * KIB, 70 * KIB]) print(text(at), 997, shown => expect(shown).not.toContain(TOKEN))
  })

  it('keeps no more than its bounds of a line without an end', () => {
    const output = print('word,'.repeat(200 * KIB), 8 * KIB)
    expect(output.open.length).toBeLessThan(90 * KIB)
    expect(output.shown.length).toBeLessThan(66 * KIB)
  })

  it('leaves out the rest of a line that reads as one credential without an end, and goes on with the next line', () => {
    const secret = ['sk', 'x'.repeat(200 * KIB)].join('-')
    const output = print(`before\nkey ${secret}\nafter\n`, 997, shown => expect(shown).not.toContain('x'.repeat(40)))
    expect(output.shown).toBe('before\nkey [redacted]…\nafter\n')
    expect(print(`key ${secret}`, 8 * KIB).open).toBe('')
  })
})

describe('output as the direct wires report it', () => {
  it('shows the end of a long command while it runs, and both ends of its result', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await codex.choose('mode', 'agent-full-access')
    const turn = codex.prompt('hold')
    await waitFor(async () => expect((await home.log()).some(entry => entry.event === 'command-started')).toBe(true))
    const id = 'long'
    codex.report('item/started', { item: { type: 'commandExecution', id, command: 'x', status: 'inProgress' } })
    const shown = () => (codex.of('tool_call_update').at(-1)!.content as Array<{ content: { text: string } }>)[0]!.content.text
    const whole = lines(96 * KIB)
    for (let end = 0; end < whole.length; end += 8 * KIB)
      codex.report('item/commandExecution/outputDelta', { itemId: id, delta: whole.slice(end, end + 8 * KIB) })
    expect(shown().startsWith(whole.slice(0, 16 * KIB))).toBe(true)
    expect(shown().endsWith(whole.slice(-40 * KIB))).toBe(true)
    codex.report('item/completed', {
      item: { type: 'commandExecution', id, command: 'x', status: 'completed', exitCode: 0, aggregatedOutput: whole },
    })
    expect(shown()).toBe(`${whole.slice(0, 16 * KIB)}\n…（中间省略 ${32 * KIB} 个字符）…\n${whole.slice(-48 * KIB)}`)
    codex.cancel()
    await turn
  })

  it('shows what the model types into a command under its output while it runs, and only the output once it ended', async () => {
    const other: string[] = []
    const updates: Update[] = []
    const home = await codexHome()
    const codex = await home.start(
      {},
      {
        notification: (method, params) =>
          void (method === 'session/update' ? updates.push((params as { update: Update }).update) : other.push(method)),
      },
    )
    await codex.open()
    await codex.choose('mode', 'agent-full-access')
    const turn = codex.prompt('hold')
    await waitFor(async () => expect((await home.log()).some(entry => entry.event === 'command-started')).toBe(true))
    const rows = () => updates.filter(update => update.sessionUpdate === 'tool_call_update')
    const shown = () => (rows().at(-1)!.content as Array<{ content: { text: string } }>)[0]!.content.text
    const type = (stdin: unknown, itemId: unknown = 'ask') =>
      codex.report('item/commandExecution/terminalInteraction', { itemId, processId: '7', stdin })
    const before = rows().length
    type('too early')
    codex.report('item/started', { item: { type: 'commandExecution', id: 'ask', command: 'x', status: 'inProgress' } })
    // A write of nothing only waits; another item, or one that cannot be read, is no row's.
    for (const args of [[''], [7], ['y\n', 'other'], ['y\n', 7]]) type(...(args as [unknown, unknown]))
    expect(rows()).toHaveLength(before)
    codex.report('item/commandExecution/outputDelta', { itemId: 'ask', delta: 'Name? me\r\n' })
    type('me\n')
    expect(shown()).toBe('Name? me\r\n输入：me')
    codex.report('item/commandExecution/outputDelta', { itemId: 'ask', delta: 'Key? ' })
    type(`${TOKEN}\r`)
    type('\n')
    type('\u0003')
    expect(shown()).toBe('Name? me\r\nKey? \n输入：me\n输入：[redacted]\n输入：⏎\n输入：^C')
    type('z'.repeat(4 * KIB))
    expect(shown().length).toBeLessThan(KIB)
    for (let index = 0; index < 20; index++) type(`${index}\n`)
    expect(shown().split('\n').slice(2)).toEqual(Array.from({ length: 10 }, (_, index) => `输入：${index + 10}`))
    codex.report('item/completed', {
      item: { type: 'commandExecution', id: 'ask', command: 'x', status: 'completed', exitCode: 0, aggregatedOutput: '' },
    })
    expect(shown()).toBe('Name? me\r\nKey? ')
    const ended = rows().length
    type('late\n')
    expect(rows()).toHaveLength(ended)
    expect(other).toEqual([])
    codex.cancel()
    await turn
  })

  it.each(['', 'Go on? '])('counts what it leaves out of a long output once, with what was typed under it (%j)', async end => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await codex.choose('mode', 'agent-full-access')
    const turn = codex.prompt('hold')
    await waitFor(async () => expect((await home.log()).some(entry => entry.event === 'command-started')).toBe(true))
    codex.report('item/started', { item: { type: 'commandExecution', id: 'ask', command: 'x', status: 'inProgress' } })
    const whole = `${lines(96 * KIB)}${end}`
    codex.report('item/commandExecution/outputDelta', { itemId: 'ask', delta: whole })
    const typed = Array.from({ length: 10 }, (_, index) => `${index}`.repeat(400))
    for (const text of typed)
      codex.report('item/commandExecution/terminalInteraction', { itemId: 'ask', processId: '7', stdin: `${text}\n` })
    const all = `${whole}${end && '\n'}${typed.map(text => `输入：${text}`).join('\n')}`
    const shown = (codex.of('tool_call_update').at(-1)!.content as Array<{ content: { text: string } }>)[0]!.content.text
    // As the row's detail clips it once more.
    expect(clipOutput(shown, true)).toBe(shown)
    const [, head, left, tail] = /^([^]*)\n…（中间省略 (\d+) 个字符）…\n([^]*)$/u.exec(shown)!
    expect([all.startsWith(head!), all.endsWith(tail!), head!.length + Number(left) + tail!.length]).toEqual([true, true, all.length])
    codex.cancel()
    await turn
  })

  it('cuts no credential in two where the model types while it is printed', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await codex.choose('mode', 'agent-full-access')
    const turn = codex.prompt('hold')
    await waitFor(async () => expect((await home.log()).some(entry => entry.event === 'command-started')).toBe(true))
    codex.report('item/started', { item: { type: 'commandExecution', id: 'ask', command: 'x', status: 'inProgress' } })
    codex.report('item/commandExecution/outputDelta', { itemId: 'ask', delta: TOKEN.slice(0, 20) })
    codex.report('item/commandExecution/terminalInteraction', { itemId: 'ask', processId: '7', stdin: 'y\n' })
    codex.report('item/commandExecution/outputDelta', { itemId: 'ask', delta: `${TOKEN.slice(20)}\n` })
    expect(codex.of('tool_call_update').at(-1)!.content).toEqual([
      { type: 'content', content: { type: 'text', text: '[redacted]\n输入：y' } },
    ])
    codex.cancel()
    await turn
  })

  it('keeps both ends of what Claude’s tools print, and leaves a diff whole for what shortens it', () => {
    const whole = lines(96 * KIB)
    expect(textContent(whole).content.text.endsWith(whole.slice(-48 * KIB))).toBe(true)
    const change = { type: 'update', filePath: '/work/a', structuredPatch: [], originalFile: whole, content: `${whole}new` }
    expect(changeFromResult(change)!.content).toEqual([{ type: 'diff', path: '/work/a', oldText: whole, newText: `${whole}new` }])
  })
})
