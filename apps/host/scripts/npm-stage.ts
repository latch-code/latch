import { execFile } from 'node:child_process'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { REPOSITORY_ROOT } from './host-bundle.ts'

const run = promisify(execFile)

/**
 * npm with nothing from the person or from pnpm: pnpm hands its scripts npm_config_* variables, and a user .npmrc could
 * name a registry or a token. An empty user config, a fresh cache and --offline keep `npm pack` and the test installs
 * from the network.
 */
export async function npm(args: string[], cwd: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'latch-npm-'))
  try {
    await writeFile(join(home, 'npmrc'), '')
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/iu.test(name)))
    const { stdout } = await run(
      'npm',
      [
        ...args,
        '--offline',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        `--userconfig=${join(home, 'npmrc')}`,
        `--cache=${join(home, 'cache')}`,
      ],
      { cwd, env: { ...env, HOME: home }, maxBuffer: 16 * 1024 * 1024 },
    )
    return stdout
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** `npm pack` of a staged directory into `destination`; returns the tarball's path. */
export async function npmPack(directory: string, destination: string): Promise<string> {
  const [packed] = z
    .array(z.object({ filename: z.string() }))
    .parse(JSON.parse(await npm(['pack', directory, '--json', `--pack-destination=${destination}`], destination)))
  if (!packed?.filename) throw new Error('npm pack 没有报告压缩包')
  return join(destination, packed.filename)
}

export async function copyLicense(directory: string): Promise<void> {
  await copyFile(join(REPOSITORY_ROOT, 'LICENSE'), join(directory, 'LICENSE'))
}

/** Whether a script module is the process's entry point rather than imported by a test. */
export const isMain = (url: string) => process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(url)

export async function copyBundledLicenses(inputs: string[], root: string): Promise<void> {
  const packages = new Set<string>()
  for (const input of inputs) {
    if (!input.includes('node_modules/')) continue
    let folder = dirname(resolve(REPOSITORY_ROOT, input))
    while (folder.includes('/node_modules/')) {
      const metadata = await readFile(join(folder, 'package.json'), 'utf8').then(
        text => JSON.parse(text) as { name?: unknown; version?: unknown },
        () => undefined,
      )
      if (metadata && typeof metadata.name === 'string' && typeof metadata.version === 'string') {
        packages.add(folder)
        break
      }
      folder = dirname(folder)
    }
  }
  for (const folder of packages) {
    const value = z
      .object({ name: z.string(), version: z.string() })
      .parse(JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')))
    const destination = join(root, 'licenses/bundled', `${value.name.replaceAll('/', '__')}@${value.version}`)
    await mkdir(destination, { recursive: true })
    for (const name of await readdir(folder))
      if (/^(?:licen[sc]e|copying|notice)(?:\.|$)/iu.test(name)) await cp(join(folder, name), join(destination, name), { recursive: true })
  }
}
