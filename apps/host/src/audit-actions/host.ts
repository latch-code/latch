import { z } from 'zod'
import { APPEARANCE_FIELDS, EXPORT_KINDS, WEB_SEARCH_PRESET_IDS } from '@latch-code/protocol'
import { AUDIT_FILE_TYPES } from '../files/kinds.ts'
import { count, hex64, opaqueId, prefixed } from './fields.ts'

const presenceAction = z.enum([
  'plugin.package.apply',
  'device.enroll',
  'device.enroll-native',
  'device.grant',
  'task.start-l3',
  'task.mode-widen',
  'agent.define',
  'agent.probe',
  'automation.grant',
  'policy.change',
  'provider.set-key',
  'provider.confirm-origin',
  'approval.r2',
  'mcp.server.apply',
  'harness.command.apply',
  'project.setup.apply',
])
/** Plugin, page, project and Harness IDs as manifests and projects spell them. */
const pageId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u)
const replySend = z.strictObject({
  sessionId: opaqueId,
  pluginId: pageId,
  operationId: z.string().uuid(),
  sourceHash: hex64,
  textHash: hex64,
})
const fieldPath = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*$/u)
  .max(128)
const policyChange = z.strictObject({
  before: z.union([hex64, z.literal('')]),
  after: hex64,
  fields: z.array(fieldPath).max(64),
  lowering: z.boolean(),
})
const workspaceChange = z.strictObject({ workspaceId: opaqueId, pathHash: hex64 })
const folderId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/u)
const folderVia = z.enum(['picker', 'drop', 'cli'])
/** A desktop file action: the session, the real path's hash and the file's type (an allowed extension, other or none). */
const fileContext = { sessionId: opaqueId.optional(), workspaceId: opaqueId.optional(), harnessId: opaqueId.optional() }
const fileAction = z.strictObject({ ...fileContext, pathHash: hex64, type: z.enum(AUDIT_FILE_TYPES) })

/** The Host itself: startup, settings, policy and local confirmation, model services, projects, files and plugins. */
export const HOST_ACTIONS = {
  'web.search.configured': z.strictObject({
    preset: z.enum(WEB_SEARCH_PRESET_IDS),
    enabled: z.boolean(),
    keyChanged: z.boolean(),
    cleared: z.boolean(),
  }),
  'plugin.source.read': z.strictObject({ repositoryHash: hex64 }),
  /**
   * The Host's customisation changed: the new revision, the one before it, the document's hash and which fields of 外观
   * it sets. Written before the change is saved; a reset goes ahead without it.
   */
  'customization.applied': z.strictObject({
    revision: z.number().int().min(1),
    previous: z.number().int().min(0),
    hash: hex64,
    source: z.enum(['apply', 'restore', 'reset']),
    fields: z.array(z.enum(APPEARANCE_FIELDS)).max(APPEARANCE_FIELDS.length),
  }),
  'plugin.package.changed': z.strictObject({
    operation: z.enum([
      'create',
      'save',
      'import',
      'npm-stage',
      'catalog-stage',
      'external-stage',
      'dev',
      'trust',
      'apply',
      'rollback',
      'enable',
      'disable',
      'delete',
      'rewire',
      'lark-auto-reply-on',
      'lark-auto-reply-off',
    ]),
    before: hex64,
    after: hex64,
  }),
  /**
   * The settings a person saved for a plugin: how many fields were set and cleared, and whether a secret or a path was
   * among them. Never a key, a value or a hash of one. Written before the new values take effect.
   */
  'plugin.settings.changed': z.strictObject({ pluginId: pageId, set: count, cleared: count, secret: z.boolean(), path: z.boolean() }),
  /**
   * A plugin's declared service about to run, written before its process is spawned: its port and how many automatic
   * restarts preceded it. Never an argument, a variable or a setting.
   */
  'plugin.service.started': z.strictObject({
    pluginId: pageId,
    serviceId: pageId,
    port: z.number().int().min(1).max(65_535),
    restarts: count,
  }),
  /**
   * An apply or rollback is about to wire what its confirmation listed: the hash of those rows and how many model
   * services and Harnesses it wires. Written before anything is wired; a failure refuses the apply.
   */
  'plugin.wiring.applied': z.strictObject({ pluginId: pageId, wiringHash: hex64, models: count, harnesses: count }),
  /** The Host took away what a plugin wired (an update or rollback that drops it, the plugin removed): how many of each. */
  'plugin.wiring.withdrawn': z.strictObject({ pluginId: pageId, models: count, harnesses: count }),
  /** The Host stopped a service it ran (disabled, replaced, deleted, restarted or the Host closing). */
  'plugin.service.stopped': z.strictObject({ pluginId: pageId, serviceId: pageId }),
  /** A service the Host gave up restarting, with why as a code; never its output. */
  'plugin.service.failed': z.strictObject({
    pluginId: pageId,
    serviceId: pageId,
    reason: z.enum(['exited', 'health-timeout', 'health-failed', 'spawn-failed', 'setting-missing', 'audit']),
    restarts: count,
  }),
  /** A person chose another loopback port for a service (换端口), before it is used. */
  'plugin.service.port-changed': z.strictObject({ pluginId: pageId, serviceId: pageId, port: z.number().int().min(1).max(65_535) }),
  /**
   * A page called its plugin's own Host method that needs `run` or `admin`, before the method runs: which page and
   * method, and whether the call came from this computer. Never the input or the result.
   */
  'plugin.method.called': z.strictObject({
    pluginId: pageId,
    appId: pageId,
    method: z.string().regex(/^[a-z][a-zA-Z0-9_.-]{0,63}$/u),
    local: z.boolean(),
  }),
  'plugin.reply.edited': z.strictObject({ sessionId: opaqueId, textHash: hex64 }),
  'plugin.reply.rejected': z.strictObject({ sessionId: opaqueId }),
  'plugin.reply.approved': replySend,
  'plugin.reply.direct': replySend,
  'plugin.reply.policy': z.strictObject({ sessionId: opaqueId, pluginId: pageId, scopeHash: hex64, mode: z.enum(['review', 'direct']) }),
  /** A person let one verified sender of one conversation answer this Agent's questions there. Before it takes effect. */
  'plugin.decider.granted': z.strictObject({ sessionId: opaqueId, pluginId: pageId, scopeHash: hex64, senderHash: hex64 }),
  'plugin.decider.revoked': z.strictObject({ sessionId: opaqueId, pluginId: pageId, scopeHash: hex64 }),
  /** Before an Agent's question is shown in the conversation its turn came from, under that permission. */
  'plugin.decision.offered': z.strictObject({
    sessionId: opaqueId,
    pluginId: pageId,
    questionId: opaqueId,
    scopeHash: hex64,
    textHash: hex64,
  }),
  /** Before a choice made in that conversation answers the question: which permission allowed it, given on which device. */
  'plugin.decision.accepted': z.strictObject({
    sessionId: opaqueId,
    pluginId: pageId,
    questionId: opaqueId,
    scopeHash: hex64,
    grantRevision: count,
    deviceId: opaqueId,
  }),
  /** A choice a plugin reported was not taken. Without a session: the decision was unknown to this Host. */
  'plugin.decision.refused': z.strictObject({
    pluginId: pageId,
    reason: z.enum(['already-answered', 'expired', 'not-allowed', 'confirm-in-latch', 'unknown-option', 'rate-limited', 'unavailable']),
    sessionId: opaqueId.optional(),
    questionId: opaqueId.optional(),
  }),
  /** Written before an external event starts or continues its Agent topic. */
  'plugin.agent.triggered': z.strictObject({
    pluginId: pageId,
    agentId: opaqueId,
    hasThread: z.boolean(),
    requestHash: hex64,
    promptHash: hex64,
  }),
  /**
   * 「谁能找它」: an outside event whose sender is not on the Agent's list was held for the owner instead of starting a
   * turn. Never its text. `senderHash` is absent when the event named no verified sender.
   */
  'agent.reach.held': z.strictObject({ agentId: opaqueId, pluginId: pageId, senderHash: hex64.optional() }),
  /** Before the owner's decision on a held event takes effect; the actor is the device that decided. */
  'agent.reach.decided': z.strictObject({
    agentId: opaqueId,
    pluginId: pageId,
    decision: z.enum(['once', 'add', 'decline']),
    senderHash: hex64.optional(),
  }),
  /** A page draft built with the Host's fixed tools: the result and the bundles' hashes, never the source. */
  'plugin.package.build': z.strictObject({
    revision: hex64,
    result: z.enum(['ok', 'failed', 'timeout']),
    bundleHashes: z.array(hex64).max(4),
    bytes: count,
    diagnostics: count,
    typeChecked: z.boolean(),
  }),
  /**
   * How a package's pages came to be trusted: `confirmed` by this computer's confirmation, or `capabilities-approved`
   * because they ask for no more than was confirmed before. Written before the apply or rollback.
   */
  'plugin.package.app-trust': z.strictObject({
    operation: z.enum(['apply', 'rollback']),
    trust: z.enum(['confirmed', 'capabilities-approved']),
    revision: hex64,
    capabilitiesHash: hex64,
  }),
  /** A plugin page started a session; the start's own audits follow. `requestHash` covers the page and its request ID. */
  'app.task.start': z.strictObject({
    pluginId: pageId,
    appId: pageId,
    revision: hex64,
    requestHash: hex64,
    workspaceId: pageId,
    harnessId: pageId.optional(),
  }),
  'app.data.migrate': z.strictObject({
    pluginId: pageId,
    fromGeneration: count,
    toGeneration: count,
    fromVersion: count,
    toVersion: count,
    documents: count,
  }),
  /** A plugin deleted together with its data. */
  'app.data.removed': z.strictObject({ pluginId: pageId, documents: count }),
  'presence.launch-trusted': z.strictObject({ keyHash: hex64 }),
  'host.started': z.strictObject({
    hostId: z.string().regex(/^[a-z2-7]{52}$/u),
    version: z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/u),
    policyHash: hex64,
    settingsHash: hex64,
    devMode: z.boolean(),
  }),
  'audit.torn-tail-removed': z.strictObject({ bytes: count }),
  /** The desktop app's install window: new starts refused while it is open. */
  'host.update-window': z.strictObject({
    state: z.enum(['entered', 'committed', 'left']),
    reason: z.enum(['cancelled', 'installing', 'failed', 'expired']).optional(),
    busy: count,
    planned: z.boolean().optional(),
  }),
  /** Plugin packages a new version held off on its first start because their format is not one it loads. */
  'host.update.plugins-held': z.strictObject({ count }),
  'policy.created': policyChange,
  'policy.changed': policyChange,
  'policy.changed-outside': z.strictObject({ expected: hex64, actual: hex64 }),
  'presence.helper.pinned': z.strictObject({ cdhash: z.string().regex(/^[0-9a-f]{40}$/u) }),
  'presence.helper.identity-pinned': z.strictObject({ identityHash: z.string().regex(/^[0-9a-f]{64}$/u), migration: z.boolean() }),
  'presence.result': z.strictObject({
    confirmationId: prefixed('cfm'),
    action: presenceAction,
    result: z.enum(['denied', 'timeout', 'cancelled', 'error']),
  }),
  /**
   * The prices a person entered for one model were saved, changed or (`removed`) forgotten: which service, the model's
   * name as a hash, and which of the five fields differ. Never an amount.
   */
  'model.prices.changed': z.strictObject({
    providerId: opaqueId,
    modelHash: hex64,
    fields: z.array(z.enum(['currency', 'input', 'output', 'cacheRead', 'cacheWrite'])).max(5),
    removed: z.boolean(),
  }),
  /**
   * The monthly budget of a service or an Agent was set, changed or (`removed`) taken away: whose and which fields
   * differ, never an amount. `widening`: more may be spent than before.
   */
  'model.budget.changed': z.strictObject({
    scope: z.enum(['service', 'agent']),
    id: opaqueId,
    fields: z.array(z.enum(['unit', 'currency', 'limit'])).max(3),
    removed: z.boolean(),
    widening: z.boolean(),
  }),
  'provider.secret.set': z.strictObject({ providerId: opaqueId, originHash: hex64 }),
  /**
   * 「出错时改用」 of a service's models was edited: where its sessions' requests may go from then on. Only IDs and
   * counts: `models` whose lists changed, the services the new lists name, and `widened` when anything was added or
   * moved (an edit that only removes entries is a tightening, never blocked by this record).
   */
  'provider.fallbacks.changed': z.strictObject({
    providerId: opaqueId,
    models: count,
    candidates: z.array(opaqueId).max(64),
    widened: z.boolean(),
  }),
  'provider.secret.cleared': z.strictObject({
    providerId: opaqueId,
    reason: z.enum(['origin-changed', 'path-changed', 'manual', 'deleted']),
  }),
  /**
   * A new project; `pathHash` is its primary folder's, `foldersHash` the canonical list of all its folders. `session`:
   * a session's own folder that the desktop saved as a project.
   */
  'workspace.added': z.strictObject({
    workspaceId: opaqueId,
    pathHash: hex64,
    folderCount: count.optional(),
    foldersHash: hex64.optional(),
    via: z.enum([...folderVia.options, 'session', 'clone']).optional(),
  }),
  'workspace.removed': workspaceChange,
  /** A folder joined a project, or (`replacesFolder`) took the place of one of its folders, keeping its ID. */
  'workspace.folder-added': z.strictObject({
    workspaceId: opaqueId,
    folderId,
    pathHash: hex64,
    via: folderVia,
    replacesFolder: z.boolean(),
  }),
  'workspace.folder-removed': z.strictObject({ workspaceId: opaqueId, folderId, pathHash: hex64 }),
  /** A rename, a new glyph or a new folder order; the folder set is unchanged. */
  'workspace.changed': z.strictObject({
    workspaceId: opaqueId,
    renamed: z.boolean(),
    glyphChanged: z.boolean(),
    primaryChanged: z.boolean(),
    reordered: z.boolean(),
    /** The project's 默认模型 was set, changed or cleared. */
    modelChanged: z.boolean().optional(),
  }),
  /** A saved project that became unusable (a folder failing the rules, missing or unreadable); it stays in settings. */
  'workspace.disabled': z.strictObject({
    workspaceId: opaqueId,
    reason: z.enum(['overlap', 'code-root', 'protected', 'invalid', 'missing', 'permission']),
    folderIndex: count.optional(),
  }),
  /** A settings write by the Host, with the canonical hashes before and after. */
  'settings.changed': z.strictObject({ before: z.union([hex64, z.literal('')]), after: hex64 }),
  'settings.changed-outside': z.strictObject({ expected: z.union([hex64, z.literal('')]), actual: hex64 }),
  /** Written before the desktop app shows a file in Finder, previews it with Quick Look, opens it with its default app or in the chosen editor. */
  'file.reveal': fileAction,
  'file.quicklook': fileAction,
  'file.open': fileAction,
  'file.editor': fileAction,
  /** `via: 'grep'`: lines of the file returned by 搜索内容, and how many; never what was searched for. */
  'file.view': fileAction.extend({ bytes: count, via: z.literal('grep').optional(), lines: count.optional() }),
  /** Written before the person's edit of a session file replaces it; sizes only, never the content. */
  'file.edit': z.strictObject({
    sessionId: opaqueId,
    pathHash: hex64,
    type: z.enum(AUDIT_FILE_TYPES),
    /** `protected-path`: a path Latch writes only at R2 (hooks, manifests, CI, agent settings), by an approve:elevated device. */
    protection: z.enum(['none', 'protected-path']),
    before: count,
    after: count,
  }),
  'file.list': z.strictObject({ ...fileContext, rootHash: hex64, dirHash: hex64, hidden: z.boolean(), count, truncated: z.boolean() }),
  /** 诊断导出: written before the bundle is answered; counts only, never what it holds. */
  'diagnostics.exported': z.strictObject({ logLines: count, errors: count, harnesses: count, plugins: count }),
  /**
   * 导出全部, written before anything is made: which export, a hash of the folder it goes into and the kinds it writes
   * (never a path, a title or anything exported).
   */
  'data.exported': z.strictObject({
    exportHash: hex64,
    pathHash: hex64,
    kinds: z.array(z.enum(EXPORT_KINDS)).min(1).max(EXPORT_KINDS.length),
  }),
  /** How it ended: files written, sessions that could not be read, and whether a stopped one's folder was removed. */
  'data.export.result': z.strictObject({
    exportHash: hex64,
    outcome: z.enum(['done', 'failed', 'cancelled']),
    files: count,
    skipped: count,
    removed: z.boolean().optional(),
  }),
  /** Best-effort follow-up when an action audited before taking effect then failed to commit. */
  'action.failed': z.strictObject({ refSeq: z.number().int().min(1) }),
} as const
