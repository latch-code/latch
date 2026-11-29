import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { compareReleaseVersions, releaseVersionSchema } from '../npm-source.ts'
import { checkedBundleBytes, parseCatalog } from '../plugin-external-reader.ts'
import { pluginManifestSchema } from '../plugin-packages.ts'
import { readPluginProject } from '../plugin-project.ts'
import { PLUGIN_CLI_PACKAGE, PLUGIN_NPM_VERSION } from './npm-packages.ts'
import {
  isTemplate,
  npmNameFor,
  pluginManifest,
  pluginProject,
  projectId,
  TEMPLATES,
  templateManifest,
  workspaceProject,
} from './templates.ts'
import { pluginTypes, TYPES_FILE } from './types.ts'

export interface CliIo {
  cwd: string
  out(line: string): void
  err(line: string): void
}

type Checked = Awaited<ReturnType<typeof readPluginProject>>
const CATALOG = 'latch.catalog.json'
const BUNDLE_SUFFIX = '.latch-plugin.json'
const HELP = `latch-plugin ${PLUGIN_NPM_VERSION}：Latch 插件工程的脚手架、检查与打包

  latch-plugin init <目录> [--id <id>] [--name <名称>] [--template <模板>] [--workspace]
                                               模板：${TEMPLATES.join('、')}，默认 basic
  latch-plugin types [目录]                    按 latch-plugin.json 写 ${TYPES_FILE}
  latch-plugin check [目录]
  latch-plugin pack [目录] [--out <目录>]      默认写到 <目录>/releases
  latch-plugin catalog [根目录] [--check]      收录 releases/ 与 plugins/*/releases/ 里的包`

class UsageError extends Error {}
type BundleEntry = {
  id: string
  bundle: string
  sha256: string
  version: string
  name: string
  description?: string
}
/** Only what the CLI reads from the project's package.json; the rest is the author's. */
const projectSchema = z.object({ name: z.string().optional(), version: z.string().optional() })
/** Entries are kept as they are; `parseCatalog` checks the whole file before it is written. */
const catalogDocument = z.object({ plugins: z.array(z.record(z.string(), z.unknown())) })

function parse(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [],
    flags = new Map<string, string | true>()
  const valued = new Set(['--id', '--name', '--out', '--template'])
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === undefined) break
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals),
      inline = equals === -1 ? undefined : arg.slice(equals + 1)
    if (flags.has(name)) throw new UsageError(`${name} 只能指定一次`)
    if (valued.has(name)) {
      const value = inline ?? argv[++index]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} 需要一个值`)
      flags.set(name, value)
    } else if (['--workspace', '--check', '--help', '--version'].includes(name) && inline === undefined) flags.set(name, true)
    else throw new UsageError(`不认识的选项 ${name}`)
  }
  return { positional, flags }
}

const text = (value: string | true | undefined) => (typeof value === 'string' ? value : undefined)
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    info => info.isFile(),
    () => false,
  )
const describe = (cause: unknown) =>
  cause instanceof AppError ? `${cause.message}（${cause.code}）` : cause instanceof Error ? cause.message : String(cause)

async function readJson(path: string): Promise<unknown> {
  const bytes = await readFile(path).catch(() => undefined)
  if (!bytes) return undefined
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error(`${basename(path)} 不是有效的 JSON`)
  }
}

async function init(target: string | undefined, flags: Map<string, string | true>, io: CliIo): Promise<number> {
  if (!target) throw new UsageError('init 需要目标目录')
  const directory = resolve(io.cwd, target)
  const entries = await readdir(directory).catch(() => [])
  if (entries.length) throw new Error(`${directory} 已有文件，请选择空目录`)
  const id = text(flags.get('--id')) ?? projectId(basename(directory))
  const name = text(flags.get('--name')) ?? id
  const template = text(flags.get('--template')) ?? 'basic'
  if (!isTemplate(template)) throw new UsageError(`没有模板 ${template}，可用：${TEMPLATES.join('、')}`)
  const names = { id, name, npmName: npmNameFor(id) }
  // The Host's own schema decides whether the ID and name can be loaded.
  const manifest = pluginManifestSchema.safeParse(pluginManifest(names))
  if (!manifest.success) throw new Error(`插件 ID 或名称不符合 Latch 的规则（ID 只能用字母、数字、_ 与 -，至多 64 个字符）：${id}`)
  // A package with pages shows its name on the confirmation sheet, which allows fewer characters.
  const pages = templateManifest(template, names)
  if ('apps' in pages && !pluginManifestSchema.safeParse(pages).success)
    throw new Error(`带页面的插件名称不能包含「」『』、冒号或换行，至多 80 个字符：${name}`)
  const files = flags.has('--workspace') ? workspaceProject(names, template) : pluginProject(names, template)
  for (const [path, content] of Object.entries(files)) {
    const file = join(directory, ...path.split('/'))
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content, { flag: 'wx' })
  }
  io.out(`已创建 ${directory}（插件 ${id}，模板 ${template}）`)
  io.out('下一步：npm install && npm run build && npm run check')
  return 0
}

const PLUGIN_MANIFEST = 'latch-plugin.json'
const APP_MANIFEST = 'latch-app.json'

/** Problems with friendly wording first, then everything the Host's reader refuses. No rule here is the CLI's own. */
async function inspect(directory: string): Promise<{ problems: string[]; checked?: Checked; npmName?: string }> {
  const problems: string[] = []
  const plugin = await exists(join(directory, PLUGIN_MANIFEST)),
    app = await exists(join(directory, APP_MANIFEST))
  if (plugin && app) return { problems: [`${PLUGIN_MANIFEST} 与 ${APP_MANIFEST} 只能有一个：插件包用前者，页面工程用后者`] }
  const name = app ? APP_MANIFEST : PLUGIN_MANIFEST
  let value: unknown
  try {
    value = await readJson(join(directory, name))
  } catch (cause) {
    return { problems: [describe(cause)] }
  }
  if (value === undefined) return { problems: [`缺少 ${PLUGIN_MANIFEST}（页面工程为 ${APP_MANIFEST}）`] }
  const packed = typeof value === 'object' && value !== null && ('manifest' in value || 'bundle' in value)
  if (packed && app) problems.push(`${APP_MANIFEST} 是页面声明，不能是导出的插件包`)
  const parsed = packed ? undefined : pluginManifestSchema.safeParse(value)
  if (parsed && !parsed.success)
    for (const issue of parsed.error.issues) problems.push(`${name} ${issue.path.join('.') || '(根)'}：${issue.message}`)
  const manifest = parsed?.success ? parsed.data : undefined
  if (manifest && !releaseVersionSchema.safeParse(manifest.version).success)
    problems.push(`version 必须是 SemVer 发行版本号，例如 1.2.3：${manifest.version}`)
  // What the Host's reader requires of a page declaration; Latch builds the page from these sources itself.
  const pages = manifest?.formatVersion === 2 ? (manifest.apps ?? []) : []
  if (manifest && app && (manifest.formatVersion !== 2 || !pages.length || manifest.host.length || manifest.panels.length))
    problems.push(`${APP_MANIFEST} 需要 formatVersion 2 与 apps，不能有 host 或 panels`)
  if (manifest) {
    const declared = [
      ...manifest.host.map(file => ({ file, built: true })),
      ...manifest.skills.map(skill => ({ file: skill.file, built: false })),
      ...manifest.panels.map(panel => ({ file: panel.entry, built: true })),
      ...pages.map(page => ({ file: page.entry, built: false })),
    ]
    for (const { file, built } of declared)
      if (!(await exists(join(directory, file)))) problems.push(`缺少 ${file}${built ? '：先运行 npm run build' : ''}`)
  }
  const project = projectSchema.safeParse(await readJson(join(directory, 'package.json')).catch(() => undefined)).data
  if (manifest && project?.version !== undefined && project.version !== manifest.version)
    problems.push(`package.json 的 version（${project.version}）与 ${name} 的 version（${manifest.version}）不同`)
  if (problems.length) return { problems }
  try {
    const checked = await readPluginProject(directory)
    return { problems, checked, ...(project?.name ? { npmName: project.name } : {}) }
  } catch (cause) {
    return { problems: [describe(cause)] }
  }
}

function report(problems: string[], io: CliIo): number {
  io.err(`发现 ${problems.length} 个问题：`)
  for (const problem of problems) io.err(`  - ${problem}`)
  return 1
}

async function check(target: string | undefined, io: CliIo): Promise<number> {
  const directory = resolve(io.cwd, target ?? '.')
  const { problems, checked } = await inspect(directory)
  if (!checked) return report(problems, io)
  const { manifest } = checked.bundle
  io.out(`检查通过：${manifest.id} ${manifest.version}，${checked.bundle.files.length} 个文件`)
  io.out(`修订 ${checked.revision}`)
  if (checked.executionHash) io.out(`执行摘要 ${checked.executionHash}（含可执行代码，首次应用需在 Mac 上确认）`)
  // Only a warning: the file types the author's own code, and Latch never reads it.
  const generated = await readFile(join(directory, TYPES_FILE), 'utf8').catch(() => undefined)
  if (generated !== undefined && generated !== pluginTypes(manifest))
    io.err(`提示：${TYPES_FILE} 与清单不一致，运行 latch-plugin types 更新`)
  return 0
}

async function types(target: string | undefined, io: CliIo): Promise<number> {
  const directory = resolve(io.cwd, target ?? '.')
  const name = (await exists(join(directory, APP_MANIFEST))) ? APP_MANIFEST : PLUGIN_MANIFEST
  let value: unknown
  try {
    value = await readJson(join(directory, name))
  } catch (cause) {
    return report([describe(cause)], io)
  }
  if (value === undefined) return report([`缺少 ${PLUGIN_MANIFEST}（页面工程为 ${APP_MANIFEST}）`], io)
  const parsed = pluginManifestSchema.safeParse(value)
  if (!parsed.success)
    return report(
      parsed.error.issues.map(issue => `${name} ${issue.path.join('.') || '(根)'}：${issue.message}`),
      io,
    )
  const file = join(directory, TYPES_FILE)
  const content = pluginTypes(parsed.data)
  if ((await readFile(file, 'utf8').catch(() => undefined)) === content) {
    io.out(`${TYPES_FILE} 是最新的`)
    return 0
  }
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, content)
  io.out(`已写入 ${TYPES_FILE}`)
  return 0
}

async function pack(target: string | undefined, flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const directory = resolve(io.cwd, target ?? '.')
  const { problems, checked, npmName } = await inspect(directory)
  if (!checked) return report(problems, io)
  if (!npmName) return report(['package.json 需要 name：它是 npm 包名'], io)
  const { manifest } = checked.bundle
  // The same text 导出 downloads; the file 「导入文件…」 and a catalog read must give the same revision back.
  const bytes = Buffer.from(JSON.stringify(checked.bundle, null, 2) + '\n')
  if (checkedBundleBytes(bytes).revision !== checked.revision) throw new Error('打包结果与检查结果不一致')
  const out = resolve(directory, text(flags.get('--out')) ?? 'releases')
  const file = join(out, `${manifest.id}-${manifest.version}${BUNDLE_SUFFIX}`)
  await mkdir(join(out, 'npm'), { recursive: true })
  await writeFile(file, bytes)
  await writeFile(
    join(out, 'npm', 'package.json'),
    JSON.stringify({ name: npmName, version: manifest.version, description: manifest.description, files: ['latch-plugin.json'] }, null, 2)
      + '\n',
  )
  await writeFile(join(out, 'npm', 'latch-plugin.json'), bytes)
  io.out(`已打包 ${relative(io.cwd, file) || file}`)
  io.out(`npm 包 ${relative(io.cwd, join(out, 'npm')) || '.'}（${npmName}@${manifest.version}）`)
  io.out(`sha256 ${sha256(bytes)}`)
  return 0
}

const bundlesIn = async (directory: string) =>
  (await readdir(directory, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isFile() && entry.name.endsWith(BUNDLE_SUFFIX))
    .map(entry => join(directory, entry.name))

async function releaseFiles(root: string): Promise<string[]> {
  const plugins = (await readdir(join(root, 'plugins'), { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory())
  const files = [
    await bundlesIn(join(root, 'releases')),
    ...(await Promise.all(plugins.map(entry => bundlesIn(join(root, 'plugins', entry.name, 'releases'))))),
  ]
  return files.flat().toSorted()
}

async function catalog(target: string | undefined, flags: Map<string, string | true>, io: CliIo): Promise<number> {
  const root = resolve(io.cwd, target ?? '.')
  const latest = new Map<string, BundleEntry>()
  const problems: string[] = []
  for (const file of await releaseFiles(root)) {
    const bytes = await readFile(file)
    const path = relative(root, file).split(sep).join('/')
    let checked
    try {
      checked = checkedBundleBytes(bytes)
    } catch (cause) {
      problems.push(`${path}：${describe(cause)}`)
      continue
    }
    const { id, version, name, description } = checked.bundle.manifest
    const current = latest.get(id)
    if (current && compareReleaseVersions(version, current.version) !== 1) continue
    latest.set(id, { id, bundle: path, sha256: sha256(bytes), version, name, ...(description ? { description } : {}) })
  }
  if (problems.length) return report(problems, io)
  const catalogPath = join(root, CATALOG)
  const before = await readFile(catalogPath).catch(() => undefined)
  let existing: Array<Record<string, unknown>> = []
  if (before) {
    let document: unknown
    try {
      document = JSON.parse(before.toString('utf8'))
    } catch {
      return report([`${CATALOG} 不是有效的 JSON`], io)
    }
    const parsed = catalogDocument.safeParse(document)
    if (!parsed.success) return report([`${CATALOG} 缺少 plugins 列表`], io)
    existing = parsed.data.plugins
  }
  if (!latest.size && !existing.length) return report(['没有找到打包好的插件：先在插件目录运行 latch-plugin pack'], io)
  const plugins = existing.map(entry => {
    const update = typeof entry.id === 'string' ? latest.get(entry.id) : undefined
    if (!update) return entry
    if ('folder' in entry) throw new Error(`${CATALOG} 里的 ${update.id} 是源码目录条目，不能同时收录打包文件`)
    latest.delete(update.id)
    const kept = { ...entry }
    delete kept.description
    return { ...kept, ...update }
  })
  plugins.push(...latest.values())
  const bytes = Buffer.from(JSON.stringify({ formatVersion: 1, plugins }, null, 2) + '\n')
  // What every source reads the catalog with; a bundle entry's file and digest were read above.
  try {
    parseCatalog(bytes)
  } catch (cause) {
    return report([`生成的 ${CATALOG} 不符合 Latch 的规则：${describe(cause)}`], io)
  }
  if (flags.has('--check')) {
    if (before?.equals(bytes)) {
      io.out(`${CATALOG} 是最新的（${plugins.length} 个插件）`)
      return 0
    }
    return report([`${CATALOG} 已过期：运行 latch-plugin catalog 更新`], io)
  }
  await writeFile(catalogPath, bytes)
  io.out(`已写入 ${relative(io.cwd, catalogPath) || CATALOG}（${plugins.length} 个插件）`)
  return 0
}

/** Runs one command and returns the exit code: 0 done, 1 problems found, 2 a usage error. */
export async function runPluginCli(argv: string[], io: CliIo): Promise<number> {
  try {
    const [command, ...rest] = argv
    const { positional, flags } = parse(rest)
    if (command === '--version' || flags.has('--version')) {
      io.out(`${PLUGIN_CLI_PACKAGE} ${PLUGIN_NPM_VERSION}`)
      return 0
    }
    if (!command || command === '--help' || command === 'help' || flags.has('--help')) {
      io.out(HELP)
      return command ? 0 : 2
    }
    if (positional.length > 1) throw new UsageError(`${command} 只接受一个目录`)
    const [target] = positional
    switch (command) {
      case 'init':
        return await init(target, flags, io)
      case 'types':
        return await types(target, io)
      case 'check':
        return await check(target, io)
      case 'pack':
        return await pack(target, flags, io)
      case 'catalog':
        return await catalog(target, flags, io)
      default:
        throw new UsageError(`不认识的命令 ${command}`)
    }
  } catch (cause) {
    io.err(describe(cause))
    if (cause instanceof UsageError) {
      io.err(HELP)
      return 2
    }
    return 1
  }
}
