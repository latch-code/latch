// Host-managed Cloudflare Workers setup terminal (`POST /link/api/native/relay-setup-terminal`): Host-derived scripts
// only, audited before launch, executed in $HOME (login) or Latch's code root (deploy), and never attachable to chat.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RELAY_SETUP_SESSION, type RelaySetupTerminalResponse, type TerminalSummary } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { latchCodeRoot } from '../src/paths.ts'
import { relaySetupTerminalScript } from '../src/routes/native.ts'
import type { HelperEvent, LaunchTerminal, TerminalLaunch } from '../src/terminal/helper.ts'
import { TerminalService } from '../src/terminal/service.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const reply = async (response: Response) => [response.status, await response.json()] as const
const audited = async (t: TestHost, action: string) =>
  (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; detail: unknown })
    .filter(entry => entry.action === action)

async function fixture(options: TestHostOptions = {}) {
  const launched: Array<{ launch: TerminalLaunch; emit: (event: HelperEvent) => void }> = []
  const launch: LaunchTerminal = (spec, emit) => {
    launched.push({ launch: spec, emit })
    emit({ type: 'started', pid: 1 })
    return {
      pendingInput: 0,
      input() {},
      resize() {},
      signal() {},
      pauseOutput() {},
      resumeOutput() {},
      close() {
        emit({ type: 'exit', signal: 1 })
        emit({ type: 'gone' })
        return Promise.resolve()
      },
    }
  }
  const t = await startTestHost({
    tls: true,
    demo: false,
    terminal: { launch, shell: { file: '/bin/zsh', argv: ['-zsh'] } },
    ...options,
  })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin'] })
  const scriptOf = (index: number) => /^exec \/bin\/sh (\/[\w./-]+)$/u.exec(launched[index]!.launch.argv.at(-1)!)![1]!
  return { t, owner, launched, scriptOf }
}

describe('relay setup terminal route', () => {
  it('runs wrangler login in $HOME and Cloudflare deployment in Latch code root, audited before start and non-attachable', async () => {
    const { t, owner, launched, scriptOf } = await fixture()

    const loginResponse = await owner.request('native/relay-setup-terminal', {
      body: { provider: 'cloudflare', action: 'login', cols: 80, rows: 16 },
    })
    expect(loginResponse.status).toBe(201)
    const loginBody = (await loginResponse.json()) as RelaySetupTerminalResponse
    expect(loginBody.terminal).toMatchObject({
      sessionId: RELAY_SETUP_SESSION,
      shell: 'zsh',
      status: 'running',
      busy: true,
    })
    expect(launched).toHaveLength(1)
    expect(launched[0]!.launch.cwd).toBe(homedir())
    expect(launched[0]!.launch.file).toBe('/bin/sh')
    const loginScriptPath = scriptOf(0)
    expect((await stat(loginScriptPath)).mode & 0o777).toBe(0o700)
    const loginScript = await readFile(loginScriptPath, 'utf8')
    expect(loginScript).toContain('exec </dev/tty >/dev/tty 2>&1')
    expect(loginScript).toContain('command -v wrangler')
    expect(loginScript).toContain('exec wrangler login')

    // Output from relay setup terminals can never be attached to a conversation, and plain shells cannot open under RELAY_SETUP_SESSION.
    const loginBase = `tasks/${RELAY_SETUP_SESSION}/terminals/${loginBody.terminal.id}`
    expect(await reply(await owner.request(`${loginBase}/attach`, { body: {} }))).toMatchObject([409, { error: 'terminal-login-output' }])
    expect((await owner.request(`tasks/${RELAY_SETUP_SESSION}/terminals`, { body: { cols: 80, rows: 24 } })).status).toBe(404)
    expect(await reply(await owner.request(`${loginBase}/close`, { body: {} }))).toMatchObject([409, { error: 'terminal-busy' }])

    const deployResponse = await owner.request('native/relay-setup-terminal', {
      body: { provider: 'cloudflare', action: 'deploy', name: 'home', location: 'apac-ne', cols: 80, rows: 16 },
    })
    expect(deployResponse.status).toBe(201)
    const deployBody = (await deployResponse.json()) as RelaySetupTerminalResponse
    expect(deployBody.terminal).toMatchObject({ sessionId: RELAY_SETUP_SESSION, status: 'running', busy: true })
    expect(launched).toHaveLength(2)
    expect(launched[1]!.launch.cwd).toBe(latchCodeRoot())
    const deployScriptPath = scriptOf(1)
    expect((await stat(deployScriptPath)).mode & 0o777).toBe(0o700)
    const deployScript = await readFile(deployScriptPath, 'utf8')
    expect(deployScript).toContain(`'${process.execPath}' '--disable-sigusr1' '--import' 'tsx'`)
    expect(deployScript).toContain(`'${join(latchCodeRoot(), 'apps/relay-edge/scripts/setup.ts')}'`)
    expect(deployScript).toContain("'--name' 'home' '--location' 'apac-ne' '--check'")

    expect((await audited(t, 'native.relay.setup.opened')).map(entry => entry.detail)).toEqual([
      { provider: 'cloudflare', action: 'login' },
      {
        provider: 'cloudflare',
        action: 'deploy',
        nameHash: createHash('sha256').update('home').digest('hex'),
        location: 'apac-ne',
      },
    ])
    expect((await audited(t, 'terminal.open')).map(entry => entry.detail)).toEqual([
      { sessionId: RELAY_SETUP_SESSION, terminalId: loginBody.terminal.id },
      { sessionId: RELAY_SETUP_SESSION, terminalId: deployBody.terminal.id },
    ])

    // Ending or forcing close cleans up the temporary 0700 script.
    launched[0]!.emit({ type: 'exit', code: 0 })
    launched[0]!.emit({ type: 'gone' })
    await expect.poll(() => existsSync(loginScriptPath)).toBe(false)
    expect((await owner.request(`${loginBase}/close`, { body: {} })).status).toBe(200)
    expect(
      (await owner.request(`tasks/${RELAY_SETUP_SESSION}/terminals/${deployBody.terminal.id}/close`, { body: { force: true } })).status,
    ).toBe(200)
    await expect.poll(() => existsSync(deployScriptPath)).toBe(false)
  })

  it('refuses remote devices, insufficient scopes, non-all dataScope, and invalid or extra fields', async () => {
    const { t, owner, launched } = await fixture()
    const phone = await t.enroll({ listener: 'tls', name: 'Phone', scopes: ['view', 'run', 'admin'] })
    const browser = await t.enroll({ name: 'Browser', scopes: ['view', 'run', 'admin'] })
    for (const remote of [phone, browser]) {
      expect(
        await reply(
          await remote.request('native/relay-setup-terminal', { body: { provider: 'cloudflare', action: 'login', cols: 80, rows: 16 } }),
        ),
      ).toMatchObject([403, { error: 'local-only' }])
    }
    const noAdmin = await t.enroll({ listener: 'unix', name: 'Runner', scopes: ['view', 'run'] })
    expect(
      (await noAdmin.request('native/relay-setup-terminal', { body: { provider: 'cloudflare', action: 'login', cols: 80, rows: 16 } }))
        .status,
    ).toBe(403)
    const noRun = await t.enroll({ listener: 'unix', name: 'AdminOnly', scopes: ['view', 'admin'] })
    expect(
      (await noRun.request('native/relay-setup-terminal', { body: { provider: 'cloudflare', action: 'login', cols: 80, rows: 16 } }))
        .status,
    ).toBe(403)
    const work = await t.enroll({ listener: 'unix', name: 'Work', scopes: ['view', 'run', 'admin'] })
    expect((await owner.request(`devices/${work.id}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    expect(
      await reply(
        await work.request('native/relay-setup-terminal', { body: { provider: 'cloudflare', action: 'login', cols: 80, rows: 16 } }),
      ),
    ).toMatchObject([403, { error: 'terminal-scope' }])

    for (const bad of [
      { provider: 'cloudflare', action: 'login', name: 'home', cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'deploy', cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'deploy', name: 'Bad_Name', cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'deploy', name: '-home', cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'deploy', name: 'a'.repeat(41), cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'deploy', name: 'home', location: 'tokyo', cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'login', command: 'id', cols: 80, rows: 16 },
      { provider: 'cloudflare', action: 'login', cols: 0, rows: 16 },
    ]) {
      expect((await owner.request('native/relay-setup-terminal', { body: bad })).status).toBe(400)
    }
    expect(launched).toEqual([])
    expect(await audited(t, 'native.relay.setup.opened')).toEqual([])
  })

  it('does not start when audit append fails', async () => {
    const { t, owner, launched } = await fixture()
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    const spy = vi
      .spyOn(t.host.security.audit, 'append')
      .mockImplementation(event =>
        event.action === 'native.relay.setup.opened' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
      )
    expect(
      (await owner.request('native/relay-setup-terminal', { body: { provider: 'cloudflare', action: 'login', cols: 80, rows: 16 } }))
        .status,
    ).toBe(503)
    expect(launched).toEqual([])
    spy.mockRestore()
  })

  it.skipIf(process.platform !== 'darwin')(
    'runs on a real latch-pty in the Host-chosen directory even when login shell startup prompts interactively',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'latch-relay-pty-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const bin = join(dir, 'bin')
      await mkdir(bin)
      const ran = join(dir, 'ran.txt')

      const fakeShell = join(dir, 'fake-shell')
      await writeFile(
        fakeShell,
        [
          '#!/bin/sh',
          'if [ -t 1 ]; then',
          '  printf "[oh-my-zsh] Update? [Y/n] "',
          '  read _blocked',
          'fi',
          `export PATH="${bin}:$PATH"`,
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = -c ]; then shift; exec /bin/sh -c "$1"; fi',
          '  shift',
          'done',
        ].join('\n') + '\n',
        { mode: 0o755 },
      )
      await writeFile(
        join(bin, 'wrangler'),
        `#!/bin/sh\nif [ -t 0 ] && [ -t 1 ]; then tty=yes; else tty=no; fi\nprintf 'args=%s tty=%s pwd=%s\\n' "$*" "$tty" "$PWD" > '${ran}'\nprintf 'logged in ok\\n'\n`,
        { mode: 0o755 },
      )

      const scriptFile = join(dir, 'setup.command')
      await writeFile(scriptFile, relaySetupTerminalScript({ action: 'login' }), { mode: 0o700 })

      const service = await TerminalService.open({
        sessionFolder: async () => undefined,
        shell: { file: fakeShell, argv: ['-fake-shell'] },
      })
      cleanups.push(() => service.shutdown())
      if (!service.available) return

      const mac = { listener: 'unix' as const, deviceId: 'mac' }
      const created = await service.create(RELAY_SETUP_SESSION, mac, { cols: 80, rows: 16 }, undefined, {
        command: `exec /bin/sh ${scriptFile}`,
        quietStartup: true,
        relaySetup: { cwd: dir },
      })
      let output = ''
      let ended: TerminalSummary | undefined
      const stream = service.stream({ sessionId: RELAY_SETUP_SESSION, terminalId: created.id }, mac, {
        write(event) {
          if (event.type === 'output') output += event.data.toString('utf8')
          if (event.type === 'terminal' && event.terminal.status !== 'running') ended = event.terminal
          return true
        },
        end() {},
      })
      cleanups.push(() => stream.close())

      await expect.poll(() => ended?.status, { timeout: 5_000 }).toBe('exited')
      expect(ended?.exitCode).toBe(0)
      expect(await readFile(ran, 'utf8')).toContain('args=login tty=yes')
      expect(output).toContain('$ wrangler login')
      expect(output).toContain('logged in ok')
      expect(output).not.toContain('[oh-my-zsh]')
      expect(existsSync(scriptFile)).toBe(false)
    },
  )
})
