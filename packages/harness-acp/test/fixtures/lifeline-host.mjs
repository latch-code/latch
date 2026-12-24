// Stands in for a Host in `lifeline.test.ts`: starts the program on its command line as an agent, with this process's
// environment, and says the agent's pid. Then the test kills it, or tells it `<stop|kill> <grace ms>` to end the agent
// as a Host does, and it says how the agent ended.
import { createInterface } from 'node:readline'
import { AgentProcess } from '../../src/wires/process.ts'

const [command, ...args] = process.argv.slice(2)
const agent = AgentProcess.spawn(
  { command, args, cwd: process.cwd(), env: process.env, maxLineBytes: 1 << 20, redact: text => text },
  { record() {}, closed() {} },
)
console.log(JSON.stringify({ agent: agent.pid }))
createInterface({ input: process.stdin }).on('line', async line => {
  const [reason, grace] = line.split(' ')
  console.log(JSON.stringify({ exit: await agent.stop(reason, Number(grace)) }))
})
