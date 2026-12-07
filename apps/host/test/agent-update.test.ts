// Harness update terminal route (`POST /link/api/harnesses/update-terminal`): Host-derived update commands only,
// audited before launch, and resilient to interactive shell startup prompts (such as oh-my-zsh's update check).
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessUpdateTerminalResponse, TerminalSummary } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { FetchLike } from '../src/egress.ts'
import type { HelperEvent, LaunchTerminal, TerminalLaunch } from '../src/terminal/helper.ts'
import { TerminalService } from '../src/terminal/service.ts'
import { updateTerminalScript } from '../src/routes/agent-update.ts'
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
  const root = await mkdtemp(join(tmpdir(), 'latch-agent-update-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })

  // Two updatable Harnesses: npm-installed dsh and Homebrew-installed goose, plus an outdated agy.
  const dshTarget = join(root, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh')
  await mkdir(join(root, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'bin'), { recursive: true })
  await writeFile(
    dshTarget,
    ['#!/bin/sh', 'if [ "$1" = --version ]; then echo 0.2.2; exit 0; fi', `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`, ''].join(
      '\n',
    ),
  )
  await chmod(dshTarget, 0o755)
  await symlink(dshTarget, join(bin, 'dsh'))

  const gooseTarget = join(root, 'Cellar', 'block-goose-cli', '1.57.0', 'bin', 'goose')
  await mkdir(join(root, 'Cellar', 'block-goose-cli', '1.57.0', 'bin'), { recursive: true })
  await writeFile(
    gooseTarget,
    [
      '#!/bin/sh',
      'if [ "$1" = --version ]; then echo " 1.57.0"; exit 0; fi',
      `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
      '',
    ].join('\n'),
  )
  await chmod(gooseTarget, 0o755)
  await symlink(gooseTarget, join(bin, 'goose'))

  const agyVersionFile = join(root, 'agy-version')
  await writeFile(agyVersionFile, '1.5.20\n')
  const agyTarget = join(root, '.local', 'bin', 'agy')
  await mkdir(join(root, '.local', 'bin'), { recursive: true })
  await writeFile(
    agyTarget,
    [
      '#!/bin/sh',
      `if [ "$1" = --version ]; then cat '${agyVersionFile}'; exit 0; fi`,
      `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
      '',
    ].join('\n'),
  )
  await chmod(agyTarget, 0o755)
  await symlink(agyTarget, join(bin, 'agy'))

  const fetch: FetchLike = async url => {
    if (url.includes('deepseek-ai')) return new Response(JSON.stringify({ latest: '0.3.0' }), { status: 200 })
    if (url.includes('block-goose-cli')) return new Response(JSON.stringify({ versions: { stable: '1.61.1' } }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const claudeDir = join(root, 'claude')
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
    loginPrograms: name => (existsSync(join(bin, name)) ? join(bin, name) : undefined),
    commandDirectories: () => [bin],
    harnessUpdates: { home: '/nonexistent', fetch, claudeDir },
    terminal: { launch, shell: { file: '/bin/zsh', argv: ['-zsh'] } },
    ...options,
  })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin'] })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'dsh', name: 'DeepSeek Harness', presetId: 'dsh', command: 'dsh', args: ['--profile', 'acp'], env: {} },
  })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'dsh-work', name: 'DeepSeek Work', presetId: 'dsh', command: 'dsh', args: ['--profile', 'acp'], env: {} },
  })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'goose', name: 'goose', presetId: 'goose', command: 'goose', args: ['acp'], env: {} },
  })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'agy', name: 'Antigravity', presetId: 'antigravity', command: 'agy', args: ['--acp'], env: {} },
  })
  // Drop agy below its minimum version after registration so it exercises the `outdated` branch too.
  await writeFile(agyVersionFile, '1.5.0\n')
  await owner.json('agents')

  const scriptOf = (index: number) => /^exec \/bin\/sh (\/[\w./-]+)$/u.exec(launched[index]!.launch.argv.at(-1)!)![1]!
  return { t, owner, launched, scriptOf, root, bin }
}

describe('harness update terminal route', () => {
  it('runs Host-derived commands sequentially, deduplicates shared programs, uses quiet startup, and cleans up the script', async () => {
    const { t, owner, launched, scriptOf } = await fixture()
    const response = await owner.request('harnesses/update-terminal', {
      body: { ids: ['dsh', 'dsh-work', 'goose', 'agy', 'missing'], cols: 80, rows: 24 },
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as HarnessUpdateTerminalResponse
    expect(body.keys).toEqual(['dsh', 'dsh-work', 'goose', 'agy'])
    expect(body.terminal).toMatchObject({
      workspaceId: 'default',
      shell: 'zsh',
      status: 'running',
      busy: true,
    })
    expect(body.terminal.login).toBeUndefined()

    expect(launched).toHaveLength(1)
    // Detaches stdio while reading login/interactive rc files, keeping the person's shell in $SHELL.
    expect(launched[0]!.launch.file).toBe('/bin/sh')
    expect(launched[0]!.launch.argv.slice(0, 8)).toEqual([
      '/bin/sh',
      '-c',
      'name="$1"; file="$2"; shift 2; exec -a "$name" "$file" "$@" </dev/null >/dev/null 2>&1',
      '--',
      '-zsh',
      '/bin/zsh',
      '-i',
      '-c',
    ])
    expect(launched[0]!.launch.env.SHELL).toBe('/bin/zsh')

    const scriptPath = scriptOf(0)
    expect((await stat(scriptPath)).mode & 0o777).toBe(0o700)
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('exec </dev/tty >/dev/tty 2>&1')
    expect(script).toContain("'npm' 'i' '-g' '@deepseek-ai/dsh@latest' || status=$?")
    expect(script).toContain("'brew' 'upgrade' 'block-goose-cli' || status=$?")
    expect(script).toContain("'agy' 'update' || status=$?")
    // Two definitions of dsh share one update command, run once.
    expect(script.match(/'@deepseek-ai\/dsh@latest'/gu)).toHaveLength(1)

    // Audited before execution with IDs and count only — never command text.
    const updates = await audited(t, 'agent.update.opened')
    expect(updates.map(entry => entry.detail)).toEqual([{ agentId: 'dsh', count: 4, workspaceId: 'default' }])
    expect((await audited(t, 'terminal.open')).map(entry => entry.detail)).toEqual([
      { workspaceId: 'default', terminalId: body.terminal.id },
    ])

    // Closing while running asks first; forcing or exiting cleans up the script.
    const base = `workspaces/default/terminals/${body.terminal.id}`
    expect(await reply(await owner.request(`${base}/close`, { body: {} }))).toMatchObject([409, { error: 'terminal-busy' }])
    launched[0]!.emit({ type: 'exit', code: 0 })
    launched[0]!.emit({ type: 'gone' })
    await expect.poll(() => existsSync(scriptPath)).toBe(false)
    const listed = await owner.json<{ terminals: TerminalSummary[] }>('workspaces/default/terminals')
    expect(listed.terminals).toMatchObject([{ id: body.terminal.id, status: 'exited', exitCode: 0, busy: false }])
    expect((await owner.request(`${base}/close`, { body: {} })).status).toBe(200)
  })

  it('refuses remote devices, missing admin/run/all permissions, unknown fields, and Harnesses with no update', async () => {
    const { t, owner, launched } = await fixture()
    const phone = await t.enroll({ listener: 'tls', name: 'Phone', scopes: ['view', 'run', 'admin'] })
    const browser = await t.enroll({ name: 'Browser', scopes: ['view', 'run', 'admin'] })
    for (const remote of [phone, browser]) {
      expect(await reply(await remote.request('harnesses/update-terminal', { body: { ids: ['dsh'], cols: 80, rows: 24 } }))).toMatchObject([
        403,
        { error: 'local-only' },
      ])
    }
    const runner = await t.enroll({ listener: 'unix', name: 'Runner', scopes: ['view', 'run'] })
    expect((await runner.request('harnesses/update-terminal', { body: { ids: ['dsh'], cols: 80, rows: 24 } })).status).toBe(403)
    const adminNoRun = await t.enroll({ listener: 'unix', name: 'AdminOnly', scopes: ['view', 'admin'] })
    expect((await adminNoRun.request('harnesses/update-terminal', { body: { ids: ['dsh'], cols: 80, rows: 24 } })).status).toBe(403)
    const work = await t.enroll({ listener: 'unix', name: 'Work', scopes: ['view', 'run', 'admin'] })
    expect((await owner.request(`devices/${work.id}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    expect(await reply(await work.request('harnesses/update-terminal', { body: { ids: ['dsh'], cols: 80, rows: 24 } }))).toMatchObject([
      403,
      { error: 'terminal-scope' },
    ])

    // Strict schema: client can never pass a command or script, or invalid dimensions.
    for (const bad of [
      { ids: ['dsh'], command: 'id', cols: 80, rows: 24 },
      { ids: ['dsh'], script: 'id', cols: 80, rows: 24 },
      { ids: [], cols: 80, rows: 24 },
      { ids: ['dsh'], cols: 0, rows: 24 },
    ])
      expect((await owner.request('harnesses/update-terminal', { body: bad })).status).toBe(400)

    // Unknown or non-editable Harness: nothing audited or started.
    expect(
      await reply(await owner.request('harnesses/update-terminal', { body: { ids: ['standard'], cols: 80, rows: 24 } })),
    ).toMatchObject([404, { error: 'harness-no-update' }])
    expect(launched).toEqual([])
    expect(await audited(t, 'agent.update.opened')).toEqual([])
    expect(await audited(t, 'terminal.open')).toEqual([])
  })

  it('does not launch when the audit cannot be written', async () => {
    const { t, owner, launched } = await fixture()
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    const spy = vi
      .spyOn(t.host.security.audit, 'append')
      .mockImplementation(event =>
        event.action === 'agent.update.opened' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
      )
    expect((await owner.request('harnesses/update-terminal', { body: { ids: ['dsh'], cols: 80, rows: 24 } })).status).toBe(503)
    expect(launched).toEqual([])
    spy.mockRestore()
  })

  it('rejects control characters and line breaks when building an update script', () => {
    expect(updateTerminalScript([])).toBeUndefined()
    expect(updateTerminalScript(['npm i -g x\nrm -rf ~'])).toBeUndefined()
    expect(updateTerminalScript(['echo\u200bhi'])).toBeUndefined()
  })

  it.skipIf(process.platform !== 'darwin')(
    'runs on a real latch-pty even when the login shell prompts interactively on a TTY during startup',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'latch-update-pty-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const bin = join(dir, 'bin')
      await mkdir(bin)
      const ran = join(dir, 'ran.log')

      // Fake interactive login shell: like oh-my-zsh, blocks on `read` if stdout is a TTY during rc init,
      // and adds `bin` to PATH only when interactive (`-i`).
      const fakeShell = join(dir, 'fake-shell')
      await writeFile(
        fakeShell,
        [
          '#!/bin/sh',
          'if [ -t 1 ]; then',
          '  printf "[oh-my-zsh] Would you like to update? [Y/n] "',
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
        join(bin, 'fail-one'),
        `#!/bin/sh\nif [ -t 0 ] && [ -t 1 ]; then tty=yes; else tty=no; fi\necho "first tty=$tty" >> '${ran}'\nexit 1\n`,
        { mode: 0o755 },
      )
      await writeFile(
        join(bin, 'ok-two'),
        `#!/bin/sh\nif [ -t 0 ] && [ -t 1 ]; then tty=yes; else tty=no; fi\necho "second tty=$tty" >> '${ran}'\nexit 0\n`,
        { mode: 0o755 },
      )

      const script = updateTerminalScript(['fail-one', 'ok-two'])!
      const scriptFile = join(dir, 'update.command')
      await writeFile(scriptFile, script, { mode: 0o700 })

      const service = await TerminalService.open({
        sessionFolder: async () => undefined,
        workspaceFolder: async () => ({ path: dir, check: () => {} }),
        shell: { file: fakeShell, argv: ['-fake-shell'] },
      })
      cleanups.push(() => service.shutdown())
      if (!service.available) return

      const mac = { listener: 'unix' as const, deviceId: 'mac' }
      const created = await service.create({ workspaceId: 'default' }, mac, { cols: 80, rows: 24 }, undefined, {
        command: `exec /bin/sh ${scriptFile}`,
        quietStartup: true,
      })
      let output = ''
      let ended: TerminalSummary | undefined
      const stream = service.stream({ workspaceId: 'default', terminalId: created.id }, mac, {
        write(event) {
          if (event.type === 'output') output += event.data.toString('utf8')
          if (event.type === 'terminal' && event.terminal.status !== 'running') ended = event.terminal
          return true
        },
        end() {},
      })
      cleanups.push(() => stream.close())

      await expect.poll(() => ended?.status, { timeout: 5_000 }).toBe('exited')
      // Non-zero exit preserved from the failed first command, while the second command still ran on the real PTY.
      expect(ended?.exitCode).toBe(1)
      expect(await readFile(ran, 'utf8')).toBe('first tty=yes\nsecond tty=yes\n')
      expect(output).toContain('$ fail-one')
      expect(output).toContain('$ ok-two')
      expect(output).not.toContain('Would you like to update?')
      expect(existsSync(scriptFile)).toBe(false)
    },
  )
})
