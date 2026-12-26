import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const ssh = require('../src/ssh-computers.cjs') as {
  INVITE_SCOPES: string
  OUTPUT_LIMIT: number
  REMOTE_COMMAND: string
  REMOTE_SCRIPT: string
  settings: { sshPath: string; home: string | undefined; timeoutMs: number }
  validAlias(value: unknown): boolean
  validSshTarget(value: unknown): boolean
  parseSshTarget(value: unknown): { display: string; destination: string; port?: number; isAlias: boolean } | undefined
  buildSshInviteCommand(publicKey?: string): string
  sshArguments(alias: string): string[]
  sshTargetArguments(target: string, options?: { publicKey?: string }): string[]
  tunnelArguments(target: string, socketPath: string, remotePort: number): string[]
  resolveArguments(alias: string): string[]
  sshEnvironment(env: Record<string, string | undefined>): Record<string, string>
  readSshAliases(options: { home: string | undefined }): Promise<Array<{ alias: string; user?: string; hostName?: string }>>
  readSshHosts(options: {
    home: string | undefined
    sshPath?: string
    env?: Record<string, string | undefined>
    timeoutMs?: number
  }): Promise<Array<{ alias: string; user?: string; hostName?: string; hidden?: true }>>
  looksLikeCodeHost(host: { alias: string; user?: string; hostName?: string; port?: number }): boolean
  fetchInvitation(options: {
    alias: string
    signal?: AbortSignal
    sshPath?: string
    timeoutMs?: number
    env?: Record<string, string | undefined>
  }): Promise<string>
  classifySshPrompt(
    rawPrompt: string,
    seen?: { password?: number; passphrase?: number; otp?: number },
  ): { kind: 'host-key'; keyFingerprint: string } | { kind: 'password' | 'passphrase' | 'otp'; retry: boolean } | undefined
  ensureManagedSshKey(options: {
    directory: string
    safeStorage: {
      isEncryptionAvailable(): boolean
      encryptString(plain: string): Buffer
      decryptString(encrypted: Buffer): string
    }
    sshPath?: string
    sshKeygenPath?: string
    env?: Record<string, string | undefined>
  }): Promise<{ identityFile: string; publicKey: string; passphraseProvider: () => string }>
  fetchSshInvitations(options: {
    target: string
    publicKey?: string
    onPrompt?: (prompt: { kind: string; keyFingerprint?: string; retry?: boolean; canBootstrapKey?: boolean }) => Promise<{
      accept?: boolean
      secret?: string
      installKey?: boolean
    } | null>
    managedSsh?: {
      directory: string
      safeStorage: {
        isEncryptionAvailable(): boolean
        encryptString(plain: string): Buffer
        decryptString(encrypted: Buffer): string
      }
    }
    signal?: AbortSignal
    sshPath?: string
    timeoutMs?: number
    env?: Record<string, string | undefined>
  }): Promise<{
    primary: string
    tunnel?: string
    managedKeyInstalled?: boolean
    controlPath?: string
    closeControlMaster?: () => Promise<void>
  }>
  createSshTunnel(options: {
    target: string
    remotePort: number
    controlPath?: string
    identityFile?: string
    spawnProcess?: (binary: string, args: string[]) => EventEmitter
    passphraseProvider?: () => string
    managedSsh?: {
      directory: string
      safeStorage: {
        isEncryptionAvailable(): boolean
        encryptString(plain: string): Buffer
        decryptString(encrypted: Buffer): string
      }
    }
    sshPath?: string
    env?: Record<string, string | undefined>
    readyTimeoutMs?: number
  }): {
    target: string
    remotePort: number
    connect(signal?: AbortSignal): Promise<string>
    isOpen(): boolean
    close(): void
  }
}
const computers = require('../src/computers.cjs') as {
  createComputers(options: Record<string, unknown>): {
    start(): Promise<void>
    stop(): void
    settled(): Promise<unknown>
    view(options?: { full?: boolean }): { adding?: Record<string, unknown> | null }
    add(
      text: string | undefined,
      via?: { alias: string; read: (signal: AbortSignal) => Promise<string> },
    ): Promise<{ ok: boolean; error?: string; message?: string }>
    cancelAdd(): { ok: true }
  }
}
const remote = require('../src/remote-proxy.cjs') as { parseComputerLink(text: string): { origin: string; code: string } | undefined }
const proxy = require('../src/proxy.cjs') as { COMPUTER_INVITATION: { scopes: readonly string[] } }

const CODE = `lpi1-${'Q'.repeat(26)}`
const LINK = `https://mini.example.ts.net:4318/link/#pair=${CODE}`
const HOST_A = 'a'.repeat(52)

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'latch-ssh-'))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}

/** A home whose ~/.ssh holds these files (relative to ~/.ssh). */
async function home(files: Record<string, string>) {
  const root = await directory()
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, '.ssh', name)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, text)
  }
  return root
}

/**
 * A fake ssh for `ssh -G`: it records each call's arguments and environment, then prints the configuration `table` gives
 * for the alias (its last argument) or exits as the table says. Unlisted aliases print `user me` and their own name.
 * These tests never run the real ssh, which would read this computer's own ~/.ssh.
 */
async function fakeResolver(table: Record<string, string | number> = {}) {
  const root = await directory()
  const path = join(root, 'ssh')
  const cases = Object.entries(table)
    .map(([alias, answer]) =>
      typeof answer === 'number' ? `  ${alias}) exit ${answer};;` : `  ${alias}) printf ${JSON.stringify(`${answer}\n`)};;`,
    )
    .join('\n')
  await writeFile(
    path,
    [
      '#!/bin/sh',
      // One write per call: several run at once.
      `echo "$*" >> "${root}/calls"`,
      `env > "${root}/env"`,
      'for last in "$@"; do alias="$last"; done',
      'case "$alias" in',
      cases,
      `  *) printf 'user me\\nhostname %s\\nport 22\\nforwardagent no\\n' "$alias";;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o700 },
  )
  return {
    path,
    calls: async () =>
      (await readFile(join(root, 'calls'), 'utf8').catch(() => ''))
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map(line => line.trimEnd().split(' ')),
    env: () => readFile(join(root, 'env'), 'utf8'),
  }
}

describe('SSH aliases from ~/.ssh/config', () => {
  it('reads concrete aliases with their first User and HostName, and skips patterns, negations and odd names', async () => {
    const root = await home({
      config: [
        '# my machines',
        'Host *',
        '  ServerAliveInterval 30',
        '  IdentityFile ~/.ssh/id_secret',
        'Host build-mini studio.local',
        '  HostName 10.0.0.12',
        '  User me',
        '  IdentityFile ~/.ssh/id_ed25519',
        'Host web-? !blocked spare',
        'Host gitbox',
        '  HostName git.internal',
        '  User git',
        'Host github.com gh',
        '  HostName github.com',
        'Host mirror',
        '  HostName ssh.gitlab.com',
        'Host codeberg.org bitbucket.org',
        'Host Lab=quoted',
        'Host=equals-form',
        '  HostName=equals.example',
        'Host "quoted-name"',
        'Host -oProxyCommand=evil bad;name $(x)',
        'this line has no meaning',
        'Match host build-mini',
        '  User git',
        'Host spare',
        '  HostName elsewhere.example',
        'Host percent',
        '  HostName %h.example',
        '',
      ].join('\n'),
    })
    expect(await ssh.readSshAliases({ home: root })).toEqual([
      { alias: 'build-mini', user: 'me', hostName: '10.0.0.12' },
      { alias: 'studio.local', user: 'me', hostName: '10.0.0.12' },
      { alias: 'spare' },
      { alias: 'gitbox', user: 'git', hostName: 'git.internal' },
      { alias: 'github.com', hostName: 'github.com' },
      { alias: 'gh', hostName: 'github.com' },
      { alias: 'mirror', hostName: 'ssh.gitlab.com' },
      { alias: 'codeberg.org' },
      { alias: 'bitbucket.org' },
      { alias: 'equals-form', hostName: 'equals.example' },
      { alias: 'quoted-name' },
      { alias: 'percent' },
    ])
  })

  it('resolves each alias with ssh -G, hides code hosts behind it, and shows only what differs from the alias', async () => {
    const root = await home({
      config: [
        'Host devbox build-mini gitr review-box gerrit-box gh plain mirror code.corp.example broken',
        '  HostName 10.0.0.9',
        'Host gerrit',
        'Match host gitr',
        '  User git',
        '',
      ].join('\n'),
    })
    const fake = await fakeResolver({
      // What a Match block or a later Host block makes effective, which the config's first lines do not say.
      devbox: 'user dev\nhostname devbox.corp.example\nport 22',
      'build-mini': 'user me\nhostname build-mini\nport 22',
      gitr: 'user git\nhostname 10.0.0.9\nport 22',
      'review-box': 'user me\nhostname review.corp.example\nport 22',
      'gerrit-box': 'user me\nhostname 10.0.0.9\nport 29418',
      gh: 'user me\nhostname github.com\nport 22',
      plain: 'user me\nhostname plain\nport 22',
      mirror: 'user me\nhostname git.corp.example\nport 22',
      broken: 255,
    })
    const hosts = await ssh.readSshHosts({
      home: root,
      sshPath: fake.path,
      env: { USER: 'me', PATH: '/usr/bin:/bin', LATCH_API_KEY: 'sk-x' },
      // Not a test of the limit: a busy machine starts eleven programs slowly.
      timeoutMs: 20_000,
    })
    expect(hosts).toEqual([
      // Shown first, by alias: the user only when it is not this Mac's own, the host only when it is not the alias.
      { alias: 'broken', hostName: '10.0.0.9' },
      { alias: 'build-mini' },
      { alias: 'code.corp.example' },
      { alias: 'devbox', user: 'dev', hostName: 'devbox.corp.example' },
      { alias: 'plain' },
      // Then the code hosts, still there behind 显示全部: a git user, a git./review. name, Gerrit's port, a usual alias.
      { alias: 'gerrit', hidden: true },
      { alias: 'gerrit-box', hostName: '10.0.0.9', hidden: true },
      { alias: 'gh', hostName: 'github.com', hidden: true },
      { alias: 'gitr', user: 'git', hostName: '10.0.0.9', hidden: true },
      { alias: 'mirror', hostName: 'git.corp.example', hidden: true },
      { alias: 'review-box', hostName: 'review.corp.example', hidden: true },
    ])
    // ssh -G only, the alias after `--`, the name not canonicalised; and ssh's environment holds nothing of Latch's.
    const calls = await fake.calls()
    expect(calls).toHaveLength(11)
    expect(calls).toContainEqual(ssh.resolveArguments('devbox'))
    expect(ssh.resolveArguments('devbox')).toEqual(['-G', '-o', 'CanonicalizeHostname=no', '--', 'devbox'])
    expect(await fake.env()).not.toContain('LATCH_API_KEY')
  })

  it('hides a host that looks like a code-hosting service by its user, port or name, and nothing else', () => {
    for (const host of [
      { alias: 'box', user: 'git' },
      { alias: 'box', user: 'GIT' },
      { alias: 'box', port: 29418 },
      { alias: 'box', hostName: 'git.corp.example' },
      { alias: 'box', hostName: 'gitlab.corp.example' },
      { alias: 'box', hostName: 'gerrit.corp.example' },
      { alias: 'box', hostName: 'review.corp.example' },
      { alias: 'box', hostName: 'ssh.github.com' },
      { alias: 'bitbucket.org' },
      { alias: 'gitlab' },
      { alias: 'git' },
    ])
      expect(ssh.looksLikeCodeHost(host)).toBe(true)
    for (const host of [
      { alias: 'devbox', user: 'dev', hostName: '10.0.0.2', port: 22 },
      { alias: 'gitter-box' },
      { alias: 'box', hostName: 'digit.corp.example' },
      { alias: 'reviewer' },
      { alias: 'box', port: 2222 },
    ])
      expect(ssh.looksLikeCodeHost(host)).toBe(false)
  })

  it('falls back to the config’s own User and HostName when ssh -G fails, and caps the list with shown hosts first', async () => {
    const aliases = Array.from({ length: 70 }, (_, index) => `box-${String(index).padStart(2, '0')}`)
    const root = await home({
      config: ['Host aa-git', '  User git', 'Host zz-fallback', '  HostName 10.0.0.3', `Host ${aliases.join(' ')}`, ''].join('\n'),
    })
    const fake = await fakeResolver({ 'aa-git': 1, 'zz-fallback': 1 })
    const hosts = await ssh.readSshHosts({ home: root, sshPath: fake.path, env: { USER: 'me' } })
    expect(hosts).toHaveLength(64)
    expect(hosts.every(host => !host.hidden)).toBe(true)
    expect(hosts[0]).toEqual({ alias: 'box-00' })
    expect(hosts.at(-1)).toEqual({ alias: 'box-63' })
    const few = await home({ config: 'Host aa-git\n  User git\nHost zz-fallback\n  HostName 10.0.0.3\n' })
    expect(await ssh.readSshHosts({ home: few, sshPath: fake.path, env: { USER: 'me' } })).toEqual([
      { alias: 'zz-fallback', hostName: '10.0.0.3' },
      { alias: 'aa-git', user: 'git', hidden: true },
    ])
  })

  it('gives up on an ssh -G that hangs, and runs none without a config', async () => {
    const root = await home({ config: 'Host slow\n  HostName 10.0.0.4\n' })
    const fake = await fakeResolver({ slow: 0 })
    await writeFile(fake.path, `#!/bin/sh\nsleep 20\n`, { mode: 0o700 })
    const started = Date.now()
    expect(await ssh.readSshHosts({ home: root, sshPath: fake.path, env: {}, timeoutMs: 200 })).toEqual([
      { alias: 'slow', hostName: '10.0.0.4' },
    ])
    expect(Date.now() - started).toBeLessThan(5_000)
    const none = await fakeResolver()
    expect(await ssh.readSshHosts({ home: undefined, sshPath: none.path })).toEqual([])
    expect(await ssh.readSshHosts({ home: await directory(), sshPath: none.path })).toEqual([])
    expect(await none.calls()).toEqual([])
  })

  it('reads one level of Include: relative to ~/.ssh, from ~/ and absolute, with globs, in order', async () => {
    const root = await home({
      config: ['Include config.d/*.conf', 'Host first', 'Include ~/extra/one', 'Host last'].join('\n'),
      'config.d/b.conf': 'Host from-b\n  HostName b.example\nInclude deeper\n',
      'config.d/a.conf': 'Host from-a\n',
      'config.d/skip.txt': 'Host not-included\n',
      deeper: 'Host too-deep\n',
    })
    await mkdir(join(root, 'extra'))
    await writeFile(join(root, 'extra', 'one'), 'Host from-home\n')
    const absolute = join(root, 'absolute.conf')
    await writeFile(absolute, 'Host from-absolute\n')
    await writeFile(join(root, '.ssh', 'config'), `${await readFile(join(root, '.ssh', 'config'), 'utf8')}\nInclude ${absolute}\n`)
    expect((await ssh.readSshAliases({ home: root })).map(host => host.alias)).toEqual([
      'from-a',
      'from-b',
      'first',
      'from-home',
      'last',
      'from-absolute',
    ])
  })

  it('gives an empty list without a config, an absolute home or a readable file', async () => {
    expect(await ssh.readSshAliases({ home: await directory() })).toEqual([])
    expect(await ssh.readSshAliases({ home: undefined })).toEqual([])
    expect(await ssh.readSshAliases({ home: 'relative/home' })).toEqual([])
    const root = await home({ 'config/inside': 'Host a-directory\n' })
    expect(await ssh.readSshAliases({ home: root })).toEqual([])
    const missing = await home({ config: 'Include nowhere/*\nInclude gone\nHost kept\n' })
    expect(await ssh.readSshAliases({ home: missing })).toEqual([{ alias: 'kept' }])
  })

  it('never reads this computer’s own ~/.ssh in these tests', () => {
    expect(ssh.settings.home).toBeUndefined()
  })

  it('caches resolved hosts by config and Include file signatures, and invalidates immediately when any file changes', async () => {
    const root = await home({
      config: ['Include config.d/*.conf', 'Host build-mini', '  HostName 10.0.0.12', ''].join('\n'),
      'config.d/linux.conf': 'Host gpu-box\n  HostName 10.0.0.99\n',
    })
    const fake = await fakeResolver({
      'build-mini': 'user dev\nhostname 10.0.0.12\nport 22',
      'gpu-box': 'user ubuntu\nhostname 10.0.0.99\nport 22',
    })
    const first = await ssh.readSshHosts({ home: root, sshPath: fake.path, env: { USER: 'me' } })
    expect(first).toEqual([
      { alias: 'build-mini', user: 'dev', hostName: '10.0.0.12' },
      { alias: 'gpu-box', user: 'ubuntu', hostName: '10.0.0.99' },
    ])
    expect(await fake.calls()).toHaveLength(2)

    // Mutating the returned array or object does not corrupt the cache, and no new `ssh -G` runs while files are unchanged.
    first[0]!.user = 'tampered'
    const second = await ssh.readSshHosts({ home: root, sshPath: fake.path, env: { USER: 'me' } })
    expect(second[0]!.user).toBe('dev')
    expect(await fake.calls()).toHaveLength(2)

    // Updating an included file changes its size/mtime signature and re-runs `ssh -G`.
    await writeFile(join(root, '.ssh', 'config.d/linux.conf'), 'Host gpu-box\n  HostName 10.0.0.99\nHost train-02\n  HostName 10.0.0.100\n')
    const third = await ssh.readSshHosts({ home: root, sshPath: fake.path, env: { USER: 'me' } })
    expect(third.map(item => item.alias)).toEqual(['build-mini', 'gpu-box', 'train-02'])
    expect(await fake.calls()).toHaveLength(5)
  })
})

describe('the ssh command', () => {
  it('accepts only plain alias names', () => {
    for (const good of ['mini', 'build-mini', 'studio.local', 'A1_b.c-d']) expect(ssh.validAlias(good)).toBe(true)
    for (const bad of ['', '-oProxyCommand=x', '.hidden', 'a b', 'a;b', 'a*', 'a?', '!a', 'me@host', 'host:22', 'x'.repeat(65), 7])
      expect(ssh.validAlias(bad)).toBe(false)
    expect(() => ssh.sshArguments('-oProxyCommand=evil')).toThrow()
  })

  it('runs ssh in batch mode without a tty or any forwarding, with the alias after -- and one fixed remote command', () => {
    expect(ssh.sshArguments('build-mini')).toEqual([
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ControlMaster=no',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ForwardX11=no',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'RemoteCommand=none',
      '-o',
      'RequestTTY=no',
      '--',
      'build-mini',
      ssh.REMOTE_COMMAND,
    ])
    expect(ssh.REMOTE_COMMAND).toBe(`sh -c '${ssh.REMOTE_SCRIPT}'`)
    // One single-quoted word for any remote login shell: nothing inside can end the quote or escape.
    expect(ssh.REMOTE_SCRIPT).not.toMatch(/['\\]/u)
    expect(ssh.REMOTE_SCRIPT).toContain('latch device invite')
    expect(ssh.REMOTE_SCRIPT).not.toMatch(/lpi1-|pnpm|node_modules|\/Users\//u)
    // The rights 复制链接 asks for, no more.
    expect(ssh.INVITE_SCOPES.split(',')).toEqual([...proxy.COMPUTER_INVITATION.scopes])
  })

  it('gives ssh only what it needs to find keys and the agent', () => {
    expect(
      ssh.sshEnvironment({
        PATH: '/usr/bin:/bin',
        HOME: '/Users/me',
        USER: 'me',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        LATCH_API_KEY: 'sk-secret',
        NODE_OPTIONS: '--inspect',
        ELECTRON_RUN_AS_NODE: '1',
      }),
    ).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/me', USER: 'me', SSH_AUTH_SOCK: '/tmp/agent.sock' })
  })

  it('parses direct user@host[:port] and bracketed IPv6 targets while rejecting options and shell syntax', () => {
    expect(ssh.parseSshTarget('build-mini')).toEqual({ display: 'build-mini', destination: 'build-mini', isAlias: true })
    expect(ssh.parseSshTarget(' ubuntu@10.0.0.12 ')).toEqual({
      display: 'ubuntu@10.0.0.12',
      destination: 'ubuntu@10.0.0.12',
      isAlias: false,
    })
    expect(ssh.parseSshTarget('ubuntu@gpu.internal:2222')).toEqual({
      display: 'ubuntu@gpu.internal:2222',
      destination: 'ubuntu@gpu.internal',
      port: 2222,
      isAlias: false,
    })
    expect(ssh.parseSshTarget('ubuntu@[fd00::1]:2200')).toEqual({
      display: 'ubuntu@[fd00::1]:2200',
      destination: 'ubuntu@fd00::1',
      port: 2200,
      isAlias: false,
    })
    for (const bad of [
      '',
      '-oProxyCommand=evil',
      '-p22',
      'user@-host',
      '-user@host',
      'user@host:0',
      'user@host:65536',
      'user@host:abc',
      'a@b@c',
      'user@host name',
      'user@host;id',
      'fd00::1:22',
      '[not-ipv6]:22',
    ]) {
      expect(ssh.validSshTarget(bad), bad).toBe(false)
    }
    const key = 'A'.repeat(91)
    const args = ssh.sshTargetArguments('ubuntu@10.0.0.12:2222', { publicKey: key })
    expect(args.slice(-5)).toEqual(['-p', '2222', '--', 'ubuntu@10.0.0.12', ssh.buildSshInviteCommand(key)])
    // The inner script inside sh -c '...' never contains a single quote or backslash.
    expect(ssh.buildSshInviteCommand(key).slice(7, -1)).not.toMatch(/['\\]/u)
    expect(() => ssh.buildSshInviteCommand('bad key!')).toThrow()
  })
})

/** The remote script as that computer's shell runs it, with a fake `latch` on PATH. */
describe('the remote command on the other computer', () => {
  /** `latch` runs `invite` for `device …` and `status` for `status --json` (by default: no Host running). */
  async function remoteRun(invite: string | undefined, through = 'sh', status = `echo '{"status":"stopped","dataDir":"/x"}'`) {
    const root = await directory()
    const bin = join(root, 'bin')
    const temporary = join(root, 'tmp')
    await mkdir(bin)
    await mkdir(temporary)
    if (invite !== undefined) {
      await writeFile(
        join(bin, 'latch'),
        `#!/bin/sh\nif [ "$1" = status ]; then printf '%s\\n' "$@" > "${root}/status-argv"; ${status}; exit 0; fi\nprintf '%s\\n' "$@" > "${root}/argv"\n${invite}\n`,
      )
      await chmod(join(bin, 'latch'), 0o755)
    }
    // As sshd does: the login shell reads the remote command as one line.
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(done =>
      execFile(
        `/bin/${through}`,
        ['-c', ssh.REMOTE_COMMAND],
        { env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: temporary, HOME: root } },
        (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, stdout, stderr }),
      ),
    )
    // The folder the script made (macOS's mktemp may ignore TMPDIR): gone afterwards, with everything in it.
    const argv = await readFile(join(root, 'argv'), 'utf8').then(
      text => text.trim().split('\n'),
      () => [],
    )
    const folder = argv[5] ? dirname(argv[5]) : undefined
    const leftover = folder
      ? await readdir(folder).then(
          () => [folder],
          () => [],
        )
      : []
    return { ...result, root, argv, leftover }
  }

  it('prints the invitation from a private folder it then removes', async () => {
    const run = await remoteRun(`umask 077; printf '${LINK}\\n' > "$6"; echo "配对链接已写入 $6"`)
    expect(run).toMatchObject({ code: 0, stdout: `${LINK}\n`, stderr: '' })
    expect(run.leftover).toEqual([])
    expect(run.argv.slice(0, 5)).toEqual(['device', 'invite', '--scopes', ssh.INVITE_SCOPES, '--code-file'])
    expect(run.argv[5]).toMatch(/\/code$/u)
    expect(run.argv).toHaveLength(6)
  })

  it.skipIf(!process.env.SHELL?.endsWith('zsh'))('reads the same through zsh', async () => {
    const run = await remoteRun(`printf '${LINK}' > "$6"`, 'zsh')
    expect(run).toMatchObject({ code: 0, stdout: LINK })
    expect(run.leftover).toEqual([])
  })

  it('tells a Host that is not running from one without HTTPS and from another refusal, and still removes the folder', async () => {
    const running = `echo '{"status":"running","dataDir":"/x","version":"1"}'`
    const stopped = await remoteRun(`echo "没有可确认的运行中 Host。请先启动 Host。" >&2; exit 1`)
    expect(stopped).toMatchObject({ code: 5, stdout: '', stderr: '' })
    expect(stopped.argv).toHaveLength(6)
    expect(stopped.leftover).toEqual([])
    expect((await readFile(join(stopped.root, 'status-argv'), 'utf8')).trim().split('\n')).toEqual(['status', '--json'])
    // A stopped Host's message would not name HTTPS anyway; its state decides first.
    expect(await remoteRun(`echo "HTTPS ${LINK}" >&2; exit 1`)).toMatchObject({ code: 5, stdout: '' })
    const noHttps = await remoteRun(`echo "尚未配置 HTTPS 入口，无法生成手机配对码" >&2; exit 1`, 'sh', running)
    expect(noHttps).toMatchObject({ code: 6, stdout: '', stderr: '' })
    expect(noHttps.leftover).toEqual([])
    const other = await remoteRun(`echo "请求过于频繁 ${LINK}" >&2; exit 1`, 'sh', running)
    expect(other).toMatchObject({ code: 7, stdout: '', stderr: '' })
    expect(other.leftover).toEqual([])
  })

  it('exits 3 without latch on PATH', async () => {
    const run = await remoteRun(undefined)
    expect(run).toMatchObject({ code: 3, stdout: '' })
    expect(run.leftover).toEqual([])
  })

  it('probes non-interactive Linux PATHs (~/.local/bin, nvm), supports --ssh --public-key, falls back on older latch, and exits 8 on active L3', async () => {
    const key = 'B'.repeat(91)
    const tunnelLink = `http://h-${HOST_A}.localhost:4317/link/#pair=${CODE}`
    const runDual = async (installSubdir: string, body: string) => {
      const root = await directory()
      const binDir = join(root, installSubdir)
      await mkdir(binDir, { recursive: true })
      await writeFile(join(binDir, 'latch'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      return new Promise<{ code: number; stdout: string; stderr: string }>(done =>
        execFile(
          '/bin/sh',
          ['-c', ssh.buildSshInviteCommand(key)],
          { env: { PATH: '/usr/bin:/bin', HOME: root } },
          (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, stdout, stderr }),
        ),
      )
    }

    // Found in ~/.local/bin even when sshd's default PATH is /usr/bin:/bin, returning both HTTPS and SSH tunnel links.
    const dual = await runDual('.local/bin', `if [ "$3" = "--ssh" ]; then printf '${LINK}\\n${tunnelLink}\\n' > "$9"; exit 0; fi; exit 1`)
    expect(dual).toEqual({ code: 0, stdout: `${LINK}\n${tunnelLink}\n`, stderr: '' })

    // Found in ~/.nvm/versions/node/*/bin, and falls back when remote latch predates `--ssh`.
    const legacy = await runDual(
      '.nvm/versions/node/v24.22.1/bin',
      `if [ "$3" = "--ssh" ]; then echo "未知参数 --ssh" >&2; exit 1; fi; printf '${LINK}\\n' > "$6"; exit 0`,
    )
    expect(legacy).toEqual({ code: 0, stdout: `${LINK}\n`, stderr: '' })

    // Active L3 session on the remote Linux Host exits 8 (`presence-blocked`).
    const blocked = await runDual(
      '.local/bin',
      `if [ "$1" = status ]; then echo '{"status":"running"}'; exit 0; fi; echo "有完全访问会话正在运行或等你处理" >&2; exit 1`,
    )
    expect(blocked).toEqual({ code: 8, stdout: '', stderr: '' })
  })
})

/** A fake ssh: records its arguments and environment, then runs `body`. */
async function fakeSsh(body: string) {
  const root = await directory()
  const path = join(root, 'ssh')
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/argv"\nenv > "${root}/env"\n${body}\n`)
  await chmod(path, 0o755)
  return {
    path,
    argv: async () => (await readFile(join(root, 'argv'), 'utf8')).trimEnd().split('\n'),
    env: async () => readFile(join(root, 'env'), 'utf8'),
  }
}

describe('fetching an invitation over ssh', () => {
  it('returns what ssh printed, after running exactly the fixed command', async () => {
    const fake = await fakeSsh(`printf '${LINK}\\n'`)
    expect(
      await ssh.fetchInvitation({ alias: 'build-mini', sshPath: fake.path, env: { PATH: '/usr/bin:/bin', LATCH_API_KEY: 'sk-x' } }),
    ).toBe(LINK)
    expect(await fake.argv()).toEqual(ssh.sshArguments('build-mini'))
    const env = await fake.env()
    expect(env).not.toContain('LATCH_API_KEY')
    expect(env).not.toContain(CODE)
  })

  it.each([
    ['Permission denied (publickey,password).', 'ssh-login'],
    ['Enter passphrase for key: ', 'ssh-login'],
    ['Host key verification failed.', 'ssh-host-key-unknown'],
    ['No ED25519 host key is known for mini and you have requested strict checking.', 'ssh-host-key-unknown'],
    [
      '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@ Host key for mini has changed and you have requested strict checking. Host key verification failed.',
      'ssh-host-key-changed',
    ],
    ['ssh: Could not resolve hostname mini: nodename nor servname provided', 'ssh-unreachable'],
    ['ssh: connect to host mini port 22: Operation timed out', 'ssh-unreachable'],
  ])('reads ssh’s own failure (%s) as %s, never echoing it', async (stderr, code) => {
    const fake = await fakeSsh(`echo '${stderr} ${LINK}' >&2; exit 255`)
    const failure = await ssh.fetchInvitation({ alias: 'mini', sshPath: fake.path }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code })
    expect(JSON.stringify(failure) + String((failure as Error).message)).not.toContain(CODE)
    expect(String((failure as Error).message)).not.toContain(stderr)
  })

  it.each([
    [3, 'ssh-latch-missing'],
    [5, 'ssh-host-unavailable'],
    [6, 'ssh-no-https'],
    [7, 'ssh-invite-failed'],
    [4, 'ssh-failed'],
    [1, 'ssh-failed'],
  ])('maps the remote command’s exit %i to %s', async (exit, code) => {
    const fake = await fakeSsh(`echo 'raw remote text ${LINK}' >&2; exit ${exit}`)
    const failure = (await ssh.fetchInvitation({ alias: 'mini', sshPath: fake.path }).catch((error: unknown) => error)) as Error
    expect(failure).toMatchObject({ code })
    expect(failure.message).not.toContain('raw remote text')
    expect(failure.message).not.toContain(CODE)
  })

  it('refuses output that is not one line, and output past its cap', async () => {
    const twoLines = await fakeSsh(`printf 'one\\ntwo\\n'`)
    await expect(ssh.fetchInvitation({ alias: 'mini', sshPath: twoLines.path })).rejects.toMatchObject({ code: 'ssh-failed' })
    const flood = await fakeSsh(`printf '${LINK}'; head -c ${ssh.OUTPUT_LIMIT * 4} /dev/zero | tr '\\0' 'x'`)
    const failure = (await ssh.fetchInvitation({ alias: 'mini', sshPath: flood.path }).catch((error: unknown) => error)) as Error
    expect(failure).toMatchObject({ code: 'ssh-failed' })
    expect(failure.message).not.toContain(CODE)
  })

  it('stops when the addition is cancelled', async () => {
    const fake = await fakeSsh('sleep 20')
    const controller = new AbortController()
    const running = ssh.fetchInvitation({ alias: 'mini', sshPath: fake.path, signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    await expect(running).rejects.toMatchObject({ code: 'add-cancelled' })
    controller.abort()
    await expect(ssh.fetchInvitation({ alias: 'mini', sshPath: fake.path, signal: controller.signal })).rejects.toMatchObject({
      code: 'add-cancelled',
    })
  })

  it('refuses an alias it would not pass, and an ssh that is missing', async () => {
    await expect(ssh.fetchInvitation({ alias: '-oProxyCommand=x', sshPath: '/bin/echo' })).rejects.toMatchObject({ code: 'ssh-failed' })
    await expect(ssh.fetchInvitation({ alias: 'mini', sshPath: join(await directory(), 'no-ssh') })).rejects.toMatchObject({
      code: 'ssh-failed',
    })
  })

  it('fetches dual-mode invitations for user@host:port, maps exit 8 to presence-blocked and forwarding refusals to ssh-forward-failed', async () => {
    const tunnelLink = `http://h-${HOST_A}.localhost:4317/link/#pair=${CODE}`
    const dualSsh = await fakeSsh(`printf '${LINK}\\n${tunnelLink}\\n'`)
    const key = 'C'.repeat(91)
    expect(await ssh.fetchSshInvitations({ target: 'ubuntu@10.0.0.12:2222', publicKey: key, sshPath: dualSsh.path })).toEqual({
      primary: LINK,
      tunnel: tunnelLink,
    })
    const blockedSsh = await fakeSsh('exit 8')
    await expect(ssh.fetchSshInvitations({ target: 'ubuntu@10.0.0.12', publicKey: key, sshPath: blockedSsh.path })).rejects.toMatchObject({
      code: 'presence-blocked',
    })
    const noForward = await fakeSsh('echo "channel 0: open failed: administratively prohibited: open failed" >&2; exit 255')
    await expect(ssh.fetchSshInvitations({ target: 'ubuntu@10.0.0.12', sshPath: noForward.path })).rejects.toMatchObject({
      code: 'ssh-forward-failed',
    })
    await expect(ssh.fetchSshInvitations({ target: '-oProxyCommand=x', sshPath: '/bin/echo' })).rejects.toMatchObject({
      code: 'ssh-target-invalid',
    })
  })

  it('manages a private local Unix-socket SSH tunnel without opening a TCP port, coalescing connects and cleaning up on close', async () => {
    const args = ssh.tunnelArguments('ubuntu@10.0.0.12:2222', '/tmp/latch-ssh-demo/t.sock', 4317)
    expect(args).toContain('ClearAllForwardings=no')
    expect(args).not.toContain('ClearAllForwardings=yes')
    expect(args).toContain('StreamLocalBindMask=0177')
    expect(args).toContain('ExitOnForwardFailure=yes')
    expect(args.slice(-6)).toEqual(['-p', '2222', '-L', '/tmp/latch-ssh-demo/t.sock:127.0.0.1:4317', '--', 'ubuntu@10.0.0.12'])
    // Verify with real OpenSSH (`ssh -G`) that the command-line `-L` forwarding is preserved instead of cleared.
    const resolved = await new Promise<string>((done, fail) =>
      execFile('/usr/bin/ssh', ['-G', '-F', '/dev/null', '-o', 'CanonicalizeHostname=no', ...args], (error, stdout) =>
        error ? fail(error) : done(stdout),
      ),
    )
    expect(resolved).toMatch(/^clearallforwardings no$/mu)
    expect(resolved).toMatch(/^localforward \/tmp\/latch-ssh-demo\/t\.sock \[?127\.0\.0\.1\]?:4317$/mu)

    // A fake `ssh` implemented in Node that binds the Unix domain socket requested by `-L <sock>:127.0.0.1:<port>`.
    const root = await directory()
    const fakeTunnelSsh = join(root, 'fake-tunnel-ssh')
    const spawnsFile = join(root, 'spawns')
    const helperJs = join(root, 'bind.cjs')
    await writeFile(
      helperJs,
      [
        `const fs = require('node:fs')`,
        `const net = require('node:net')`,
        `fs.appendFileSync(${JSON.stringify(spawnsFile)}, '1\\n')`,
        `const idx = process.argv.indexOf('-L')`,
        `const sock = process.argv[idx + 1].split(':')[0]`,
        `const server = net.createServer(c => c.end('tunneled'))`,
        `server.listen(sock)`,
        `process.on('SIGTERM', () => server.close(() => process.exit(0)))`,
      ].join('\n'),
    )
    await writeFile(fakeTunnelSsh, `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`, { mode: 0o755 })

    const tunnel = ssh.createSshTunnel({
      target: 'ubuntu@10.0.0.12:2222',
      remotePort: 4317,
      sshPath: fakeTunnelSsh,
      readyTimeoutMs: 5_000,
    })
    cleanups.push(async () => tunnel.close())
    const [sockA, sockB] = await Promise.all([tunnel.connect(), tunnel.connect()])
    expect(sockA).toBe(sockB)
    expect(tunnel.isOpen()).toBe(true)
    const dirMode = (await lstat(dirname(sockA))).mode & 0o777
    expect(dirMode).toBe(0o700)
    expect((await readFile(spawnsFile, 'utf8')).trim().split('\n')).toHaveLength(1)

    const socketDir = dirname(sockA)
    tunnel.close()
    expect(tunnel.isOpen()).toBe(false)
    await vi.waitFor(async () => {
      await expect(lstat(socketDir)).rejects.toThrow()
    })
  })

  it('lets one caller give up on a shared tunnel start without failing the others, and stops it once nobody waits', async () => {
    // A fake `ssh` that binds the forwarded socket after a pause, so callers overlap while it starts.
    const root = await directory()
    const fakeTunnelSsh = join(root, 'fake-slow-ssh')
    const spawnsFile = join(root, 'spawns')
    const helperJs = join(root, 'bind.cjs')
    await writeFile(
      helperJs,
      [
        `const fs = require('node:fs')`,
        `const net = require('node:net')`,
        `fs.appendFileSync(${JSON.stringify(spawnsFile)}, '1\\n')`,
        `const sock = process.argv[process.argv.indexOf('-L') + 1].split(':')[0]`,
        `const server = net.createServer(c => c.end('tunneled'))`,
        `setTimeout(() => server.listen(sock), 400)`,
        `process.on('SIGTERM', () => server.close(() => process.exit(0)))`,
      ].join('\n'),
    )
    await writeFile(fakeTunnelSsh, `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`, { mode: 0o755 })
    const tunnel = ssh.createSshTunnel({ target: 'ubuntu@10.0.0.12:2222', remotePort: 4317, sshPath: fakeTunnelSsh, readyTimeoutMs: 5_000 })
    cleanups.push(async () => tunnel.close())

    // The first caller is a request that gets cancelled; the second is a probe that must not go down with it.
    const impatient = new AbortController()
    const first = tunnel.connect(impatient.signal)
    const second = tunnel.connect()
    impatient.abort()
    await expect(first).rejects.toMatchObject({ code: 'add-cancelled' })
    const socket = await second
    expect((await lstat(socket)).isSocket()).toBe(true)
    expect((await readFile(spawnsFile, 'utf8')).trim().split('\n')).toHaveLength(1)
    tunnel.close()

    // Alone, a caller that gives up takes the start with it, and the next caller gets a start of its own.
    const again = ssh.createSshTunnel({ target: 'ubuntu@10.0.0.12:2222', remotePort: 4317, sshPath: fakeTunnelSsh, readyTimeoutMs: 5_000 })
    cleanups.push(async () => again.close())
    const lone = new AbortController()
    const dropped = again.connect(lone.signal)
    lone.abort()
    await expect(dropped).rejects.toMatchObject({ code: 'add-cancelled' })
    expect((await lstat(await again.connect())).isSocket()).toBe(true)
  })

  it('keeps a multiplexed forward after the short-lived ssh client exits and cancels only its own socket', async () => {
    const dir = await directory()
    const master = join(dir, 'master')
    const owner = createNetServer()
    await new Promise<void>(resolve => owner.listen(master, resolve))
    const forwarded = createNetServer()
    const operations: string[][] = []
    const tunnel = ssh.createSshTunnel({
      target: 'box',
      remotePort: 4317,
      controlPath: master,
      readyTimeoutMs: 1000,
      spawnProcess: (_file, args) => {
        const child = new EventEmitter()
        operations.push(args)
        const op = args[args.indexOf('-O') + 1]
        const path = args[args.indexOf('-L') + 1]!.split(':')[0]!
        if (op === 'cancel') forwarded.close(() => child.emit('close', 0))
        else forwarded.listen(path, () => void chmod(path, 0o600).then(() => child.emit('close', 0)))
        return child
      },
    })
    try {
      const [a, b] = await Promise.all([tunnel.connect(), tunnel.connect()])
      expect(a).toBe(b)
      expect(tunnel.isOpen()).toBe(true)
      expect(await tunnel.connect()).toBe(a)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toEqual(expect.arrayContaining(['-O', 'forward', '-F', '/dev/null', master, a + ':127.0.0.1:4317']))
      tunnel.close()
      await vi.waitFor(async () => {
        expect(operations).toHaveLength(2)
        expect(operations[1]).toEqual(expect.arrayContaining(['-O', 'cancel', master, a + ':127.0.0.1:4317']))
        expect(forwarded.listening).toBe(false)
        expect((await lstat(master)).isSocket()).toBe(true)
        await expect(lstat(dirname(a))).rejects.toMatchObject({ code: 'ENOENT' })
      })
      await expect(tunnel.connect()).rejects.toMatchObject({ code: 'ssh-unreachable' })
    } finally {
      tunnel.close()
      if (forwarded.listening) forwarded.close()
      owner.close()
    }
  })
  it('ends a start that waits on the master’s forward as soon as the tunnel is closed', async () => {
    const dir = await directory()
    const master = join(dir, 'master')
    const owner = createNetServer()
    await new Promise<void>(resolve => owner.listen(master, resolve))
    let asked = 0
    // The forward never answers: only the tunnel's own signal can end the wait before its time is up.
    const tunnel = ssh.createSshTunnel({
      target: 'box',
      remotePort: 4317,
      controlPath: master,
      readyTimeoutMs: 8_000,
      spawnProcess: (_file: string, args: string[], options?: { signal?: AbortSignal }) => {
        const child = new EventEmitter()
        if (args[args.indexOf('-O') + 1] === 'cancel') {
          queueMicrotask(() => child.emit('close', 0))
          return child
        }
        asked += 1
        // As `spawn` does with a signal: the child is killed, and its close follows.
        options?.signal?.addEventListener('abort', () => child.emit('close', null))
        return child
      },
    })
    try {
      const waiting = tunnel.connect()
      waiting.catch(() => {})
      await vi.waitFor(() => expect(asked).toBeGreaterThan(0))
      const closedAt = Date.now()
      tunnel.close()
      // Told that the tunnel is gone, not that somebody cancelled adding a computer.
      await expect(waiting).rejects.toMatchObject({ code: 'ssh-unreachable' })
      expect(Date.now() - closedAt).toBeLessThan(2_000)
    } finally {
      tunnel.close()
      owner.close()
    }
  })
})

describe('adding over SSH in the registry', () => {
  function registry(enroll: (link: unknown, hooks: Record<string, (value: unknown) => unknown>) => Promise<unknown>) {
    const logs: string[] = []
    return {
      logs,
      created: async (userData: string) => {
        const created = computers.createComputers({
          directory: userData,
          localHostId: HOST_A,
          local: () => ({ state: 'online' }),
          openStore: () => Promise.reject(new Error('not reached')),
          makeProxy: () => {
            throw new Error('not reached')
          },
          enroll,
          parseLink: (text: string) => remote.parseComputerLink(text),
          log: (line: string) => logs.push(line),
        })
        await created.start()
        cleanups.push(async () => {
          created.stop()
          await created.settled()
        })
        return created
      },
    }
  }

  it('shows the alias while ssh runs, then the address and code, and keeps the other computer’s refusal', async () => {
    let finishRead!: (text: string) => void
    let waiting!: (state: unknown) => unknown
    let refuse!: (error: unknown) => void
    const setup = registry((_link, hooks) => {
      waiting = hooks.onWaiting!
      return new Promise((_resolve, reject) => (refuse = reject))
    })
    const list = await setup.created(await directory())
    const adding = list.add(undefined, { alias: 'build-mini', read: () => new Promise(done => (finishRead = done)) })
    expect(list.view({ full: true }).adding).toEqual({ stage: 'ssh', alias: 'build-mini' })
    // Another add waits its turn, whatever its source.
    expect(await list.add(LINK)).toMatchObject({ ok: false, error: 'add-busy' })
    finishRead(`${LINK}\n`)
    await vi.waitFor(() =>
      expect(list.view({ full: true }).adding).toEqual({
        stage: 'checking',
        alias: 'build-mini',
        origin: 'https://mini.example.ts.net:4318',
      }),
    )
    waiting({ fingerprint: 'ABCD EFGH IJKL MNOP QRST', hostId: 'b'.repeat(52) })
    expect(list.view({ full: true }).adding).toMatchObject({
      stage: 'waiting',
      alias: 'build-mini',
      fingerprint: 'ABCD EFGH IJKL MNOP QRST',
    })
    refuse(Object.assign(new Error('那台电脑拒绝了这台设备。'), { code: 'add-denied', status: 403 }))
    expect(await adding).toMatchObject({ ok: false, error: 'add-denied', message: '那台电脑拒绝了这台设备。' })
    expect(list.view({ full: true }).adding).toBeNull()
  })

  it('cancels while ssh runs, and never repeats or logs what came back', async () => {
    const enroll = vi.fn(() => Promise.reject(new Error(`unexpected ${CODE}`)))
    const setup = registry(enroll)
    const list = await setup.created(await directory())
    const cancelled = list.add(undefined, {
      alias: 'mini',
      read: signal =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(Object.assign(new Error('已取消添加'), { code: 'add-cancelled', status: 499 }))),
        ),
    })
    list.cancelAdd()
    expect(await cancelled).toMatchObject({ ok: false, error: 'add-cancelled' })

    // Not a link: main's own words, nothing of what was printed.
    const notLink = await list.add(undefined, { alias: 'mini', read: () => Promise.resolve(`hello ${CODE}`) })
    expect(notLink).toMatchObject({ ok: false, error: 'ssh-failed' })
    expect(JSON.stringify(notLink)).not.toContain(CODE)

    // A failure that is not main's own: the fixed words, and a fixed log line.
    const broken = await list.add(undefined, { alias: 'mini', read: () => Promise.reject(new Error(`boom ${LINK}`)) })
    expect(broken).toMatchObject({ ok: false, error: 'add-failed', message: '无法添加这台电脑，请重试。' })
    const enrolled = await list.add(undefined, { alias: 'mini', read: () => Promise.resolve(LINK) })
    expect(JSON.stringify(enrolled)).not.toContain(CODE)
    expect(enroll).toHaveBeenCalledTimes(1)
    expect(setup.logs.join('\n')).not.toContain(CODE)
    expect(setup.logs.join('\n')).not.toContain('boom')
  })

  it('refuses before ssh runs when the list cannot take another computer', async () => {
    const userData = await directory()
    const read = vi.fn(() => Promise.resolve(LINK))
    const created = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: () => Promise.reject(new Error('keychain locked')),
      makeProxy: () => {
        throw new Error('not reached')
      },
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: (text: string) => remote.parseComputerLink(text),
    })
    await writeFile(
      join(userData, 'computers.json'),
      JSON.stringify({
        version: 1,
        computers: [{ hostId: 'b'.repeat(52), kind: 'https', origin: 'https://b.example', name: 'b', addedAt: new Date().toISOString() }],
      }),
    )
    await created.start()
    cleanups.push(async () => {
      created.stop()
      await created.settled()
    })
    expect(await created.add(undefined, { alias: 'mini', read })).toMatchObject({ ok: false, error: 'computers-read-only' })
    expect(read).not.toHaveBeenCalled()
  })
})

describe('the SSH part of the computers preload', () => {
  async function load(href: string) {
    const invoke = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }))
    let shell: { computers: Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined> } | undefined
    runInNewContext(await readFile('apps/desktop/src/preload.cjs', 'utf8'), {
      process: { platform: 'darwin', isMainFrame: true, argv: [] },
      location: { href },
      URL,
      require: () => ({
        contextBridge: { exposeInMainWorld: (_name: string, value: typeof shell) => (shell = value) },
        ipcRenderer: { invoke, send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
        webUtils: { getPathForFile: () => '' },
      }),
    })
    return { computers: shell!.computers, invoke }
  }

  it('gives this Mac’s page alias names and HostNames only, and another computer’s page nothing', async () => {
    const local = await load('latch://app/link/')
    local.invoke.mockResolvedValueOnce({
      ok: true,
      hosts: [
        { alias: 'mini', user: 'dev', hostName: '10.0.0.2', identityFile: '~/.ssh/id' },
        { alias: 'b' },
        { alias: 'gitr', user: 'git', hidden: true },
      ],
    })
    expect(await local.computers.sshHosts!()).toEqual([
      { alias: 'mini', user: 'dev', hostName: '10.0.0.2' },
      { alias: 'b' },
      { alias: 'gitr', user: 'git', hidden: true },
    ])
    for (const bad of [
      { alias: '-oProxyCommand=x' },
      { alias: 'a', user: '$(x)' },
      { alias: 'a', user: '-l' },
      { alias: 'a', hidden: 'yes' },
    ]) {
      local.invoke.mockResolvedValueOnce({ ok: true, hosts: [{ alias: 'kept' }, bad] })
      expect(await local.computers.sshHosts!()).toEqual([])
    }
    local.invoke.mockClear()
    expect(await local.computers.addOverSsh!('-oProxyCommand=x')).toMatchObject({ ok: false })
    expect(local.invoke).not.toHaveBeenCalled()
    await local.computers.addOverSsh!('mini')
    expect(local.invoke).toHaveBeenCalledExactlyOnceWith('latch:computers:add-ssh', 'mini')
    local.invoke.mockClear()
    await local.computers.addOverSsh!('ubuntu@10.0.0.12:2222')
    expect(local.invoke).toHaveBeenCalledExactlyOnceWith('latch:computers:add-ssh', 'ubuntu@10.0.0.12:2222')
    local.invoke.mockClear()
    expect(await local.computers.addOverSsh!('ubuntu@10.0.0.12:99999')).toMatchObject({ ok: false })
    expect(local.invoke).not.toHaveBeenCalled()

    const other = await load(`latch://h-${'b'.repeat(52)}/link/`)
    expect(other.computers.sshHosts).toBeUndefined()
    expect(other.computers.addOverSsh).toBeUndefined()
  })

  it('passes an addition over SSH with its alias or direct sshTarget, before and after its address, and strips sshTarget off remote windows', async () => {
    const local = await load('latch://app/link/')
    const HOST_B = 'b'.repeat(52)
    const view = (adding: unknown, extraComputer?: Record<string, unknown>) => ({
      computers: [{ hostId: HOST_A, name: 'studio', local: true, state: 'online' }, ...(extraComputer ? [extraComputer] : [])],
      adding,
    })
    local.invoke.mockResolvedValueOnce(
      view(
        { stage: 'ssh', sshTarget: 'ubuntu@10.0.0.12:2222' },
        { hostId: HOST_B, name: 'gpu-box', local: false, state: 'online', sshTarget: 'ubuntu@10.0.0.12:2222' },
      ),
    )
    expect(await local.computers.list!()).toMatchObject({
      computers: [{ hostId: HOST_A }, { hostId: HOST_B, sshTarget: 'ubuntu@10.0.0.12:2222' }],
      adding: { stage: 'ssh', sshTarget: 'ubuntu@10.0.0.12:2222' },
    })
    local.invoke.mockResolvedValueOnce(view({ stage: 'checking', sshTarget: 'ubuntu@10.0.0.12:2222' }))
    expect(await local.computers.list!()).toMatchObject({ adding: { stage: 'checking', sshTarget: 'ubuntu@10.0.0.12:2222' } })
    local.invoke.mockResolvedValueOnce(view({ stage: 'checking', alias: 'mini', origin: 'https://mini.example' }))
    expect(await local.computers.list!()).toMatchObject({ adding: { stage: 'checking', alias: 'mini', origin: 'https://mini.example' } })

    const remotePage = await load(`latch://h-${HOST_B}/link/`)
    remotePage.invoke.mockResolvedValueOnce(
      view(null, { hostId: HOST_B, name: 'gpu-box', local: false, state: 'online', sshTarget: 'ubuntu@10.0.0.12:2222' }),
    )
    const remoteListed = (await remotePage.computers.list!()) as { computers: Array<Record<string, unknown>> }
    expect(remoteListed.computers[1]).not.toHaveProperty('sshTarget')

    for (const bad of [{ stage: 'ssh' }, { stage: 'ssh', alias: 'a b' }, { stage: 'ssh', alias: 'mini', origin: 'https://x.example' }]) {
      local.invoke.mockResolvedValueOnce(view(bad))
      expect(await local.computers.list!()).toBeUndefined()
    }

    // Interactive SSH prompt validation in preload: passes valid host-key & password prompts, rejects malformed prompts or non-ssh stages.
    local.invoke.mockResolvedValueOnce(
      view({
        stage: 'ssh',
        sshTarget: 'ubuntu@10.0.0.12',
        prompt: { id: 'ask_1', kind: 'host-key', keyFingerprint: 'ED25519 SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU' },
      }),
    )
    expect(await local.computers.list!()).toMatchObject({
      adding: {
        stage: 'ssh',
        prompt: { id: 'ask_1', kind: 'host-key', keyFingerprint: 'ED25519 SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU' },
      },
    })
    local.invoke.mockResolvedValueOnce(
      view({
        stage: 'ssh',
        sshTarget: 'ubuntu@10.0.0.12',
        prompt: { id: 'ask_2', kind: 'password', retry: true, canBootstrapKey: true },
      }),
    )
    expect(await local.computers.list!()).toMatchObject({
      adding: {
        stage: 'ssh',
        prompt: { id: 'ask_2', kind: 'password', retry: true, canBootstrapKey: true },
      },
    })
    local.invoke.mockResolvedValueOnce(
      view({ stage: 'ssh', sshTarget: 'alice@mac-mini.local', prompt: { id: 'ask_3', kind: 'macos-install', retry: true } }),
    )
    expect(await local.computers.list!()).toMatchObject({
      adding: {
        stage: 'ssh',
        prompt: { id: 'ask_3', kind: 'macos-install', retry: true },
      },
    })
    for (const badPrompt of [
      { stage: 'checking', sshTarget: 'ubuntu@10.0.0.12', prompt: { id: 'ask_1', kind: 'password' } },
      { stage: 'ssh', sshTarget: 'ubuntu@10.0.0.12', prompt: { id: 'bad', kind: 'password' } },
      { stage: 'ssh', sshTarget: 'ubuntu@10.0.0.12', prompt: { id: 'ask_1', kind: 'host-key', keyFingerprint: 'not-a-fingerprint' } },
    ]) {
      local.invoke.mockResolvedValueOnce(view(badPrompt))
      expect(await local.computers.list!()).toBeUndefined()
    }

    local.invoke.mockClear()
    local.invoke.mockResolvedValue({ ok: true })
    await (local.computers as unknown as { answerSshPrompt: (id: string, input: unknown) => Promise<unknown> }).answerSshPrompt('ask_2', {
      secret: 'hunter2',
      installKey: true,
    })
    expect(local.invoke).toHaveBeenCalledExactlyOnceWith('latch:computers:ssh-prompt', 'ask_2', {
      secret: 'hunter2',
      installKey: true,
    })
    local.invoke.mockClear()
    expect(
      await (local.computers as unknown as { answerSshPrompt: (id: string, input: unknown) => Promise<unknown> }).answerSshPrompt(
        'invalid-id',
        { secret: 'x' },
      ),
    ).toMatchObject({ ok: false })
    expect(local.invoke).not.toHaveBeenCalled()
    expect((remotePage.computers as Record<string, unknown>).answerSshPrompt).toBeUndefined()
    expect((remotePage.computers as Record<string, unknown>).subscribeDiscoveredSsh).toBeUndefined()

    // PATH_PROBE orders user ~/.local/bin and version managers ahead of system /Applications and /opt/homebrew/bin.
    const inviteScript = ssh.buildSshInviteCommand()
    expect(inviteScript.indexOf('/opt/homebrew/bin')).toBeLessThan(inviteScript.indexOf('/Applications/Latch.app/Contents/Resources/bin'))
    expect(inviteScript.indexOf('/Applications/Latch.app/Contents/Resources/bin')).toBeLessThan(inviteScript.indexOf('$HOME/.mise/shims'))
    expect(inviteScript.indexOf('$HOME/.mise/shims')).toBeLessThan(inviteScript.indexOf('$HOME/.local/bin'))
  })

  it('bridges interactive host-key and password prompts via SSH_ASKPASS and bootstraps a safeStorage-encrypted Ed25519 key', async () => {
    const seen = {}
    expect(
      ssh.classifySshPrompt(
        "The authenticity of host '10.0.0.12' can't be established.\nED25519 key fingerprint is SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ",
        seen,
      ),
    ).toEqual({
      kind: 'host-key',
      keyFingerprint: 'ED25519 SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
    })
    expect(ssh.classifySshPrompt('Are you sure you want to continue connecting (yes/no)?', seen)).toBeUndefined()
    expect(ssh.classifySshPrompt("ubuntu@10.0.0.12's password: ", seen)).toEqual({ kind: 'password', retry: false })
    expect(ssh.classifySshPrompt("ubuntu@10.0.0.12's password: ", seen)).toEqual({ kind: 'password', retry: true })
    expect(ssh.classifySshPrompt("Enter passphrase for key '/Users/me/.ssh/id_ed25519': ", seen)).toEqual({
      kind: 'passphrase',
      retry: false,
    })
    expect(ssh.classifySshPrompt('Verification code: ', seen)).toEqual({ kind: 'otp', retry: false })

    const root = await directory()
    const sshDir = join(root, 'latch-ssh')
    const remoteAuthKeys = join(root, 'remote-authorized-keys')
    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        const text = buf.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
        return text.slice(4)
      },
    }

    // Generate encrypted managed SSH key via real system ssh-keygen + POSIX FIFO askpass bridge!
    const managed = await ssh.ensureManagedSshKey({
      directory: sshDir,
      safeStorage: fakeSafeStorage,
      sshKeygenPath: '/usr/bin/ssh-keygen',
    })
    expect(managed.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ latch-desktop$/u)
    expect((await lstat(managed.identityFile)).mode & 0o777).toBe(0o600)
    // Verify the private key on disk is genuinely encrypted (cannot be read with an empty passphrase).
    const { execFileSync } = await import('node:child_process')
    expect(() => execFileSync('/usr/bin/ssh-keygen', ['-y', '-P', '', '-f', managed.identityFile], { stdio: 'pipe' })).toThrow()

    // Fake ssh that:
    // 1. On `-O exit`, exits 0.
    // 2. On AUTHORIZED_KEY_COMMAND, writes stdin to `remoteAuthKeys`.
    // 3. On interactive invite fetch, invokes `$SSH_ASKPASS` twice (host-key -> password) and outputs dual-mode links.
    const tunnelLink = `http://h-${HOST_A}.localhost:4317/link/#pair=${CODE}`
    const interactiveFake = await fakeSsh(
      [
        'for a in "$@"; do',
        '  if [ "$a" = "exit" ]; then exit 0; fi',
        'done',
        'case "$*" in',
        '  *authorized_keys*)',
        `    cat > "${remoteAuthKeys}"`,
        '    exit 0',
        '    ;;',
        'esac',
        'ans1=$("$SSH_ASKPASS" "ED25519 key fingerprint is SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU. Are you sure you want to continue connecting (yes/no/[fingerprint])? ")',
        '[ "$ans1" = "yes" ] || exit 255',
        'ans2=$("$SSH_ASKPASS" "ubuntu@10.0.0.12 password: ")',
        '[ "$ans2" = "correct-horse-battery" ] || { echo "Permission denied" >&2; exit 255; }',
        `printf '${LINK}\\n${tunnelLink}\\n'`,
      ].join('\n'),
    )

    const prompts: unknown[] = []
    const fetched = await ssh.fetchSshInvitations({
      target: 'ubuntu@10.0.0.12:2222',
      publicKey: 'C'.repeat(91),
      sshPath: interactiveFake.path,
      managedSsh: { directory: sshDir, safeStorage: fakeSafeStorage },
      onPrompt: async (prompt: { kind: string }) => {
        prompts.push(prompt)
        if (prompt.kind === 'host-key') return { accept: true }
        return { secret: 'correct-horse-battery', installKey: true }
      },
    })
    await fetched.closeControlMaster?.()

    expect(prompts).toEqual([
      { kind: 'host-key', keyFingerprint: 'ED25519 SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU' },
      { kind: 'password', retry: false, canBootstrapKey: true },
    ])
    expect(fetched).toMatchObject({
      primary: LINK,
      tunnel: tunnelLink,
      managedKeyInstalled: true,
    })
    expect((await readFile(remoteAuthKeys, 'utf8')).trim()).toBe(managed.publicKey)

    // Verify `createSshTunnel` with `managedSsh` automatically unlocks the encrypted key via `SSH_ASKPASS`.
    const fakeManagedTunnelSsh = join(root, 'fake-managed-tunnel-ssh')
    const helperJs = join(root, 'managed-tunnel.cjs')
    const expectedPass = managed.passphraseProvider()
    await writeFile(
      helperJs,
      [
        `const { execFileSync } = require('node:child_process')`,
        `const net = require('node:net')`,
        `const iIdx = process.argv.indexOf('-i')`,
        `if (iIdx < 0 || process.argv[iIdx + 1] !== ${JSON.stringify(managed.identityFile)}) process.exit(255)`,
        `const got = execFileSync(process.env.SSH_ASKPASS, ["Enter passphrase for key '" + process.argv[iIdx + 1] + "': "]).toString().trim()`,
        `if (got !== ${JSON.stringify(expectedPass)}) process.exit(255)`,
        `const lIdx = process.argv.indexOf('-L')`,
        `const sock = process.argv[lIdx + 1].split(':')[0]`,
        `const server = net.createServer(c => c.end('ok'))`,
        `server.listen(sock)`,
        `process.on('SIGTERM', () => server.close(() => process.exit(0)))`,
      ].join('\n'),
    )
    await writeFile(fakeManagedTunnelSsh, `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`, { mode: 0o755 })

    const tunnel = ssh.createSshTunnel({
      target: 'ubuntu@10.0.0.12:2222',
      remotePort: 4317,
      managedSsh: { directory: sshDir, safeStorage: fakeSafeStorage },
      sshPath: fakeManagedTunnelSsh,
      readyTimeoutMs: 5_000,
    })
    cleanups.push(async () => tunnel.close())
    const sock = await tunnel.connect()
    expect((await lstat(sock)).isSocket()).toBe(true)
    tunnel.close()
  })

  it('probes standard macOS Latch.app bundle paths while letting ~/.local/bin override, and distinguishes Connection refused', async () => {
    const root = await directory()
    const fakeHome = join(root, 'home')
    const userAppBin = join(fakeHome, 'Applications/Latch.app/Contents/Resources/bin')
    const localBin = join(fakeHome, '.local/bin')
    await mkdir(userAppBin, { recursive: true })
    await writeFile(join(userAppBin, 'latch'), '#!/bin/sh\nprintf "from-user-app\\n"\n', { mode: 0o755 })

    const cmd = ssh.buildSshInviteCommand()
    expect(cmd).toContain('/Applications/Latch.app/Contents/Resources/bin')
    expect(cmd).toContain('"$HOME/Applications/Latch.app/Contents/Resources/bin"')

    // Execute PATH_PROBE in a minimal non-interactive shell: finds ~/Applications/Latch.app automatically,
    // and prefers ~/.local/bin/latch when explicitly linked.
    const { PATH_PROBE } = require('../src/ssh-computers.cjs') as { PATH_PROBE: string }
    const runProbe = () =>
      new Promise<string>((resolveProbe, rejectProbe) => {
        execFile('/bin/sh', ['-c', `${PATH_PROBE}; latch`], { env: { HOME: fakeHome, PATH: '/usr/bin:/bin' } }, (err, stdout) =>
          err ? rejectProbe(err) : resolveProbe(stdout.trim()),
        )
      })
    expect(await runProbe()).toBe('from-user-app')

    await mkdir(localBin, { recursive: true })
    await writeFile(join(localBin, 'latch'), '#!/bin/sh\nprintf "from-local-bin\\n"\n', { mode: 0o755 })
    expect(await runProbe()).toBe('from-local-bin')

    // Port 22 actively refusing connections maps to `ssh-refused` instead of generic `ssh-unreachable`.
    const refusedSsh = join(root, 'fake-refused-ssh')
    await writeFile(refusedSsh, '#!/bin/sh\necho "ssh: connect to host mac-mini.local port 22: Connection refused" >&2\nexit 255\n', {
      mode: 0o755,
    })
    await expect(
      ssh.fetchSshInvitations({
        target: 'alice@mac-mini.local',
        sshPath: refusedSsh,
      }),
    ).rejects.toMatchObject({ code: 'ssh-refused' })
  })
})
