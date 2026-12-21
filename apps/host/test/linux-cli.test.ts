import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { stageLinuxCli } from '../scripts/build-linux-cli.ts'
import { npm } from '../scripts/npm-stage.ts'
import { findCodeRoot } from '../src/paths.ts'

const run = promisify(execFile)

it.skipIf(process.platform === 'win32')(
  'installs the Linux Host CLI from its offline tarball alone and finds its own code, outside the source tree',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-linux-cli-'))
    try {
      const prefix = join(root, 'install')
      const web = join(root, 'web')
      await mkdir(web)
      await writeFile(join(web, 'index.html'), '<html data-latch-distribution="source"></html>')
      const packed = await stageLinuxCli(join(root, 'pack'), web)
      const bytes = await readFile(packed.tarball)
      expect(JSON.parse(await readFile(packed.manifest, 'utf8'))).toMatchObject({
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        filename: packed.filename,
      })
      await mkdir(prefix)
      const supported = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)
      const install = () => npm(['install', '--global', '--prefix', prefix, packed.tarball], root)
      const installed = supported ? join(prefix, 'lib/node_modules/@latch-code/cli') : join(root, 'ssh-install')
      if (supported) {
        await install()
        expect(await realpath(join(prefix, 'bin/latch'))).toBe(await realpath(join(installed, 'bin/latch')))
      } else {
        await expect(install()).rejects.toMatchObject({ stderr: expect.stringContaining('EBADPLATFORM') })
        // The desktop installs the same artifact without npm. Its JS entry can also be checked on the Mac.
        await mkdir(installed)
        await run('tar', ['-xzf', packed.tarball, '--strip-components=1', '-C', installed])
      }
      expect(findCodeRoot(join(installed, 'dist'))).toBe(await realpath(installed))
      const files = await readdir(installed, { recursive: true })
      for (const path of files)
        expect(path).not.toMatch(
          /(^|\/)(?:node_modules|apps|packages|src|test|e2e|\.runtime[^/]*|electron|latch-pty|latch-presence)(\/|$)|\.(?:swift|dmg|app|map)$/iu,
        )
      for (const arch of ['arm64', 'x64']) {
        const binary = join(installed, `dist/native/latch-native-tls-${arch}`)
        expect((await lstat(binary)).mode & 0o100).toBe(0o100)
        expect((await readFile(binary)).readUInt16LE(18)).toBe(arch === 'arm64' ? 183 : 62)
      }
      const data = join(root, 'data')
      const cli = async (...args: string[]) =>
        (
          await run(process.execPath, ['--disable-sigusr1', join(installed, 'dist/latch.js'), ...args, '--data-dir', data], {
            cwd: root,
            env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
          })
        ).stdout
      expect(await cli('--version')).toMatch(/^Latch \d+\.\d+\.\d+/u)
      expect(JSON.parse(await cli('status', '--json'))).toMatchObject({ status: 'stopped', dataDir: data })
      await expect(lstat(data)).rejects.toMatchObject({ code: 'ENOENT' })
      if (supported) {
        const workspace = join(root, 'workspace')
        await mkdir(workspace)
        try {
          expect(JSON.parse(await cli('host', 'start', '--daemon', '--workspace', workspace, '--port', '0', '--json'))).toMatchObject({
            status: 'started',
          })
          const status = JSON.parse(await cli('status', '--json')) as { hostId: string; loopbackPort: number }
          expect(status).toMatchObject({ status: 'running', runtime: { headless: true, platform: 'linux' }, needsRestart: false })
          expect(status.loopbackPort).toBeGreaterThan(0)
          expect(Array.isArray(JSON.parse(await cli('harness', 'list', '--json', '--expect-host=' + status.hostId)))).toBe(true)
          expect(JSON.parse(await cli('provider', 'list', '--json'))).toEqual([])
        } finally {
          await cli('stop')
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  120000,
)
