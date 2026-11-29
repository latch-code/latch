import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findCommand, runCommand, serveHealth, startLoopbackRelay } from '@latch-code/sdk/node'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function scratch(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'latch-sdk-node-')))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}
async function script(directory: string, name: string, body: string): Promise<string> {
  const path = join(directory, name)
  await writeFile(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
  return path
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(process.platform === 'win32')('findCommand and runCommand', () => {
  it('finds an executable regular file on PATH by name only', async () => {
    const [first, second] = [await scratch(), await scratch()]
    await mkdir(join(first, 'tool'))
    await writeFile(join(first, 'plain'), 'not executable')
    const tool = await script(second, 'tool', 'true')
    await script(second, 'plain', 'true')
    const path = [first, 'relative/dir', second].join(delimiter)
    expect(findCommand('tool', { path })).toBe(tool)
    expect(findCommand('plain', { path })).toBe(join(second, 'plain'))
    for (const name of ['missing', `${second}/tool`, '../tool', 'a\\b', '', '..']) expect(findCommand(name, { path })).toBeUndefined()
  })

  it('runs without a shell, passes input, caps output and reports the exit', async () => {
    const directory = await scratch()
    const echo = await script(directory, 'echo-args', 'printf "%s|" "$@"; cat; echo oops >&2; exit 3')
    const result = await runCommand(echo, ['$HOME', '; rm -rf /', '*'], { timeoutMs: 5000, input: 'from stdin' })
    expect(result).toEqual({
      code: 3,
      signal: null,
      stdout: '$HOME|; rm -rf /|*|from stdin',
      stderr: 'oops\n',
      timedOut: false,
      truncated: false,
    })
    const loud = await script(directory, 'loud', 'head -c 5000 /dev/zero')
    const capped = await runCommand(loud, [], { timeoutMs: 5000, maxOutputBytes: 100 })
    expect([capped.stdout.length, capped.truncated]).toEqual([100, true])
    await expect(runCommand('loud', [], { timeoutMs: 1000 })).rejects.toThrow('绝对路径')
    await expect(runCommand(join(directory, 'missing'), [], { timeoutMs: 1000 })).rejects.toThrow()
  })

  it('kills the whole process group on timeout', async () => {
    const directory = await scratch()
    const pidFile = join(directory, 'child.pid')
    const parent = await script(directory, 'parent', `sleep 30 & echo $! > "${pidFile}"; wait`)
    const started = Date.now()
    const result = await runCommand(parent, [], { timeoutMs: 1500 })
    expect(result.timedOut).toBe(true)
    expect(result.signal).toBe('SIGKILL')
    expect(Date.now() - started).toBeLessThan(5000)
    const child = Number((await readFile(pidFile, 'utf8')).trim())
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(alive(child)).toBe(false)
  })
})

async function upstream(handler: (headers: IncomingHttpHeaders, url: string, res: ServerResponse) => void): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume()
    handler(req.headers, req.url ?? '', res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(
    () =>
      new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('startLoopbackRelay', () => {
  it('binds 127.0.0.1, requires the token and strips it before forwarding', async () => {
    const seen: IncomingHttpHeaders[] = []
    const origin = await upstream((headers, url, res) => {
      seen.push(headers)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url }))
    })
    const relay = await startLoopbackRelay({ port: 0, upstream: `${origin}/api`, token: 'example-relay-token' })
    cleanup.push(() => relay.close())
    expect(relay.url).toBe(`http://127.0.0.1:${relay.port}`)
    // Not on another address of this computer: IPv6 loopback is refused.
    await expect(fetch(`http://[::1]:${relay.port}/`)).rejects.toThrow()

    expect((await fetch(`${relay.url}/v1/models`)).status).toBe(401)
    expect((await fetch(`${relay.url}/v1/models`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    expect((await fetch(`${relay.url}/v1/models`, { headers: { 'x-api-key': 'example-relay-tokenx' } })).status).toBe(401)
    expect(seen).toEqual([])

    const bearer = await fetch(`${relay.url}/v1/models?x=1`, {
      headers: { authorization: 'Bearer example-relay-token', 'x-trace': 'kept' },
    })
    expect(await bearer.json()).toEqual({ url: '/api/v1/models?x=1' })
    const key = await fetch(`${relay.url}/v1/models`, { headers: { 'x-api-key': 'example-relay-token' } })
    expect(key.status).toBe(200)
    expect(seen).toHaveLength(2)
    for (const headers of seen) {
      expect(headers.authorization).toBeUndefined()
      expect(headers['x-api-key']).toBeUndefined()
      expect(headers.host).toBe(new URL(origin).host)
    }
    expect(seen[0]!['x-trace']).toBe('kept')
  })

  it('streams server-sent events as they come, without a token when none is set', async () => {
    let next: (() => void) | undefined
    const origin = await upstream((_headers, _url, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: one\n\n')
      next = () => res.end('data: two\n\n')
    })
    const relay = await startLoopbackRelay({ port: 0, upstream: origin })
    cleanup.push(() => relay.close())
    const response = await fetch(`${relay.url}/events`)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    // The first event arrives while the upstream still holds the response open.
    expect(decoder.decode((await reader.read()).value)).toBe('data: one\n\n')
    next!()
    let rest = ''
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += decoder.decode(chunk.value)
    expect(rest).toBe('data: two\n\n')
  })

  it('answers 502 when the upstream is down and refuses an upstream it cannot forward to', async () => {
    const closed = await upstream(() => {})
    const port = new URL(closed).port
    await cleanup.pop()!()
    const relay = await startLoopbackRelay({ port: 0, upstream: `http://127.0.0.1:${port}` })
    cleanup.push(() => relay.close())
    expect((await fetch(relay.url)).status).toBe(502)
    await expect(startLoopbackRelay({ port: 0, upstream: 'file:///etc' })).rejects.toThrow()
    await expect(startLoopbackRelay({ port: 0, upstream: 'http://user:pass@127.0.0.1:1' })).rejects.toThrow()
    await expect(startLoopbackRelay({ port: 0, upstream: 'http://127.0.0.1:1', token: '' })).rejects.toThrow()
  })
})

describe('serveHealth', () => {
  it('answers the health path on 127.0.0.1 by its check', async () => {
    let healthy: boolean | Error = true
    const server = await serveHealth({
      port: 0,
      path: '/ready',
      check: () => {
        if (healthy instanceof Error) throw healthy
        return healthy
      },
    })
    cleanup.push(() => server.close())
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`)
    expect((await fetch(`${server.url}/ready`)).status).toBe(200)
    healthy = false
    expect((await fetch(`${server.url}/ready`)).status).toBe(503)
    healthy = new Error('down')
    expect((await fetch(`${server.url}/ready`)).status).toBe(503)
    expect((await fetch(`${server.url}/healthz`)).status).toBe(404)
    const plain = await serveHealth({ port: 0 })
    cleanup.push(() => plain.close())
    expect(await (await fetch(`${plain.url}/healthz`)).text()).toBe('ok')
  })
})
