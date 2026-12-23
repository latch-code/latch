// The fake ACP agent (packages/testkit/fixtures/fake-acp-agent.mjs, whose path is the first argument) with one more turn:
// a prompt that names `perf-stream <chunks> <tools>` streams that many text chunks, evenly broken by that many tool calls
// with output. Everything else goes to the fake agent, line by line, so a session is created and loaded as in any test.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

/** Between two chunks, and between two parts of a tool's output. */
const PACE_MS = 10
const TOOL_OUTPUT_BYTES = 32 * 1024
const SENTENCE = 'The fixture reads the next section and notes what changed. '
const OUTPUT_LINE = 'src/fixture/section.ts: 42 checks ran, 42 passed, 0 skipped\n'

const agent = spawn(process.execPath, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] })
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const text = value => ({ type: 'content', content: { type: 'text', text: value } })

async function streamTurn(sessionId, chunks, tools) {
  const update = value => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } })
  const every = Math.ceil(chunks / (tools + 1))
  const output = OUTPUT_LINE.repeat(Math.ceil(TOOL_OUTPUT_BYTES / OUTPUT_LINE.length))
  let tool = 0
  for (let index = 0; index < chunks; index++) {
    // `run.ts` checks that the session ends with these last words.
    const value = index === chunks - 1 ? 'perf-stream finished.' : `${index}. ${SENTENCE}`
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
    await delay(PACE_MS)
    if ((index + 1) % every !== 0 || tool === tools) continue
    const toolCallId = `perf_call_${tool++}`
    const command = `pnpm check section-${tool}`
    update({ sessionUpdate: 'tool_call', toolCallId, title: command, kind: 'execute', status: 'in_progress', rawInput: { command } })
    for (const part of [0.25, 0.5, 1]) {
      await delay(PACE_MS)
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: part === 1 ? 'completed' : 'in_progress',
        content: [text(output.slice(0, output.length * part))],
      })
    }
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  const prompt = message.method === 'session/prompt' ? message.params.prompt.map(block => block.text ?? '').join('\n') : ''
  const [, chunks, tools] = /\bperf-stream (\d+) (\d+)\b/u.exec(prompt) ?? []
  if (chunks === undefined) agent.stdin.write(`${line}\n`)
  else
    void streamTurn(message.params.sessionId, Number(chunks), Number(tools)).then(() =>
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }),
    )
})
process.stdin.on('end', () => agent.stdin.end())
createInterface({ input: agent.stdout }).on('line', line => process.stdout.write(`${line}\n`))
agent.on('close', code => process.exit(code ?? 1))
process.on('SIGTERM', () => agent.kill('SIGTERM'))
