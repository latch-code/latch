import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@latch-code/core/node-kit'
import { readPrivate } from '../src/app-data.ts'
import { externalStageSchema } from '../src/plugin-external-source.ts'
import { npmStageSchema } from '../src/npm-source.ts'
import { catalogStageSchema, cliApplySchema, deleteSchema, enabledSchema } from '../src/plugin-mutations.ts'
import type { RunPluginCommandInput } from './latch-plugin-admin.ts'
import { PluginCliError } from './latch-plugin-source.ts'

type Api = RunPluginCommandInput['api']
const id = z.uuid()
const fileFor = (dir: string, requestId: string) => join(dir, `.plugin-write-${id.parse(requestId)}.json`)
const pendingSchema = z.strictObject({
  hostId: z.string().regex(/^[a-z2-7]{52}$/u),
  method: z.enum(['POST', 'DELETE']),
  path: z.string().max(150),
  body: z.unknown(),
})

// Only idempotent asset requests with bounded, source-free payloads may survive a CLI restart.
// Never put a settings value, login, Git credential or a raw plugin bundle in this file.
function assetRequest(method: string, path: string, body: unknown) {
  if (method === 'DELETE' && /^cli\/plugin-packages\/[A-Za-z0-9_-]{1,64}$/u.test(path)) return deleteSchema.parse(body)
  if (method !== 'POST') return undefined
  if (path === 'cli/plugin-packages/catalog/stage') return catalogStageSchema.parse(body)
  if (path === 'cli/plugin-packages/npm/stage') return npmStageSchema.parse(body)
  if (path === 'cli/plugin-packages/external/stage') return externalStageSchema.parse(body)
  if (/^cli\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/apply$/u.test(path)) return cliApplySchema.parse(body)
  if (/^cli\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/enabled$/u.test(path)) return enabledSchema.parse(body)
  return undefined
}

function unknownWrite(error: unknown) {
  return (
    !(error instanceof Error && 'status' in error && typeof error.status === 'number')
    || error.status === 408
    || ('code' in error && error.code === 'plugin-package-write-unknown')
  )
}

function unknownAsset(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'plugin-package-write-unknown'
}

export function pluginRequests(dataDir: string, hostId: string, send: Api) {
  async function submit(
    pending: z.infer<typeof pendingSchema>,
    payload: NonNullable<ReturnType<typeof assetRequest>>,
    recovering: boolean,
  ) {
    const { method, path } = pending
    const file = fileFor(dataDir, payload.requestId)
    if (!recovering) await writeFileAtomic(file, JSON.stringify(pending))
    const invoke = async () => {
      const result = await send(method, path, payload, 60_000)
      if (!result || typeof result !== 'object' || !('package' in result || 'removed' in result))
        throw new PluginCliError('无法核对插件修改回执。')
      return result
    }
    let result
    try {
      result = await invoke()
    } catch (first) {
      if (!recovering && !unknownWrite(first)) {
        await rm(file, { force: true })
        throw first
      }
      try {
        if (!unknownWrite(first)) throw first
        result = await invoke()
      } catch (last) {
        const detail = !unknownWrite(last) && last instanceof Error ? last.message + ' ' : ''
        throw new PluginCliError(`${detail}插件修改结果未知。请运行 plugin retry ${payload.requestId} 继续核对原请求。`)
      }
    }
    await rm(file, { force: true })
    return result
  }

  const api: Api = async (method, path, body, timeoutMs) => {
    const mutation = assetRequest(method, path, body)
    if (mutation) {
      const record = pendingSchema.parse({ hostId, method, path, body: mutation })
      return submit(record, mutation, false)
    }
    try {
      return await send(method, path, body, timeoutMs)
    } catch (error) {
      if (unknownAsset(error)) throw new PluginCliError('有插件修改尚未确认。请在发起修改的客户端重试，命令行修改请运行 plugin retry。')
      // Settings may contain secrets. Services and builds only have in-memory receipts.
      if (!unknownWrite(error) || !body || typeof body !== 'object' || !('requestId' in body)) throw error
      return send(method, path, body, timeoutMs)
    }
  }

  async function retry(requestId?: string, discard = false) {
    if (discard && !requestId) throw new PluginCliError('放弃重试须指定要放弃的请求 ID。')
    const candidates = (await readdir(dataDir))
      .map(name => /^\.plugin-write-([a-f0-9-]{36})\.json$/u.exec(name)?.[1])
      .filter((value): value is string => !!value && id.safeParse(value).success)
    if (!requestId && candidates.length > 1)
      throw new PluginCliError(`有多条待确认修改。请运行 plugin retry <请求 ID> 分别核对：${candidates.join('、')}`)
    const selected = requestId ?? candidates[0]
    if (!selected || !candidates.includes(selected)) throw new PluginCliError('找不到待核对的插件修改。')
    const file = fileFor(dataDir, selected)
    const parsed = await readPrivate(file, 16 * 1024)
      .then(text => pendingSchema.parse(JSON.parse(text)))
      .catch(() => {
        throw new PluginCliError('插件重试记录无法安全读取，已保留原文件。')
      })
    const payload = assetRequest(parsed.method, parsed.path, parsed.body)
    if (!payload || parsed.hostId !== hostId || payload.requestId !== selected)
      throw new PluginCliError('插件请求与当前 Host 或请求标识不符，已停止。')
    if (discard) {
      // An uncertain Host commit can only be settled by this request. Never delete its last recovery handle.
      await api('GET', 'cli/plugin-packages')
      await rm(file, { force: true })
      return { requestId: selected, discarded: true }
    }
    await submit(parsed, payload, true)
    const operation = parsed.method === 'DELETE' ? 'remove' : parsed.path.split('/').at(-1)
    return { requestId: selected, operation, settled: true }
  }
  return { api, retry }
}
