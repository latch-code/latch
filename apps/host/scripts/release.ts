import { execFile, spawn } from 'node:child_process'
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { releaseSigning, writeArtifacts } from './desktop-release.ts'
import { REPOSITORY_ROOT } from './host-bundle.ts'
import { releasePage } from './release-page.ts'
import {
  agreedVersion,
  checkTag,
  checkUnreleased,
  draftCommands,
  RELEASE_ARCH,
  RELEASE_FILES,
  RELEASE_RECORD,
  ReleaseRecord,
  tagOf,
  VERSION_MANIFESTS,
  withVersion,
} from './release-plan.ts'
import {
  checkReleaseKey,
  FEED_VALID_DAYS,
  feedRelease,
  NOTES_LIMIT,
  readFeed,
  readReleaseKey,
  RELEASE_TEAM,
  releaseUpdateSource,
  signFeed,
  UPDATE_FEED_NAME,
} from './update-feed.ts'

const run = promisify(execFile)

const USAGE = `pnpm release -- <命令>

  version <x.y.z>
        把各 package.json 的版本一起改成新的稳定版本。
  check [--tag v<x.y.z>]
        核对各 package.json 的版本一致且稳定；带 --tag 时再核对标签。
  build --out <目录> --notes-zh <文件> --notes-en <文件> [--rehearsal] [--valid-days ${FEED_VALID_DAYS}]
        在这台 Mac 上构建、签名、公证并校验一个版本。中途失败后用同一个 --out 重跑，会从没完成的一步接着做。
        --rehearsal 允许在任意提交上演练，产物不能发布。
  verify --out <目录>
        再校验一次 build 的产物。
  draft --out <目录> [--dry-run]
        写出发布页 release.md，打标签、推送标签，并把四个文件放进 GitHub 的发布草稿。发布草稿是你自己的最后一步。
        --dry-run 只写发布页并列出命令，可以先看页面。

build 从 LATCH_SIGN_IDENTITY、LATCH_NOTARY_PROFILE 与 LATCH_UPDATE_KEY_FILE 读签名证书名、公证配置名与更新私钥文件的路径。`

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`)
  return value
}

function required(argv: readonly string[], name: string): string {
  const value = option(argv, name)
  if (!value) throw new Error(`缺少 ${name}\n\n${USAGE}`)
  return value
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

async function git(...args: string[]): Promise<string> {
  return (await run('git', args, { cwd: REPOSITORY_ROOT, maxBuffer: 4 * 1024 * 1024 })).stdout.trim()
}

/** A step that prints as it goes: a build, a packaging run, the checks. */
function step(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd: REPOSITORY_ROOT, env, stdio: 'inherit' })
    child.on('error', fail)
    child.on('exit', code => (code === 0 ? done() : fail(new Error(`${command} ${args.join(' ')} 失败（退出码 ${code ?? '无'}）。`))))
  })
}

async function manifestVersions(): Promise<Record<string, string>> {
  const versions: Record<string, string> = {}
  for (const file of VERSION_MANIFESTS)
    versions[file] = z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(REPOSITORY_ROOT, file), 'utf8'))).version
  return versions
}

async function readRecord(out: string): Promise<ReleaseRecord | undefined> {
  const path = join(out, RELEASE_RECORD)
  return (await exists(path)) ? ReleaseRecord.parse(JSON.parse(await readFile(path, 'utf8'))) : undefined
}

function verifyStep(out: string, version: string): Promise<void> {
  return step('pnpm', ['exec', 'vitest', 'run', '--config', 'vitest.config.ts', 'apps/desktop/test/published-release.test.ts'], {
    ...process.env,
    LATCH_RELEASE_ARTIFACTS: join(out, 'artifacts'),
    LATCH_RELEASE_TAG: tagOf(version),
  })
}

async function readNotes(argv: readonly string[]): Promise<{ 'zh-CN': string; en: string }> {
  const notes = {
    'zh-CN': (await readFile(required(argv, '--notes-zh'), 'utf8')).trim(),
    en: (await readFile(required(argv, '--notes-en'), 'utf8')).trim(),
  }
  for (const [language, text] of Object.entries(notes)) {
    if (!text) throw new Error(`${language} 的更新说明是空的。`)
    if (text.length > NOTES_LIMIT) throw new Error(`${language} 的更新说明超过 ${NOTES_LIMIT} 个字符。`)
  }
  return notes
}

/** Everything that can be wrong is found here, before the quarter hour of building and notarizing. */
async function preflight(argv: readonly string[], rehearsal: boolean) {
  if (process.platform !== 'darwin' || process.arch !== RELEASE_ARCH) throw new Error('发布只在 Apple 芯片的 Mac 上构建。')
  const validDaysText = option(argv, '--valid-days')
  const validDays = validDaysText === undefined ? FEED_VALID_DAYS : Number(validDaysText)
  if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) throw new Error('--valid-days 必须是 1 到 365 的整数。')
  const signing = releaseSigning(['--release', '--presence-team', RELEASE_TEAM], process.env)
  if (!signing) throw new Error('缺少签名设置。')
  releaseUpdateSource()
  const notes = await readNotes(argv)
  const keyFile = process.env.LATCH_UPDATE_KEY_FILE?.trim()
  if (!keyFile) throw new Error('请把更新私钥文件的路径写入 LATCH_UPDATE_KEY_FILE 后重试。')
  const publicKey = releaseUpdateSource().publicKey
  const privateKey = await readReleaseKey(keyFile)
  checkReleaseKey(privateKey, publicKey)

  const version = agreedVersion(await manifestVersions())
  if ((await git('status', '--porcelain')) !== '') throw new Error('工作区有未提交的改动；发布只从干净的提交构建。')
  const commit = await git('rev-parse', 'HEAD')
  if (!rehearsal) {
    await git('fetch', '--quiet', 'origin', 'main')
    // On main, not necessarily its tip: main moves on while a build is retried, and the record pins this commit.
    await git('merge-base', '--is-ancestor', commit, 'origin/main').catch(() => {
      throw new Error('当前提交不在 origin/main 上；发布只从 main 构建。演练请加 --rehearsal。')
    })
    const tags = (await git('ls-remote', '--tags', '--refs', 'origin')).split('\n').flatMap(line => {
      const name = line.split('\t')[1]
      return name?.startsWith('refs/tags/') ? [name.slice('refs/tags/'.length)] : []
    })
    checkUnreleased(version, tags)
  }

  // Both are asked now, with the owner at the keyboard, rather than after the signing.
  const identities = (await run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { maxBuffer: 1024 * 1024 })).stdout
  if (!identities.includes(signing.identity)) throw new Error('钥匙串里没有 LATCH_SIGN_IDENTITY 指的证书。')
  await run('/usr/bin/xcrun', ['notarytool', 'history', '--keychain-profile', signing.notaryProfile, '--output-format', 'json'], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  }).catch(() => {
    throw new Error('公证凭据不可用：检查 LATCH_NOTARY_PROFILE，或重新运行 xcrun notarytool store-credentials。')
  })
  return { signing, notes, privateKey, publicKey, version, commit, validDays }
}

async function build(argv: readonly string[]): Promise<void> {
  const out = resolve(required(argv, '--out'))
  const rehearsal = argv.includes('--rehearsal')
  const { signing, notes, privateKey, publicKey, version, commit, validDays } = await preflight(argv, rehearsal)

  const record: ReleaseRecord = { version, commit, arch: RELEASE_ARCH, rehearsal }
  const earlier = await readRecord(out)
  if (earlier) {
    if (JSON.stringify(earlier) !== JSON.stringify(record))
      throw new Error(`${out} 里是另一次构建（${earlier.version}，${earlier.commit.slice(0, 8)}）；请换一个新目录。`)
  } else {
    if (await exists(out)) throw new Error(`${out} 已存在但不是 pnpm release 的目录；请换一个新目录。`)
    await mkdir(out, { recursive: true })
    await writeFile(join(out, RELEASE_RECORD), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' })
  }

  // Each stage leaves its result only when it has finished, so a second run picks up after the last finished one.
  const app = join(out, 'Latch.app')
  if (await exists(app)) console.log('应用已签名并公证过，跳过。')
  else {
    await step('pnpm', ['build'])
    await step('pnpm', ['package:desktop', '--', '--release', '--presence-team', RELEASE_TEAM, '--out', app])
  }

  const artifacts = join(out, 'artifacts')
  if (await exists(join(artifacts, 'SHA256SUMS'))) console.log('安装包已生成，跳过。')
  else {
    await rm(artifacts, { recursive: true, force: true })
    console.log('生成磁盘映像与归档，公证磁盘映像……')
    await writeArtifacts(app, artifacts, { version, arch: RELEASE_ARCH, release: signing })
  }

  const release = await feedRelease({
    version,
    archive: join(artifacts, `Latch-${RELEASE_ARCH}.zip`),
    arch: RELEASE_ARCH,
    notes,
    validDays,
  })
  const feed = join(artifacts, UPDATE_FEED_NAME)
  await writeFile(`${feed}.partial`, signFeed(release, privateKey, publicKey))
  await rename(`${feed}.partial`, feed)
  console.log(`更新源已签名：版本 ${release.version}，${release.expiresAt} 到期。`)

  await verifyStep(out, version)
  console.log(
    rehearsal
      ? `\n演练完成，产物在 ${artifacts}，不能发布。`
      : `\n构建完成，产物在 ${artifacts}。在另一台 Mac 上用浏览器下载打开一次 DMG 后，运行 pnpm release -- draft --out ${out}。`,
  )
}

/** The page takes its words from the signed feed, so GitHub and the app's own update notice say the same. */
async function writePage(path: string, record: ReleaseRecord, tag: string): Promise<void> {
  const feed = readFeed(await readFile(join(dirname(path), 'artifacts', UPDATE_FEED_NAME), 'utf8'), releaseUpdateSource().publicKey)
  const request = ['api', '--method', 'POST', 'repos/{owner}/{repo}/releases/generate-notes']
  const { stdout } = await run('gh', [...request, '-f', `tag_name=${tag}`, '-f', `target_commitish=${record.commit}`, '--jq', '.body'], {
    cwd: REPOSITORY_ROOT,
    maxBuffer: 4 * 1024 * 1024,
  })
  await writeFile(path, releasePage({ version: record.version, notes: feed.notes, generated: stdout }))
}

async function draft(argv: readonly string[]): Promise<void> {
  const out = resolve(required(argv, '--out'))
  const record = await readRecord(out)
  if (!record) throw new Error(`${out} 里没有 pnpm release -- build 的产物。`)
  const files = RELEASE_FILES(record.arch).map(name => join(out, 'artifacts', name))
  const tag = tagOf(record.version)
  const optional = (value: Promise<string>) => value.then(text => text || undefined).catch(() => undefined)
  const state = {
    localTag: await optional(git('rev-parse', '--quiet', '--verify', `refs/tags/${tag}^{commit}`)),
    remoteTag: (await git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`))
      .split('\n')
      .flatMap(line => (line ? [line.split('\t')[0]!] : []))
      .at(-1),
    release: await run('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'], { cwd: REPOSITORY_ROOT }).then(
      ({ stdout }) => (stdout.trim() === 'true' ? ('draft' as const) : ('published' as const)),
      () => undefined,
    ),
  }
  const page = join(out, 'release.md')
  const commands = draftCommands(record, files, page, state)
  // Before the tag is pushed, which uses the version up. A draft that is already there keeps the text it has.
  await writePage(page, record, tag)
  console.log(`发布页：${page}`)
  if (argv.includes('--dry-run')) {
    for (const { command, args } of commands) console.log([command, ...args].join(' '))
    return
  }
  if ((await git('rev-parse', 'HEAD')) !== record.commit) throw new Error('当前提交不是这次构建的提交。')
  // A pushed tag uses the version up for good, so the tag-triggered workflow must already have passed on this commit.
  if (!state.remoteTag) {
    const passed = await run(
      'gh',
      [
        'run',
        'list',
        '--workflow',
        'release.yml',
        '--commit',
        record.commit,
        '--status',
        'success',
        '--json',
        'databaseId',
        '--jq',
        'length',
      ],
      { cwd: REPOSITORY_ROOT },
    ).then(
      ({ stdout }) => Number(stdout.trim()) > 0,
      () => false,
    )
    if (!passed) throw new Error('release 工作流还没有在这个提交上通过。先运行 gh workflow run release.yml --ref main，等它通过后重试。')
  }
  await verifyStep(out, record.version)
  for (const { command, args } of commands) await step(command, args)
  console.log(`\n草稿已创建。等 release 工作流通过后发布：gh release edit ${tag} --draft=false --latest`)
}

async function main(): Promise<void> {
  const [command, ...argv] = process.argv.slice(2).filter(argument => argument !== '--')
  if (command === 'version') {
    const version = argv[0]
    if (!version) throw new Error(USAGE)
    for (const file of VERSION_MANIFESTS) {
      const path = join(REPOSITORY_ROOT, file)
      await writeFile(path, withVersion(await readFile(path, 'utf8'), version))
    }
    console.log(`版本已改为 ${version}：${VERSION_MANIFESTS.join('、')}。`)
    return
  }
  if (command === 'check') {
    const version = agreedVersion(await manifestVersions())
    const tag = option(argv, '--tag')
    if (tag) checkTag(version, tag)
    console.log(`版本 ${version}${tag ? `，标签 ${tag}` : ''}。`)
    return
  }
  if (command === 'build') return build(argv)
  if (command === 'verify') {
    const out = resolve(required(argv, '--out'))
    const record = await readRecord(out)
    if (!record) throw new Error(`${out} 里没有 pnpm release -- build 的产物。`)
    return verifyStep(out, record.version)
  }
  if (command === 'draft') return draft(argv)
  throw new Error(USAGE)
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
