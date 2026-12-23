// A tiny model service for plugin-services.test.ts: `/healthz`, `/info`, `/v1/models` and `/v1/chat/completions` (a
// fixed reply), behind the token read from the file `--token-file` names. `--greeting crash` exits at once with 3, `signin` with 4, `hang` never
// becomes healthy, `fade` stops answering health checks after the first. It keeps a grandchild in its process group so a test can see the whole group go;
// with `stubborn` that one ignores SIGTERM. `/fork` answers what a `fork` with no options of its own says over its channel.
import { fork, spawn } from 'node:child_process'
import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const arg = name => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : undefined
}
if (process.send) {
  process.send({ execArgv: process.execArgv })
  process.disconnect()
  process.exit(0)
}
const port = Number(arg('port'))
const tokenFile = arg('token-file')
const greeting = arg('greeting')
const token = readFileSync(tokenFile, 'utf8')
appendFileSync(join(process.env.HOME, 'starts.log'), `${process.pid} ${greeting}\n`)
console.log(`starting with token ${token}`)
console.error(`greeting ${greeting}`)
if (greeting === 'crash') process.exit(3)
if (greeting === 'signin') process.exit(4)
const stubborn = greeting === 'stubborn' ? `process.on('SIGTERM', () => {});` : ''
const child = spawn(process.execPath, ['-e', `${stubborn}setInterval(() => {}, 1000)`], { stdio: 'ignore' })

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
let checks = 0
createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  if (path === '/healthz') {
    const ok = greeting !== 'hang' && !(greeting === 'fade' && ++checks > 1)
    return send(res, ok ? 200 : 503, { ok })
  }
  if (path === '/fork') return void fork(process.argv[1]).once('message', message => send(res, 200, message))
  if (path === '/info')
    return send(res, 200, {
      pid: process.pid,
      child: child.pid,
      greeting,
      cwd: process.cwd(),
      home: process.env.HOME,
      mode: process.env.GATEWAY_MODE,
      tokenFile,
      tokenFileMode: statSync(tokenFile).mode & 0o777,
      env: Object.keys(process.env).toSorted(),
      path: process.env.PATH,
      execArgv: process.execArgv,
    })
  if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: { message: 'bad token' } })
  if (path === '/v1/models') return send(res, 200, { object: 'list', data: [{ id: 'fixture-model', object: 'model' }] })
  if (path === '/v1/chat/completions' && req.method === 'POST') {
    let text = ''
    req.on('data', chunk => (text += chunk))
    req.on('end', () => {
      const body = JSON.parse(text)
      const reply = `${greeting} from the plugin service`
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      if (!body.stream)
        return send(res, 200, {
          id: 'chatcmpl-fixture',
          object: 'chat.completion',
          created: 1_794_700_000,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          usage,
        })
      const chunk = (delta, finish = null) => ({
        id: 'chatcmpl-fixture',
        object: 'chat.completion.chunk',
        created: 1_794_700_000,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const data of [chunk({ role: 'assistant', content: '' }), chunk({ content: reply }), { ...chunk({}, 'stop'), usage }])
        res.write(`data: ${JSON.stringify(data)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
    return
  }
  send(res, 404, { error: { message: 'no such endpoint' } })
}).listen(port, '127.0.0.1')
