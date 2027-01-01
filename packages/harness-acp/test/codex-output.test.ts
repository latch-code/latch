import { describe, expect, it } from 'vitest'
import { changeFromResult, textContent } from '../src/wires/claude-tools.ts'
import { commandOutput, type CommandOutput } from '../src/wires/codex-output.ts'
import { codexHome, waitFor } from './helpers/codex-wire.ts'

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

  it('keeps both ends of what Claude’s tools print, and leaves a diff whole for what shortens it', () => {
    const whole = lines(96 * KIB)
    expect(textContent(whole).content.text.endsWith(whole.slice(-48 * KIB))).toBe(true)
    const change = { type: 'update', filePath: '/work/a', structuredPatch: [], originalFile: whole, content: `${whole}new` }
    expect(changeFromResult(change)!.content).toEqual([{ type: 'diff', path: '/work/a', oldText: whole, newText: `${whole}new` }])
  })
})
