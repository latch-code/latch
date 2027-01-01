import { z } from 'zod'
import { MAX_MODEL_FALLBACKS, MODEL_FAILURE_CLASSES, OWN_TURN_CAUSES } from '@latch-code/protocol'
import { attachmentId, count, hex64, opaqueId, prefixed } from './fields.ts'

const risk = z.enum(['R0', 'R1', 'R2'])
const attachmentEvent = z.strictObject({
  attachmentId,
  contentHash: hex64,
  bytes: z.number().int().nonnegative(),
  type: z.enum(['image', 'text', 'file']),
})

/** Sessions: prompts, queue, questions, attachments, approvals, cancels and full-access starts. */
export const SESSION_ACTIONS = {
  'agent.session.inspected': z.strictObject({
    customAgentId: opaqueId,
    projectId: opaqueId,
    targetSessionId: opaqueId,
    part: z.enum(['summary', 'changes', 'recent_turns']),
  }),
  'agent.session.follow': z.strictObject({
    customAgentId: opaqueId,
    projectId: opaqueId,
    operation: z.enum(['start', 'stop', 'ack']),
    count,
    events: z.enum(['result', 'attention', 'both']),
    duration: z.enum(['once', 'task', 'manual']),
  }),
  'agent.chat.history-searched': z.strictObject({ sessionId: opaqueId }),
  'agent.chat.project-sessions-read': z.strictObject({ sessionId: opaqueId, projectId: opaqueId.optional() }),
  'agent.chat.code-session-inspected': z.strictObject({
    sessionId: opaqueId,
    targetSessionId: opaqueId,
    part: z.enum(['summary', 'changes', 'recent_turns']),
  }),
  'task.conversation-reference.prepared': z.strictObject({
    source: opaqueId,
    history: z.literal('all-settled').optional(),
    includeToolOutputs: z.literal(true).optional(),
  }),
  'task.conversation-reference.created': z.strictObject({
    source: opaqueId,
    target: opaqueId,
    history: z.literal('all-settled').optional(),
    includeToolOutputs: z.literal(true).optional(),
  }),
  'task.conversation-reference.read': z.strictObject({ source: opaqueId, target: opaqueId }),

  /** A handoff is on record before its target starts; the materials and requirements are only counted and hashed. */
  'handoff.created': z.strictObject({
    itemId: opaqueId.optional(),
    handoffId: opaqueId,
    sourceSessionId: opaqueId,
    target: z.enum(['new-session', 'session']),
    targetSessionId: opaqueId.optional(),
    materials: count,
    files: count,
    decisions: count,
    returnScope: z.enum(['none', 'summary', 'summary-and-evidence']),
    promptHash: hex64,
    /** An Agent's dispatch that started under its saved level, with no review card. */
    unasked: z.literal(true).optional(),
    /** The person started the Agent's task with their own press: the actor is who decided, and no turn proposed it. */
    direct: z.literal(true).optional(),
  }),
  /** By a person, or (`by: 'host'`) by the Host when the target of an Agent's `start_code_session` settled. */
  'handoff.returned': z.strictObject({
    handoffId: opaqueId,
    sourceSessionId: opaqueId,
    targetSessionId: opaqueId,
    evidence: count,
    summaryHash: hex64,
    by: z.literal('host').optional(),
    outcome: z.enum(['completed', 'failed', 'cancelled', 'interrupted', 'unknown']).optional(),
  }),
  /**
   * A returned result handed to the Agent that dispatched it, before it is sent: as a turn of its own nobody pressed
   * (`turn`), or with the person's next turn in that chat (`person`).
   */
  'handoff.delivered': z.strictObject({
    handoffId: opaqueId,
    sessionId: opaqueId,
    via: z.enum(['turn', 'person']),
    promptHash: hex64,
  }),
  /**
   * News of the followed pull request of an Agent's dispatched Code session (`targetSessionId`) handed to that Agent in
   * its chat (`sessionId`), before it is sent: as a turn nobody pressed (`turn`) or with the person's next turn (`person`).
   * Counts and the PR's address by its hash; never the comments, repository or anyone's login.
   */
  'handoff.pr-news': z.strictObject({
    handoffId: opaqueId,
    customAgentId: opaqueId,
    sessionId: opaqueId,
    targetSessionId: opaqueId,
    via: z.enum(['turn', 'person']),
    comments: count,
    failures: count,
    urlHash: hex64,
    promptHash: hex64,
  }),
  /**
   * An Agent's draft of the commit message and pull request of the Code session it dispatched (`draft_delivery`), kept
   * before it is stored: the handoff, the Agent, its chat (`sessionId`) and the Code session, and the draft by its hash.
   * Never the text; nothing is committed, pushed or opened by it.
   */
  'handoff.delivery-drafted': z.strictObject({
    handoffId: opaqueId,
    customAgentId: opaqueId,
    sessionId: opaqueId,
    targetSessionId: opaqueId,
    draftHash: hex64,
  }),
  /** Withdrawn before a target existed, or closed once it had (`started`). */
  'handoff.withdrawn': z.strictObject({ handoffId: opaqueId, from: z.enum(['start-failed', 'start-unknown', 'started']) }),
  /**
   * 待办 (docs/ARCHITECTURE.md#待办): made, edited, deleted, a session joined or left; the title only by its hash.
   * `revision` is the one the change makes (the last one for a delete). A private session's joining is on record first.
   */
  'work.item.changed': z.strictObject({
    itemId: prefixed('itm'),
    revision: count,
    op: z.enum(['created', 'edited', 'deleted', 'joined', 'left']),
    sessionId: opaqueId.optional(),
    titleHash: hex64,
  }),
  /** Written before a session is started from the 待办; nothing starts without it. The session is in `joined` and `task.l3.started`. */
  'work.item.started': z.strictObject({ itemId: prefixed('itm'), requestHash: hex64 }),
  /**
   * A person posted in the 待办's thread, written before the post is kept or delivered; never its text. `target`: nobody,
   * one of its sessions (`sessionId`), or one of 我的 Agent (`sessionId` is its chat). The delivery itself is on record as
   * any message to that session.
   */
  'work.item.posted': z.strictObject({
    itemId: prefixed('itm'),
    postId: prefixed('pst'),
    target: z.enum(['none', 'session', 'agent', 'remote-agent']),
    customAgentId: opaqueId.optional(),
    targetAgentId: opaqueId.optional(),
    hostId: z
      .string()
      .regex(/^[a-z2-7]{52}$/u)
      .optional(),
    textHash: hex64.optional(),
    sessionId: opaqueId.optional(),
  }),
  /**
   * An agent proposed for the board (docs/ARCHITECTURE.md#agent-的提议), written before the proposal is kept; never its
   * text. `entries`: how many 待办 the proposal holds with this one (a group's later items add to the same proposal).
   */
  'work.proposal.made': z.strictObject({
    proposalId: prefixed('wpp'),
    kind: z.enum(['todo', 'change']),
    entries: count,
    external: z.boolean(),
    sessionId: opaqueId,
    customAgentId: opaqueId.optional(),
  }),
  /** A person accepted or dismissed `count` of a proposal's entries (or its change), written before the decision. */
  'work.proposal.decided': z.strictObject({
    proposalId: prefixed('wpp'),
    op: z.enum(['accepted', 'dismissed']),
    count,
    external: z.boolean(),
  }),
  /**
   * Teams. `team.started` is written before anything is accepted, made or started; `team.returned`
   * before the results are sent to the lead, with the hash of the message; `team.kept` when they will not be sent;
   * `team.stopped` when a person stops one. Never a title, a goal or a reply.
   */
  'team.started': z.strictObject({
    teamId: prefixed('tem'),
    leadSessionId: opaqueId,
    members: count,
    harnessIds: z.array(opaqueId).max(8),
    proposalId: prefixed('wpp').optional(),
    presetId: prefixed('tpr').optional(),
    automatic: z.literal(true).optional(),
    automaticEdits: z.literal(true).optional(),
  }),
  'team.returned': z.strictObject({ teamId: prefixed('tem'), leadSessionId: opaqueId, members: count, promptHash: hex64 }),
  'team.kept': z.strictObject({ teamId: prefixed('tem'), reason: z.enum(['lead-gone', 'device-removed', 'stopped']) }),
  'team.stopped': z.strictObject({ teamId: prefixed('tem') }),
  'team.deleted': z.strictObject({ teamId: prefixed('tem') }),
  /**
   * A later round on existing members (`team.round.started`, before any is sent; `by` a person or the lead's agent), and
   * the switch that lets the lead's agent make them: `team.dispatch.allowed` before it is on, `team.dispatch.ended` when
   * it goes off (the person, the device that allowed it removed or without `run`, or the team stopped).
   */
  'team.round.started': z.strictObject({
    teamId: prefixed('tem'),
    round: count,
    by: z.enum(['person', 'agent']),
    members: count,
    verification: z.literal(true).optional(),
    automaticEdits: z.literal(true).optional(),
  }),
  'team.dispatch.allowed': z.strictObject({ teamId: prefixed('tem'), leadSessionId: opaqueId }),
  'team.dispatch.ended': z.strictObject({ teamId: prefixed('tem'), reason: z.enum(['person', 'device-removed', 'stopped']) }),
  /** The switch that lets members' notes reach the members they concern: on before it is, ended as the dispatch one is. */
  'team.notes.allowed': z.strictObject({ teamId: prefixed('tem'), leadSessionId: opaqueId }),
  'team.notes.ended': z.strictObject({ teamId: prefixed('tem'), reason: z.enum(['person', 'device-removed', 'stopped', 'ended']) }),
  /** A member's agent wrote a note (`team_note`): its kind and how many files it names, never its words. */
  'team.member.noted': z.strictObject({
    teamId: prefixed('tem'),
    itemId: prefixed('itm'),
    kind: z.enum(['interface', 'decision', 'blocker']),
    files: z.number().int().min(0).max(64),
  }),
  'team.member.added': z.strictObject({
    teamId: prefixed('tem'),
    count,
    harnessIds: z.array(opaqueId).max(8),
  }),
  'team.member.stopped': z.strictObject({ teamId: prefixed('tem'), itemId: prefixed('itm'), afterTurn: z.boolean().optional() }),
  'team.member.continued': z.strictObject({
    teamId: prefixed('tem'),
    itemId: prefixed('itm'),
    edited: z.boolean(),
    interrupted: z.boolean(),
  }),
  'team.member.released': z.strictObject({ teamId: prefixed('tem'), itemId: prefixed('itm') }),
  /** A queued member started: by the Host once those it waited for were done (`dependency`), or by a person's 「现在开始」. */
  'team.member.started': z.strictObject({ teamId: prefixed('tem'), itemId: prefixed('itm'), by: z.enum(['dependency', 'person']) }),
  'team.acceptance.changed': z.strictObject({ teamId: prefixed('tem'), cleared: z.boolean() }),
  'team.preset.saved': z.strictObject({ presetId: prefixed('tpr'), roles: count, created: z.boolean() }),
  'team.preset.deleted': z.strictObject({ presetId: prefixed('tpr') }),
  /** A person marked the 待办 done (`closed`) or reopened it. */
  'project.proof.reworked': z.strictObject({ itemId: prefixed('itm'), revision: count, patchHash: hex64 }),
  'project.proof.accepted': z.strictObject({ itemId: prefixed('itm'), revision: count, patchHash: hex64 }),
  'work.item.closed': z.strictObject({ itemId: prefixed('itm'), closed: z.boolean() }),
  'task.question.answered': z.strictObject({ sessionId: opaqueId, questionId: opaqueId }),
  /** A person marked the results of a run nobody could vouch for as checked: the board stops listing it as waiting. */
  'task.unknown.checked': z.strictObject({ sessionId: opaqueId, count }),
  'task.prompt.queued': z.strictObject({ sessionId: opaqueId, itemId: opaqueId }),
  'task.prompt.sent': z.strictObject({ sessionId: opaqueId, itemId: opaqueId }),
  'task.prompt.edited': z.strictObject({ sessionId: opaqueId, itemId: opaqueId }),
  'task.prompt.reordered': z.strictObject({ sessionId: opaqueId, count }),
  'task.prompt.removed': z.strictObject({ sessionId: opaqueId, itemId: opaqueId }),
  'task.prompt.resumed': z.strictObject({ sessionId: opaqueId, count, mode: z.enum(['arm', 'send']) }),
  'task.prompt.cleared': z.strictObject({ sessionId: opaqueId, count, scope: z.enum(['all', 'dropped']) }),
  'attachment.add': attachmentEvent,
  'attachment.view': attachmentEvent,
  /** A device let go of its own uploads reserved for submissions it gave up; only those no saved message needs. */
  'attachment.released': z.strictObject({ requestId: opaqueId, count, bytes: z.number().int().nonnegative() }),
  'approval.decided': z.strictObject({
    approvalId: opaqueId,
    sessionId: opaqueId,
    harnessId: opaqueId,
    risk,
    advisory: z.boolean(),
    decision: z.enum(['allow', 'reject']),
    optionKind: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
    previewHash: hex64.optional(),
    /** The tool call it was asked for, as the session records it, to find the same call in `browser.call`. */
    toolCallId: opaqueId.optional(),
  }),
  'approval.stale': z.strictObject({ approvalId: opaqueId }),
  /** Written before a full-access session is spawned; nothing is spawned without it. */
  'task.l3.start-requested': z.strictObject({
    harnessId: opaqueId,
    launchHash: hex64,
    promptHash: hex64.optional(),
    folderCount: count.optional(),
    /** What the start chose from the harness's own options, its mode among them. */
    configHash: hex64.optional(),
    /** A harness on its own models whose requests go through the gateway: the service, and the route the launch covers. */
    providerId: opaqueId.optional(),
    routeHash: hex64.optional(),
  }),
  /** `definitionHash`: the launch fingerprint without the project's configuration, from drivers that report it. */
  'task.l3.started': z.strictObject({
    promptHash: hex64.optional(),
    sessionId: opaqueId,
    harnessId: opaqueId,
    launchHash: hex64,
    definitionHash: hex64.optional(),
    folderCount: count.optional(),
    configHash: hex64.optional(),
    providerId: opaqueId.optional(),
    routeHash: hex64.optional(),
    /** The Latch MCP servers the session gets as it starts, with their definitions' hashes (docs/MCP.md). */
    mcpSetHash: hex64.optional(),
  }),
  'task.l3.start-failed': z.strictObject({ harnessId: opaqueId, launchHash: hex64 }),
  /**
   * Bringing in a harness's own earlier sessions (docs/HARNESSES.md#接入已有会话), each step on record before it runs: the
   * external session only by its hash, never a title, a path or any content.
   */
  'history.list': z.strictObject({ harnessId: opaqueId, workspaceId: opaqueId }),
  /** A person chose to delete an imported session's original in its harness's own record too, before it is asked. */
  'history.original.deleted': z.strictObject({ sessionId: opaqueId, harnessId: opaqueId }),
  'history.preview': z.strictObject({ harnessId: opaqueId, workspaceId: opaqueId, agentSessionHash: hex64 }),
  'history.import': z.strictObject({
    /** The harness the session continues in; `from` is the one whose record it came from. */
    harnessId: opaqueId,
    from: opaqueId,
    mode: z.enum(['native', 'text']),
    requestHash: hex64,
    workspaceId: opaqueId.optional(),
    agentSessionHash: hex64.optional(),
    /** A text rebuild of a session brought in earlier. */
    fromTaskId: opaqueId.optional(),
    /** Native: the ID the Host chose for the new session. */
    taskId: opaqueId.optional(),
  }),
  'task.cancelled': z.strictObject({ sessionId: opaqueId, runId: opaqueId.optional(), forced: z.literal(true).optional() }),
  'task.config.changed': z.strictObject({ sessionId: opaqueId, configIdHash: hex64, toHash: hex64 }),
  /** `source`: the mode came from the Harness's own CLI configuration, not from a choice in the draft. */
  'task.mode.widened': z.strictObject({ sessionId: opaqueId, toHash: hex64, source: z.literal('cli-default').optional() }),
  /** The session moves to another route: a service's model (with the route as a start records it) or the harness's own. */
  'task.model.route-changed': z.strictObject({
    sessionId: opaqueId,
    toHash: hex64,
    providerId: opaqueId.optional(),
    routeHash: hex64.optional(),
  }),
  /** The session moves to another account of its preset (`from`, `to`: definition IDs); `sameStore` resumes it there. */
  'session.account.changed': z.strictObject({ sessionId: opaqueId, from: opaqueId, to: opaqueId, sameStore: z.boolean() }),
  /** 核对 settled a config change whose outcome was unknown; \`refSeq\` is the change's own entry. */
  'task.config.checked': z.strictObject({
    sessionId: opaqueId,
    configIdHash: hex64,
    toHash: hex64,
    outcome: z.enum(['applied', 'failed']),
    refSeq: z.number().int().min(1).optional(),
  }),
  'task.permission-drift': z.strictObject({ sessionId: opaqueId, observedHash: hex64 }),
  /** A turn of a session on a gateway route had a reply, and none of its requests came through the gateway. */
  'task.model.bypassed': z.strictObject({ sessionId: opaqueId }),
  /**
   * Written before a session's model request goes to another candidate: the service it leaves, the position of the one
   * it goes to among the session's candidates, and why by class. Never a model's name, a request or a reply.
   */
  'task.model.fallback': z.strictObject({
    sessionId: opaqueId,
    providerId: opaqueId,
    candidate: z.number().int().min(0).max(MAX_MODEL_FALLBACKS),
    errorClass: z.enum(MODEL_FAILURE_CLASSES),
  }),
  'task.approval-auto-rejected': z.strictObject({
    sessionId: opaqueId,
    reason: z.enum(['persistent-only', 'unknown-kind', 'subagent-wider', 'harness-declined']),
  }),
  /** A person stopped one subagent of the session; `subagentId` is its row's message ID. */
  'task.subagent.stopped': z.strictObject({ sessionId: opaqueId, subagentId: opaqueId }),
  /** A person stopped one piece of the session's background work. What it was may be a command line, so it is not here. */
  'task.background.stopped': z.strictObject({ sessionId: opaqueId }),
  /** A person let the command an added message waits for go on in the background. */
  'task.command.backgrounded': z.strictObject({ sessionId: opaqueId, messageId: opaqueId }),
  /** The process of a session at rest was asked to start while the person writes; no prompt went to it. */
  'task.warm.requested': z.strictObject({ sessionId: opaqueId }),
  /**
   * A call no person was asked about, in a mode where the harness's own model decides; written after the fact. Latch
   * 内置 writes it before the call runs: its model's verdict on an R2 call (`latch-model`, `referred` when it left the call
   * to the person), or an R2 call its level runs without asking (`mode`).
   */
  'task.tool.judged': z.strictObject({
    sessionId: opaqueId,
    callHash: hex64,
    modeHash: hex64,
    kind: z.enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other']),
    outcome: z.enum(['approved', 'denied', 'timed-out', 'aborted', 'unknown', 'ran-unasked', 'referred']),
    source: z.enum(['agent-report', 'no-ask-seen', 'latch-model', 'mode']),
  }),
  /** The Harness began a turn by itself after a person's message; written before Latch answers anything the turn asks. */
  'task.turn.self-started': z.strictObject({ sessionId: opaqueId, runId: opaqueId, cause: z.enum(OWN_TURN_CAUSES) }),
  /** Cross-agent session review started, applied back to the source session, or stopped. */
  'session.review.started': z.strictObject({
    reviewId: prefixed('rev'),
    sourceSessionId: opaqueId,
    scope: z.enum(['session', 'turn']),
    reviewerKind: z.enum(['harness', 'agent']),
    harnessId: opaqueId,
    customAgentId: opaqueId.optional(),
    sameHarness: z.boolean(),
    hasFocus: z.boolean(),
    promptHash: hex64,
  }),
  'session.review.applied': z.strictObject({
    reviewId: prefixed('rev'),
    sourceSessionId: opaqueId,
    findings: count,
    skipped: count,
    queued: z.boolean(),
    promptHash: hex64,
  }),
  'session.review.stopped': z.strictObject({
    reviewId: prefixed('rev'),
    sourceSessionId: opaqueId,
  }),
} as const
