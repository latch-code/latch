import { request as httpRequest, createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createRequire } from 'node:module'
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { exchange } = require('../src/host.cjs') as {
  exchange(open: () => ReturnType<typeof httpRequest>, options: { timeoutMs?: number }): Promise<unknown>
}

describe('a request that runs out of time', () => {
  const closers: Array<() => void> = []
  afterEach(() => {
    for (const close of closers.splice(0)) close()
  })

  it('says whether the connection stood, so a late answer is not taken for a computer that is gone', async () => {
    // Accepts the connection and never answers.
    const server = createServer(() => {})
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    closers.push(() => {
      server.closeAllConnections()
      server.close()
    })
    const { port } = server.address() as AddressInfo
    await expect(exchange(() => httpRequest({ host: '127.0.0.1', port, path: '/' }), { timeoutMs: 200 })).rejects.toMatchObject({
      code: 'ETIMEDOUT',
      answering: true,
    })

    // A TLS handshake that never finishes: the request never left, so nothing answered late.
    const silent = createNetServer(() => {})
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    const sockets = new Set<Socket>()
    silent.on('connection', socket => sockets.add(socket))
    closers.push(() => {
      for (const socket of sockets) socket.destroy()
      silent.close()
    })
    const stalled = exchange(
      () => httpsRequest({ host: '127.0.0.1', port: (silent.address() as AddressInfo).port, path: '/', rejectUnauthorized: false }),
      { timeoutMs: 200 },
    ).catch((error: unknown) => error as Record<string, unknown>)
    const error = (await stalled) as Record<string, unknown>
    expect(error.code).toBe('ETIMEDOUT')
    expect(error.answering).toBeUndefined()
  })
})
