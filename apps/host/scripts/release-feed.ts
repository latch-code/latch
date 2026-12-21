import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { REPOSITORY_ROOT } from './host-bundle.ts'
import {
  createReleaseKey,
  FEED_VALID_DAYS,
  feedRelease,
  readFeed,
  readReleaseKey,
  renewFeed,
  signFeed,
  UPDATE_FEED_NAME,
  UPDATE_PUBLIC_KEY,
} from './update-feed.ts'

const USAGE = `pnpm release:feed -- <命令>

  key   --out <仓库外的新文件>
        生成更新私钥（0600），只打印公钥。
  sign  --artifacts <安装包目录> --notes-zh <文件> --notes-en <文件> [--valid-days ${FEED_VALID_DAYS}]
        为目录里的 Latch-<arch>.zip 写出已签名的 ${UPDATE_FEED_NAME}。
  renew --feed <已发布的 ${UPDATE_FEED_NAME}> --out <新文件> [--valid-days ${FEED_VALID_DAYS}]
        不换版本，只延后到期时间并重新签名。

sign 与 renew 从 LATCH_UPDATE_KEY_FILE 读私钥文件的路径。`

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

function validDays(argv: readonly string[]): number {
  const value = option(argv, '--valid-days')
  return value === undefined ? FEED_VALID_DAYS : Number(value)
}

async function signingKey() {
  const path = process.env.LATCH_UPDATE_KEY_FILE?.trim()
  if (!path) throw new Error('请把更新私钥文件的路径写入 LATCH_UPDATE_KEY_FILE 后重试。')
  if (!UPDATE_PUBLIC_KEY) throw new Error('仓库里还没有更新公钥：先运行 key 命令，再把公钥写入 apps/host/scripts/update-feed.ts。')
  return { privateKey: await readReleaseKey(path), publicKey: UPDATE_PUBLIC_KEY }
}

async function main(): Promise<void> {
  const [command, ...argv] = process.argv.slice(2).filter(argument => argument !== '--')
  if (command === 'key') {
    const out = required(argv, '--out')
    const publicKey = await createReleaseKey(out)
    console.log(`私钥已写入 ${resolve(out)}（0600）。请离线备份；丢失后已安装的版本收不到更新。`)
    console.log(`更新公钥（写入 UPDATE_PUBLIC_KEY）：${publicKey}`)
    return
  }
  if (command === 'sign') {
    const artifacts = resolve(required(argv, '--artifacts'))
    const notes = {
      'zh-CN': (await readFile(required(argv, '--notes-zh'), 'utf8')).trim(),
      en: (await readFile(required(argv, '--notes-en'), 'utf8')).trim(),
    }
    const { privateKey, publicKey } = await signingKey()
    const manifest = z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(REPOSITORY_ROOT, 'package.json'), 'utf8')))
    const release = await feedRelease({
      version: manifest.version,
      archive: join(artifacts, `Latch-${process.arch}.zip`),
      arch: process.arch,
      notes,
      validDays: validDays(argv),
    })
    const out = join(artifacts, UPDATE_FEED_NAME)
    await writeFile(out, signFeed(release, privateKey, publicKey), { flag: 'wx' })
    console.log(`已写出 ${out}：版本 ${release.version}，${release.expiresAt} 到期。`)
    return
  }
  if (command === 'renew') {
    const { privateKey, publicKey } = await signingKey()
    const release = renewFeed(readFeed(await readFile(required(argv, '--feed'), 'utf8'), publicKey), { validDays: validDays(argv) })
    const out = resolve(required(argv, '--out'))
    await writeFile(out, signFeed(release, privateKey, publicKey), { flag: 'wx' })
    console.log(`已写出 ${out}：版本 ${release.version}，${release.expiresAt} 到期。`)
    return
  }
  throw new Error(USAGE)
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
