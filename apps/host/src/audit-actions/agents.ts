import { z } from 'zod'
import { count, hex64, opaqueId } from './fields.ts'

/** Engine definitions and their probes; 我的 Agent and 通用; 定时任务. */
export const AGENT_ACTIONS = {
  'project.ledger.changed': z.strictObject({
    projectId: opaqueId,
    operation: z.enum(['excerpt', 'proposal', 'decision', 'accept', 'dismiss', 'assign', 'start-readonly', 'complete', 'retry']),
    requestHash: hex64,
  }),
  'project.governance.changed': z.strictObject({
    projectId: opaqueId,
    operation: z.enum(['limits', 'adopt', 'rollback', 'rehearse', 'propose']),
    customAgentId: opaqueId.optional(),
    revision: count,
    requestHash: hex64,
  }),
  'project.patrol.proposed': z.strictObject({ projectId: opaqueId, requestHash: hex64 }),
  'project.governance.clamped': z.strictObject({ projectId: opaqueId }),
  'project.setup.approved': z.strictObject({ projectId: opaqueId, requestHash: hex64 }),
  'project.setup.revoked': z.strictObject({ projectId: opaqueId }),
  'project.setup.started': z.strictObject({ projectId: opaqueId, requestHash: hex64 }),
  'project.coordinator.changed': z.strictObject({
    projectId: opaqueId,
    operation: z.enum(['bind', 'unbind', 'retire', 'abandon-start', 'settings', 'goal', 'memory-add', 'memory-remove']),
    customAgentId: opaqueId.optional(),
    sharePersonalMemory: z.boolean(),
    roleRevision: count.optional(),
    dispatchMode: z.enum(['always', 'smart', 'defaults']).optional(),
    milestone: count,
    revision: count,
  }),
  'project.coordinator.sent': z.strictObject({
    projectId: opaqueId,
    customAgentId: opaqueId,
    milestone: count,
    requestHash: hex64,
  }),
  /** `recreated`: the Agent already had a home and nothing was at its path, so it is made again, new and empty. */
  'agent.home.assigned': z.strictObject({ homeHash: hex64, recreated: z.literal(true).optional() }),
  /**
   * An Agent's home about to be removed for good (written before; without it the home stays), and what became of it.
   * `homeHash` and `rootHash` name it without a path; `entries`: how many were removed.
   */
  'agent.folder.removing': z.strictObject({ customAgentId: opaqueId, homeHash: hex64, rootHash: hex64 }),
  'agent.folder.removed': z.strictObject({
    customAgentId: opaqueId,
    homeHash: hex64,
    rootHash: hex64,
    outcome: z.enum([
      'deleted',
      'absent',
      'changed',
      'unconfirmed',
      'unverified',
      'in-use',
      'mount',
      'too-large',
      'unavailable',
      'audit-failed',
      'failed',
    ]),
    entries: count,
  }),
  /** 导出后删除: a home about to be written into an archive in the folder `destinationHash` names, and how it ended. */
  'agent.folder.exporting': z.strictObject({
    customAgentId: opaqueId,
    homeHash: hex64,
    rootHash: hex64,
    exportHash: hex64,
    destinationHash: hex64,
  }),
  'agent.folder.exported': z.strictObject({
    customAgentId: opaqueId,
    homeHash: hex64,
    rootHash: hex64,
    exportHash: hex64,
    outcome: z.enum(['done', 'failed', 'cancelled', 'too-large', 'changed']),
    entries: count,
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  /** The live Harness guard was verified before sending this mention's prompt; this does not attest delivery or completion. */
  'agent.consultation.guard-verified': z.strictObject({
    harnessId: opaqueId,
    sessionId: opaqueId,
    runId: opaqueId,
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    executionId: hex64,
  }),
  'agent.batch.control': z.strictObject({
    customAgentId: opaqueId,
    batchId: opaqueId,
    operation: z.enum(['pause', 'resume', 'stop', 'revoke']),
  }),
  'agent.mentioned': z.strictObject({
    /** Absent on a person's delivery from a device, sent from no Agent's chat. */
    sourceAgentId: opaqueId.optional(),
    targetAgentId: opaqueId,
    initiator: z.enum(['agent', 'person']),
    consultationMode: z.enum(['text-only', 'own-permissions']).optional(),
    textHash: hex64,
  }),
  'agent.room.changed': z.strictObject({
    roomId: opaqueId,
    operation: z.enum(['create', 'update', 'delete', 'archive', 'member-add', 'member-remove']),
    memberCount: count,
  }),
  'agent.room.posted': z.strictObject({
    roomId: opaqueId,
    messageId: opaqueId,
    authorKind: z.enum(['person', 'agent']),
    targetAgentId: opaqueId.optional(),
    hostId: opaqueId.optional(),
    remoteAgentId: opaqueId.optional(),
    relayDepth: count,
    textHash: hex64,
  }),
  'agent.room.handoff': z.strictObject({
    roomId: opaqueId,
    agentId: opaqueId,
    fromHarnessId: opaqueId,
    toHarnessId: opaqueId,
    sessionId: opaqueId.optional(),
  }),
  'agent.room.control': z.strictObject({
    roomId: opaqueId,
    operation: z.enum(['pause', 'resume', 'stop', 'continue-limit', 'steer', 'retry', 'ignore-question', 'restore-question']),
    sessionId: opaqueId.optional(),
    messageId: opaqueId.optional(),
  }),
  'agent.side-question.asked': z.strictObject({ requestHash: hex64 }),
  /**
   * The Agent's one chat can never run again because its home is under another start directory than the Host's now:
   * the chat stays to read and the person's message that found this starts the new chat (`sessionId` is the old one).
   */
  'agent.chat.retired': z.strictObject({ customAgentId: opaqueId, sessionId: opaqueId, reason: z.enum(['home-moved', 'harness-changed']) }),
  /** The retire above did not happen after all: the new chat's start was refused before it began, so `sessionId` is back. */
  'agent.chat.restored': z.strictObject({
    customAgentId: opaqueId,
    sessionId: opaqueId,
    reason: z.enum(['start-refused', 'not-committed']),
  }),
  'agent.skill.history-read': z.strictObject({ sessionId: opaqueId, customAgentId: opaqueId.optional() }),
  'agent.changed': z.strictObject({
    kind: z.enum(['agent', 'general', 'memory', 'proposal', 'user-profile', 'skill-use', 'skill-assessment', 'skill-restore']),
    operation: z.enum(['create', 'update', 'delete']),
    before: hex64,
    after: hex64,
    customAgentId: opaqueId.optional(),
    /** A memory saved from a proposal, put back by 撤销, or confirmed as the person's own (设为我说的). */
    via: z.enum(['proposal', 'automatic', 'undo', 'own']).optional(),
    /** 「谁能找它」 after a change that touched it: everyone a plugin lets through, or the list and how many are on it. */
    reach: z.enum(['open', 'listed']).optional(),
    reachPeople: count.optional(),
  }),
  /** An Agent written to a file for the person, and one created from such a file: IDs and counts only. */
  'agent.exported': z.strictObject({ customAgentId: opaqueId, memories: count, schedules: count }),
  /**
   * `github_read`, before `gh` runs: which repository (`repoHash`, of its lower-case `host/owner/name`), which number,
   * and whether it needed nobody's answer (`watched`, `named`, or `woken`: the very item the session was woken for) or
   * was approved. Never what it read.
   */
  'github.read': z.strictObject({
    customAgentId: opaqueId,
    sessionId: opaqueId,
    repoHash: hex64,
    number: count,
    kind: z.enum(['issue', 'pull', 'either']),
    grant: z.enum(['watched', 'named', 'woken', 'approved']),
  }),
  /**
   * A GitHub event about to start a turn nobody pressed for (`wakeOn`), written before the turn: which Agent, what kind
   * of event, the repository (`repoHash`, as `github.read`) and the pull request or issue number (none for CI).
   * `continued`: the turn goes to the topic session an earlier event of the same thing opened. Never a title.
   */
  'agent.wake.started': z.strictObject({
    customAgentId: opaqueId,
    kind: z.enum(['review', 'ci', 'issue']),
    repoHash: hex64,
    number: count.optional(),
    continued: z.boolean(),
    requestHash: hex64,
    promptHash: hex64,
  }),
  'agent.imported': z.strictObject({ customAgentId: opaqueId, memories: count, schedules: count, fileHash: hex64 }),
  /** Submission to the Agent's proposal channel. An automatic save has a separate agent.changed record. */
  'agent.memory.proposed': z.strictObject({
    origin: z.enum(['user', 'agent']),
    external: z.boolean(),
    customAgentId: opaqueId.optional(),
    /** A memory, schedule, or reusable skill; absent on records written before schedules could be proposed. */
    kind: z.enum(['memory', 'schedule', 'skill']).optional(),
  }),
  'automation.changed': z.strictObject({ operation: z.enum(['create', 'update', 'delete']), before: hex64, after: hex64 }),
  'automation.ran': z.strictObject({ trigger: z.enum(['schedule', 'manual']), attempt: hex64 }),
  /** Opening an Agent's chat starts its process ahead of the next message: which Agent and its one chat, nothing else. */
  'agent.warm.requested': z.strictObject({ customAgentId: opaqueId, sessionId: opaqueId }),
  'agent.probe.requested': z.strictObject({ agentId: opaqueId, launchHash: hex64 }),
  'agent.probed': z.strictObject({ agentId: opaqueId, launchHash: hex64, status: z.enum(['ready', 'authentication-required', 'failed']) }),
  /** A harness started only to say what it offers: an empty session with no prompt, or its own model list. */
  'agent.catalogue.requested': z.strictObject({ agentId: opaqueId, auto: z.boolean() }),
  'agent.catalogue.read': z.strictObject({ agentId: opaqueId, ok: z.boolean() }),
  /** 读取 of a Harness's own MCP servers (Codex's app-server): it starts the servers it has configured to answer. */
  'agent.mcp.requested': z.strictObject({ agentId: opaqueId }),
  'agent.mcp.read': z.strictObject({ agentId: opaqueId, ok: z.boolean() }),
  'agent.models.changed': z.strictObject({ agentId: opaqueId, count: z.number().int().min(0).max(32) }),
  /** The program's status command is about to run. */
  'agent.login.requested': z.strictObject({ agentId: opaqueId }),
  /** The program's status command ran; the status is all that is kept of what it said. */
  'agent.login.checked': z.strictObject({ agentId: opaqueId, status: z.enum(['authenticated', 'unauthenticated', 'unknown']) }),
  /** A login opened in this computer's terminal: `harness`, one the harness advertised; otherwise the preset's command. */
  'agent.login.opened': z.strictObject({ agentId: opaqueId, source: z.enum(['harness', 'service']).optional() }),
  /** A Harness update opened in this computer's terminal: only IDs and count, never command text. */
  'agent.update.opened': z.strictObject({
    agentId: opaqueId,
    count: z.number().int().min(1).max(32),
    workspaceId: opaqueId,
  }),
  /**
   * The Host read a preset CLI's own key and is about to ask the vendor's official endpoint for its balance
   * (`cli-quota.ts`). Which Harness only: never the key, the balance or the account.
   */
  'agent.quota.read': z.strictObject({ agentId: opaqueId, presetId: z.literal('dsh') }),
  /** Someone looked at the limits and the harness is about to be asked: its command, a request, or the Host's own read. */
  'agent.quota.requested': z.strictObject({ agentId: opaqueId }),
  /** Someone asked to redeem one rate-limit reset pass on this Harness. */
  'agent.quota.reset': z.strictObject({ agentId: opaqueId, requestHash: hex64 }),
  /** The harness is about to be asked to log out. */
  'agent.logout': z.strictObject({ agentId: opaqueId }),
  /** `sharedSessions`: a Codex or Claude account added to keep the default account's session history (true) or its own. */
  'agent.defined': z.strictObject({
    agentId: opaqueId,
    definitionHash: hex64,
    created: z.boolean(),
    sharedSessions: z.boolean().optional(),
  }),
  /** `directoryRemoval`: the account directory Latch made is about to be removed for good with it. */
  'agent.deleted': z.strictObject({ agentId: opaqueId, directoryRemoval: z.literal(true).optional() }),
} as const
