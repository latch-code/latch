import { createInterface } from 'node:readline/promises'
import { escapeSecurityText } from '@latch-code/protocol'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { planHostFormat, readHostFormat } from '../src/data-format.ts'
import { PACKAGED, RELEASE } from '../src/distribution.ts'

export const ALLOW_UPGRADE = '--allow-data-upgrade'

async function ask(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  const abort = new AbortController()
  terminal.once('SIGINT', () => abort.abort())
  terminal.once('close', () => abort.abort())
  try {
    return /^(y|yes)$/iu.test((await terminal.question(question, { signal: abort.signal })).trim())
  } catch {
    return false
  } finally {
    terminal.close()
  }
}

/** A desktop launcher asks before stopping anything. The Host repeats the decision under its lock, before writes. */
export async function checkSharedData(dataDir: string, accepted: boolean, confirm = ask) {
  if (PACKAGED && !RELEASE) {
    await readHostFormat(dataDir)
    return 'unchanged'
  }
  const plan = await planHostFormat(dataDir, RELEASE)
  if (plan !== 'ask' || accepted) return plan
  const risk = '源码版可能写入旧版 Latch 无法读取的会话或审计记录。切回旧版可能需要恢复升级前的备份。'
  const location = escapeSecurityText(redactKnownSecrets(dataDir))
  if (await confirm(`即将使用正式版数据目录 ${location}。\n${risk}\n只想单独开发可运行 pnpm desktop:dev。继续使用这份数据吗？[y/N] `))
    return plan
  throw new Error(`未启动源码版 Host。${risk}请使用 pnpm desktop:dev 单独开发，或确认已备份后在启动命令中加 ${ALLOW_UPGRADE}。`)
}
