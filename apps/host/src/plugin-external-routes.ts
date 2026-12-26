import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  PluginExternalFind,
  PluginExternalPreview,
  PluginExternalRelease,
  PluginExternalStage,
  PluginPackageReview,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson } from '@latch-code/core/node-kit'
import { json, jsonBody } from './http-util.ts'
import {
  actorPrincipalId,
  describePluginAsset,
  installIdOf,
  type PluginAssetActor,
  type PluginAssetMutation,
  type PluginAssetRecord,
  type PluginAssets,
} from './plugin-assets.ts'
import {
  externalFindSchema,
  externalOriginSchema,
  externalPreviewSchema,
  externalSourceIdentity,
  externalStagePayload,
  externalStageSchema,
  externalUpdate,
  externalUpdateError,
} from './plugin-external-source.ts'
import {
  type AuthorizeGit,
  findExternalPluginSource,
  listExternalPlugins,
  readExternalPlugin,
  refreshExternalPluginSource,
} from './plugin-external-reader.ts'

type ReadOptions = Omit<Parameters<typeof findExternalPluginSource>[1], 'check'>
type Checked = Awaited<ReturnType<typeof readExternalPlugin>>
type ForInstall = { id: string; installId: string; baseRevision: string; sourceIdentity: string }
type Issued = { scopedFetch?: ReadOptions['fetch'] } & (
  | { kind: 'find'; result: Omit<PluginExternalFind, 'token'>; forInstall?: ForInstall }
  | {
      kind: 'preview'
      release: PluginExternalRelease
      id: string
      revision: string
      update: PluginExternalStage['update']
      forInstall?: ForInstall
    }
)

interface Options {
  assets: PluginAssets
  reader: ReadOptions
  serial: <T>(actor: PluginAssetActor, operation: () => Promise<T>) => Promise<T>
  namespace: (id: string) => void
  review: (
    actor: PluginAssetActor,
    checked: Checked,
    source: { kind: 'external' } & PluginExternalRelease,
    installed?: PluginAssetRecord,
  ) => Promise<PluginPackageReview>
}

const freshUntil = 15 * 60 * 1000
const maxChoices = 128
const changed = () => new AppError(409, 'plugin-package-changed', '插件来源的内容或安装记录已变化，请重新预览。')
const previewExpired = () => new AppError(409, 'plugin-external-preview-expired', '来源预览已过期，请重新选择插件。')

export function externalPluginRoutes({ assets, reader, serial, namespace, review }: Options) {
  const choices = new Map<string, { expires: number; device: string; issued: Issued }>()
  const staging = new Map<string, { payload: string; result: Promise<PluginAssetMutation> }>()
  const readerFor = (actor: PluginAssetActor) => ({
    ...reader,
    allowPlainJsonBundle: actor.actor.listener === 'cli' && !actor.actor.deviceId,
    check: () => actor.authorize(),
  })
  function issue(actor: PluginAssetActor, issued: Issued): string {
    const now = performance.now()
    for (const [token, choice] of choices) {
      if (choice.expires > now && choices.size < maxChoices) break
      choices.delete(token)
    }
    const token = randomBytes(24).toString('base64url')
    choices.set(token, { expires: now + freshUntil, device: actorPrincipalId(actor), issued })
    return token
  }
  function choiceFor(actor: PluginAssetActor, token: string): Issued | undefined {
    const choice = choices.get(token)
    if (!choice || choice.expires <= performance.now() || choice.device !== actorPrincipalId(actor)) return undefined
    return choice.issued
  }
  const checkSource = (actor: PluginAssetActor, selected?: ForInstall) => () => {
    actor.authorize()
    if (!selected) return
    const record = assets.descriptor(selected.id)
    if (
      !record?.external
      || installIdOf(record) !== selected.installId
      || record.revision !== selected.baseRevision
      || externalSourceIdentity(record.external) !== selected.sourceIdentity
    )
      throw changed()
  }

  async function stageOnce(actor: PluginAssetActor, stage: PluginExternalStage): Promise<PluginAssetMutation> {
    const replay = () => assets.replayExternal(stage, actor)
    const previous = await serial(actor, replay)
    if (previous) return previous
    const target = choiceFor(actor, stage.token)
    if (target?.kind !== 'preview') throw previewExpired()
    if (
      stage.revision !== target.revision
      || stage.update?.installId !== target.update?.installId
      || stage.update?.baseRevision !== target.update?.baseRevision
    )
      throw changed()
    const check = checkSource(actor, target.forInstall)
    check()
    const candidate = await readExternalPlugin(target.release.source, target.release.path, {
      ...readerFor(actor),
      fetch: target.scopedFetch ?? reader.fetch,
      check,
    })
    if (candidate.revision !== target.revision || candidate.bundle.manifest.id !== target.id) throw changed()
    return serial(actor, async () => {
      const completed = await replay()
      if (completed) return completed
      check()
      namespace(target.id)
      return assets.stageExternal(stage, target.release, candidate, actor)
    })
  }

  function stageOrJoin(actor: PluginAssetActor, stage: PluginExternalStage): Promise<PluginAssetMutation> {
    const key = JSON.stringify([actorPrincipalId(actor), stage.requestId])
    const payload = canonicalJson(externalStagePayload(stage))
    const running = staging.get(key)
    if (running) {
      if (running.payload !== payload) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同修改。')
      return running.result
    }
    const result = stageOnce(actor, stage).finally(() => staging.delete(key))
    staging.set(key, { payload, result })
    return result
  }

  return async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    actor: PluginAssetActor,
    routePath: string,
    method: string,
    reply: (result: PluginAssetMutation, status: number) => Promise<void>,
    authorizeGit: AuthorizeGit,
  ): Promise<boolean> {
    const route = /^\/link\/api\/plugin-packages\/external\/(find|preview|stage)$/u.exec(routePath)
    if (!route) return false
    if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
    const read = readerFor(actor)
    const input = await jsonBody(req)
    actor.authorize()
    if (route[1] === 'find') {
      const selector = externalFindSchema.parse(input)
      let result: Omit<PluginExternalFind, 'token'>
      let forInstall: Extract<Issued, { kind: 'find' }>['forInstall']
      let scopedFetch: ReadOptions['fetch'] | undefined
      const authorize: AuthorizeGit = async (...args) => {
        const grant = await authorizeGit(...args)
        scopedFetch = grant?.fetch
        return grant
      }
      if ('input' in selector) result = await findExternalPluginSource(selector.input, read, authorize)
      else {
        const record = assets.get(selector.pluginId)
        const origin = record.external
        if (!origin) throw externalUpdateError('different-source')
        const sourceIdentity = externalSourceIdentity(origin)
        forInstall = { id: record.id, installId: installIdOf(record), baseRevision: record.revision, sourceIdentity }
        // A CLI update is a new read. Do not rely on an earlier preview having widened Host policy.
        if (actor.actor.listener === 'cli' && origin.source.kind === 'git' && origin.source.repository.startsWith('https:'))
          await authorize(origin.source.repository, origin.source.ref, 'refresh')
        const bound = { ...read, fetch: scopedFetch ?? read.fetch, check: checkSource(actor, forInstall) }
        bound.check()
        const source = await refreshExternalPluginSource(origin.source, bound)
        if (externalSourceIdentity({ source, pluginId: record.id }) !== sourceIdentity) throw externalUpdateError('different-source')
        const packages = (await listExternalPlugins(source, bound)).filter(entry => entry.id === record.id)
        if (!packages.length)
          throw new AppError(
            404,
            'plugin-external-missing-in-source',
            '原来的来源里找不到这个插件，可能已被移除、切换了分支，或插件标识已变化。',
          )
        bound.check()
        result = { source, packages }
      }
      actor.authorize()
      const token = issue(actor, { kind: 'find', result, ...(scopedFetch ? { scopedFetch } : {}), ...(forInstall ? { forInstall } : {}) })
      json(res, { ...result, token } satisfies PluginExternalFind)
      return true
    }
    if (route[1] === 'preview') {
      const { token, path } = externalPreviewSchema.parse(input)
      const choice = choiceFor(actor, token)
      if (choice?.kind !== 'find') throw previewExpired()
      const { source, packages } = choice.result
      const entry = packages.find(candidate => candidate.path === path)
      if (!entry) throw new AppError(404, 'plugin-external-entry-not-found', '这个来源中没有选中的插件。')
      const check = checkSource(actor, choice.forInstall)
      check()
      const checked = await readExternalPlugin(source, path, { ...read, fetch: choice.scopedFetch ?? read.fetch, check })
      const { bundle, revision } = checked
      const { id, version } = bundle.manifest
      if (id !== entry.id || version !== entry.version) throw changed()
      const origin = externalOriginSchema.parse({ source, pluginId: id, path, version, revision })
      const record = assets.has(id) ? assets.get(id) : undefined
      if (
        choice.forInstall
        && (!record
          || choice.forInstall.id !== id
          || choice.forInstall.installId !== installIdOf(record)
          || choice.forInstall.baseRevision !== record.revision
          || !record.external
          || externalSourceIdentity(record.external) !== externalSourceIdentity(origin))
      )
        throw changed()
      if (!record) namespace(id)
      const { revision: _, ...release } = origin
      const viewed = await review(actor, checked, { kind: 'external', ...release }, record)
      const status = record ? externalUpdate(origin, describePluginAsset(record)) : undefined
      const update = record ? { installId: installIdOf(record), baseRevision: record.revision } : undefined
      check()
      const stageToken = issue(actor, {
        kind: 'preview',
        release,
        id,
        revision,
        update,
        ...(choice.scopedFetch ? { scopedFetch: choice.scopedFetch } : {}),
        ...(choice.forInstall ? { forInstall: choice.forInstall } : {}),
      })
      json(res, {
        token: stageToken,
        source,
        entry,
        revision,
        bundle,
        review: viewed,
        ...(record && update
          ? {
              installed: {
                id,
                installId: update.installId,
                revision: record.revision,
                ...(record.external ? { version: record.external.version } : {}),
                modified: record.external?.revision !== record.revision,
              },
              updateAvailable: status === 'available',
              updateStatus: status,
            }
          : {}),
      } satisfies PluginExternalPreview)
      return true
    }

    let result: PluginAssetMutation
    try {
      result = await stageOrJoin(actor, externalStageSchema.parse(input))
    } finally {
      actor.authorize()
    }
    await reply(result, 201)
    return true
  }
}
