import { useEffect, useMemo, useRef, useState } from 'react'

import {
  AGENT_MEMORY_CATEGORIES,
  CORE_MEMORY_LIMITS,
  GENERAL_FACT_LIMITS,
  USER_PROFILE_MAX_CHARS,
  inferredMemory,
  outsideMemory,
  type AgentMemory,
  type AgentMemoryCategory,
  type AgentMemoryChange,
  type AgentUserProfile,
  type CustomAgent,
  type CustomAgentSummary,
  type MemoryProposal,
} from '@latch-code/protocol'
import {
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  FilterPills,
  Hint,
  IconButton,
  SearchField,
  StatusWord,
  Switch,
  SwitchRow,
  TextAreaField,
  EditGlyph,
  PinGlyph,
  PlusGlyph,
  TrashGlyph,
  UndoGlyph,
} from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { relativeTime } from '../format.ts'
import { TakesEffect, WriteNotice } from './AgentForm.tsx'
import { ProposalRow } from './ProposalRow.tsx'
import { SkillProposalRow } from './SkillProposalRow.tsx'
import { originWords } from './proposals.ts'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'
import { isWriteId, useRetainedAgentWrites, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'
import { MessageError } from '../core/api.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

/** How many pins before the limit its count appears, while there is still room to choose. */
const CORE_NEAR_LIMIT = 4

type MemoryFilter = 'all' | 'core' | 'inferred' | AgentMemoryCategory

const COPY = defineCopy(
  {
    external: '来自外部内容',
    untitled: '未命名对话',
    modified: '已修改',
    aboutYou: '关于你',
    profileLimit: '超过 6 KB，请缩短后再保存。',
    aboutYouEmpty: '写下你的技术栈、沟通习惯或汇报偏好，开启共享的 Agent 都会记住。',
    editAboutYou: '编辑',
    writeAboutYou: '填写',
    aboutYouBadge: '跨 Agent 共享',
    aboutYouLabel: '关于你',
    aboutYouPlaceholder: '例如：代码默认使用 TypeScript 和 pnpm；汇报先给结论和需要我拍板的选项。',
    shareGeneral: '对这位 Agent 共享「关于你」',
    shareDetail:
      '把「关于你」（及曾保留的通用记忆）只读带给这个 Agent，标明是你告诉 Latch 的。导入的和来自外部内容的不带。最多带最近的 24 条、6 KB。只有能查看全部内容的设备发出的对话才会带入。',
    thisAgent: '只给这个 Agent',
    autoMemory: '自动记忆',
    autoOn: '从对话中记下你的偏好和经验，只在你和它聊天时参考。',
    autoWithMaterial: '记忆中有外部资料，新的推断只列为建议。你仍可以说「记住…」。',
    autoUnavailable: '当前运行方式只会参考已有记忆。你仍可以说「记住…」来添加记忆。',
    autoOff: '已暂停记录和使用它的推断。你仍可以直接说「记住…」。',
    autoHelp: '关闭后保留已有记录，暂停使用推断。已发给模型的内容会留在原上下文中。',
    inferred: '自动记下',
    suggestions: (count: number) => `记忆建议（${formatNumber(count)}）`,
    suggestionDetail: '可以忽略这些建议。外部内容保存后仅作资料，参考这些资料时，新的推断也只列为建议。',
    personalMemoryDetail: '你说「记住…」时会直接保存。自动记录只用于个人对话，和共享的「关于你」分开。你可以随时修改或删除。',
    memoryDetail:
      '只有你能写，只有这个 Agent 会用，工具不会改写它。标为「核心」的记忆优先常驻在每轮上下文（最多 24 条、8 KB），其余记忆由 Agent 按需检索。导入的和来自外部内容的记忆只作为资料带给 Agent，点「设为我说的」后才算你的话。',
    coreBadge: '核心',
    coreCount: (count: number, max: number) => `核心 ${formatNumber(count)} / ${formatNumber(max)}`,
    pinCore: '设为核心记忆',
    unpinCore: '取消核心记忆',
    pinCoreCheckbox: '设为核心记忆（每轮对话优先常驻）',
    categoryLabel: '记忆分类',
    categoryNone: '不分类',
    categories: {
      preference: '偏好',
      decision: '决策',
      knowledge: '知识',
      lesson: '经验',
    } satisfies Record<AgentMemoryCategory, string>,
    filterLabel: '筛选记忆',
    filterPlaceholder: '按关键词筛选记忆…',
    filterAll: '全部',
    filterNoMatch: '没有匹配的记忆',
    clearFilter: '清除筛选',
    add: '添加',
    proposals: '提议',
    saveAllTrusted: (count: number) => `保存全部可信 (${formatNumber(count)})`,
    newMemory: '新记忆',
    cancel: '取消',
    save: '保存',
    empty: '还没有记忆',
    memory: '记忆',
    editMemory: '修改记忆',
    saved: '已保存',
    undone: '已撤销',
    imported: '导入',
    markedMine: '已设为你说的',
    asReference: '作为资料',
    markMine: '设为我说的',
    undoEdit: '撤销修改',
    edit: '修改',
    delete: '删除',
    deleted: '已删除',
    deletedAt: '已删除 ·',
    sevenDays: '7 天',
    undoWindow: '7 天后或按「清除」后不能再撤销，记忆与它的提议里不再留这段文字；对话里的记录不变。',
    undo: '撤销',
    clear: '清除',
    confirmClear: '清除这条记忆？',
    permanent: '清除后不能再撤销。',
    clearFailed: '没有清除，原因见页面上的说明。',
    confirmDelete: '删除这条记忆？',
    deleteDetail: '后续上下文不会收到这条记忆。外部 Harness 已收到的内容会保留在原上下文，直到清空上下文。',
    deleteFailed: '没有删除，原因见页面上的说明。',
  },
  {
    external: 'From external content',
    untitled: 'Untitled chat',
    modified: 'Edited',
    aboutYou: 'About you',
    profileLimit: 'Over 6 KB. Shorten this before saving.',
    aboutYouEmpty: 'Add your tech stack, working style, or reporting preferences so Agents with sharing enabled remember you.',
    editAboutYou: 'Edit',
    writeAboutYou: 'Add',
    aboutYouBadge: 'Shared across Agents',
    aboutYouLabel: 'About you',
    aboutYouPlaceholder: 'e.g. Default to TypeScript and pnpm; lead with conclusions and decisions waiting on me.',
    shareGeneral: 'Share “About you” with this Agent',
    shareDetail:
      'Shares “About you” (and any confirmed General memories) read-only with this Agent as your own words. Excludes imports and external content. Up to 24 entries and 6 KB, only in conversations started on devices with full access.',
    thisAgent: 'Used only by this Agent',
    autoMemory: 'Automatic memory',
    autoOn: 'Learn preferences and lessons from your chats for this Agent to reference only when chatting with you.',
    autoWithMaterial:
      'With external references in memory, new inferences stay as suggestions. You can still say “Remember…” to save a note.',
    autoUnavailable: 'This engine can use existing memories. Say “Remember…” to add a new one.',
    autoOff: 'Learning and using inferences is paused. You can still say “Remember…” to save a memory.',
    autoHelp:
      'Turning this off keeps existing notes and pauses their use. Anything already sent to the model stays in its original context.',
    inferred: 'Automatic',
    suggestions: (count: number) => plural(count, { one: '{n} memory suggestion', other: '{n} memory suggestions' }),
    suggestionDetail:
      'You can ignore these suggestions. External content is saved as reference material. While using it, the Agent keeps new inferences as suggestions.',
    personalMemoryDetail:
      'Say “Remember…” to save something directly. Chat notes stay separate from your shared “About you” profile. You can edit or delete them any time.',
    memoryDetail:
      'Only you can write these memories, and only this Agent uses them. Core memories are prioritized in every turn (up to 24 entries, 8 KB), while remaining memories are recalled on demand. Imported memories and external content stay reference material until you choose Mark as my words.',
    coreBadge: 'Core',
    coreCount: (count: number, max: number) => `Core ${formatNumber(count)} / ${formatNumber(max)}`,
    pinCore: 'Pin as core memory',
    unpinCore: 'Unpin core memory',
    pinCoreCheckbox: 'Pin as core memory (prioritized every turn)',
    categoryLabel: 'Category',
    categoryNone: 'None',
    categories: {
      preference: 'Preference',
      decision: 'Decision',
      knowledge: 'Knowledge',
      lesson: 'Lesson',
    } satisfies Record<AgentMemoryCategory, string>,
    filterLabel: 'Filter memories',
    filterPlaceholder: 'Filter memories by keyword…',
    filterAll: 'All',
    filterNoMatch: 'No matching memories',
    clearFilter: 'Clear filter',
    add: 'Add',
    proposals: 'Proposals',
    saveAllTrusted: (count: number) => `Save all trusted (${formatNumber(count)})`,
    newMemory: 'New memory',
    cancel: 'Cancel',
    save: 'Save',
    empty: 'No memories yet',
    memory: 'Memory',
    editMemory: 'Edit memory',
    saved: 'Saved',
    undone: 'Undone',
    imported: 'Imported',
    markedMine: 'Marked as your words',
    asReference: 'Reference material',
    markMine: 'Mark as my words',
    undoEdit: 'Undo edit',
    edit: 'Edit',
    delete: 'Delete',
    deleted: 'Deleted',
    deletedAt: 'Deleted ·',
    sevenDays: '7 days',
    undoWindow:
      'You can undo deletion within 7 days, until you choose Clear. After that, the memory and its proposal no longer contain the text. The conversation history is retained.',
    undo: 'Undo',
    clear: 'Clear',
    confirmClear: 'Clear this memory?',
    permanent: 'Clearing is permanent.',
    clearFailed: 'Couldn’t clear the memory. See the explanation on this page.',
    confirmDelete: 'Delete this memory?',
    deleteDetail:
      'Deletion removes this memory from future context. An external Harness keeps the copy it already received until you clear its context.',
    deleteFailed: 'Couldn’t delete the memory. See the explanation on this page.',
  },
)

/** A recovered decision may only target a memory suggestion the current Host still lists for this Agent. */
export function autoMemoryPolicy(ids: readonly string[]): RetainedWritePolicy {
  return {
    bucket: 'auto-memory',
    emptyKey: 'memory:auto',
    memoryOnly: false,
    // Persist only IDs and the switch value and revision. Neither memory text nor arbitrary patches may be replayed.
    build(owner, key, body) {
      if (!body || typeof body !== 'object' || !('requestId' in body) || !isWriteId(body.requestId) || typeof key !== 'string') return null
      const path = `custom-agents/${encodeURIComponent(owner)}`
      if (key !== 'memory:auto') {
        const match = /^proposal:(prp_[a-f0-9-]{36}):(save|dismiss)$/u.exec(key)
        if (!match || !match[1] || !isWriteId(match[1].slice(4)) || !ids.includes(match[1]) || Object.keys(body).length !== 1) return null
        const id = match[1]
        return { key, method: 'POST', path: `${path}/proposals/${id}/${match[2]}`, body: { requestId: body.requestId } }
      }
      if (Object.keys(body).length !== 3 || !('autoMemory' in body) || typeof body.autoMemory !== 'boolean') return null
      if (
        !('baseRevision' in body)
        || typeof body.baseRevision !== 'number'
        || !Number.isSafeInteger(body.baseRevision)
        || body.baseRevision < 1
      )
        return null
      return {
        key,
        method: 'PATCH',
        path,
        body: { requestId: body.requestId, baseRevision: body.baseRevision, autoMemory: body.autoMemory },
      }
    },
    copy: defineCopy(
      {
        pending: '上次记忆操作的结果尚未确认。重试会发送同一请求。',
        unread: '暂时无法核对上次操作。请先刷新记忆页，核对后再决定是否放弃等待。',
        storage: '浏览器无法保留待确认记录。请允许浏览器存储后重试。',
        invalid: '自动记忆设置无效，请刷新后重试。',
      },
      {
        pending: 'The last memory change is unconfirmed. Retrying sends the same request.',
        unread: 'Couldn’t verify the last change. Refresh and check your memories before you stop waiting.',
        storage: 'The browser couldn’t keep the pending request. Allow browser storage and try again.',
        invalid: 'Invalid automatic memory setting. Refresh and try again.',
      },
    ),
  }
}

interface AutomaticMemory {
  agent: CustomAgentSummary
  canLearn: boolean
  deviceId: string
  allowed: boolean
}

function AutoMemoryControls({
  agent,
  canLearn,
  deviceId,
  allowed,
  disabled,
  onReload,
  proposals,
  effect,
  hasMaterial,
}: AutomaticMemory & {
  disabled: boolean
  onReload: () => void
  proposals: MemoryProposal[]
  effect: string | undefined
  hasMaterial: boolean
}) {
  const candidates = proposals.filter(item => item.kind === undefined && !item.automatic)
  const ids = candidates.map(item => item.id).join(',')
  const policy = useMemo(() => autoMemoryPolicy(ids.split(',')), [ids])
  const writes = useRetainedAgentWrites(policy, agent.id, deviceId, allowed, onReload)
  const locked = disabled || !allowed || writes.storageBlocked || writes.held || writes.saving
  const suggestions = candidates.filter(item => item.state === 'pending')
  return (
    <>
      <SwitchRow
        title={COPY.autoMemory}
        checked={!agent.autoMemoryOff}
        disabled={locked}
        description={
          agent.autoMemoryOff ? COPY.autoOff : !canLearn ? COPY.autoUnavailable : hasMaterial ? COPY.autoWithMaterial : COPY.autoOn
        }
        tooltip={COPY.autoHelp}
        onCheckedChange={next => {
          void writes.run('memory:auto', `custom-agents/${encodeURIComponent(agent.id)}`, 'PATCH', {
            autoMemory: next,
            baseRevision: agent.revision,
          })
        }}
      />
      <WriteNotice
        state={writes.state}
        onRetry={() => void writes.retry()}
        onReload={() => {
          writes.clear()
          onReload()
        }}
        onAbandon={() => void writes.abandonPending()}
      />
      {suggestions.length > 0 && (
        <details className="agent-memory-suggestions">
          <summary>{COPY.suggestions(suggestions.length)}</summary>
          <div className="agent-memory-proposals">
            <p>{COPY.suggestionDetail}</p>
            {suggestions.toReversed().map(proposal => (
              <ProposalRow
                key={proposal.id}
                owner={agent.id}
                proposal={proposal}
                writes={writes}
                effect={effect}
                disabled={locked}
                compact
                optional
              />
            ))}
          </div>
        </details>
      )}
    </>
  )
}

/** A memory saved from a proposal: who it came from, its topic (a link while the topic is listed) and when. */
function MemorySource({
  memory,
  topicTitle,
  onOpenTopic,
}: {
  memory: AgentMemory
  topicTitle: (sessionId: string) => string | undefined
  onOpenTopic?: ((sessionId: string) => void) | undefined
}) {
  const source = memory.source
  if (!source) return null
  const title = topicTitle(source.sessionId)
  return (
    <span className="agent-memory-source">
      <span>{originWords(source.origin)}</span>
      {source.external && <StatusWord tone="warn">{COPY.external}</StatusWord>}
      {title !== undefined
        && (onOpenTopic ? (
          <button
            type="button"
            className="agent-memory-topic"
            onClick={() => {
              onOpenTopic(source.sessionId)
            }}>
            <VisibleText text={title || COPY.untitled} />
          </button>
        ) : (
          <span className="agent-memory-topic">
            <VisibleText text={title || COPY.untitled} />
          </span>
        ))}
      <time dateTime={source.proposedAt}>{relativeTime(source.proposedAt)}</time>
      {memory.edited && <span>{COPY.modified}</span>}
    </span>
  )
}

export interface SharedProfileBinding {
  agent: CustomAgentSummary
  canRun: boolean
  profile?: AgentUserProfile | undefined
  onSaved?: ((saved: AgentUserProfile) => void) | undefined
}

/**
 * 「关于你」: workspace-wide user profile (`USER.md`) + per-Agent sharing switch. Works in every workspace without
 * requiring a legacy v3 `通用` record, while seamlessly counting any retained `通用` facts alongside it.
 */
function KnowsYou({ binding, disabled, writes }: { binding: SharedProfileBinding; disabled: boolean; writes: AgentWrites }) {
  const { agent, canRun, profile, onSaved } = binding
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [baseRevision, setBaseRevision] = useState(0)
  const tooLong = editing && new TextEncoder().encode(draft.trim()).length > GENERAL_FACT_LIMITS.bytes
  const on = agent.generalFactsOff !== true
  const switchState = writeFor(writes.state, `knows-you:${agent.id}`)
  const profileState = writeFor(writes.state, 'user-profile')
  const locked = !canRun || disabled || writes.saving || writes.held
  const content = profile?.content.trim() ?? ''
  const saveProfile = async () => {
    if (locked || tooLong) return
    const saved = await writes.run<AgentUserProfile>('user-profile', 'custom-agents/user-profile', 'PUT', {
      content: draft.trim(),
      baseRevision,
    })
    if (saved) {
      setEditing(false)
      onSaved?.(saved)
    }
  }

  return (
    <section className="agent-shared-profile" aria-label={COPY.aboutYou}>
      <div className="agent-shared-profile-bar">
        <div className="agent-shared-profile-main">
          <div className="agent-shared-profile-title">
            <h4>{COPY.aboutYou}</h4>
            <Hint label={COPY.aboutYouBadge}>{COPY.shareDetail}</Hint>
          </div>
          {!editing && profile !== undefined && (
            <p className={content ? 'agent-shared-profile-preview' : 'agent-shared-profile-preview is-empty'}>
              {content || COPY.aboutYouEmpty}
            </p>
          )}
        </div>
        <div className="agent-shared-profile-controls">
          {profile !== undefined && !editing && (
            <Button
              size="xs"
              variant={content ? 'ghost' : 'outline'}
              icon={content ? EditGlyph : PlusGlyph}
              disabled={locked}
              onClick={() => {
                writes.clear()
                setBaseRevision(profile.revision)
                setDraft(profile.content)
                setEditing(true)
              }}>
              {content ? COPY.editAboutYou : COPY.writeAboutYou}
            </Button>
          )}
          <Switch
            label={COPY.shareGeneral}
            checked={on}
            disabled={locked}
            onCheckedChange={next => {
              void writes.run(`knows-you:${agent.id}`, `custom-agents/${encodeURIComponent(agent.id)}`, 'PATCH', {
                generalFacts: next,
                baseRevision: agent.revision,
              })
            }}
          />
        </div>
      </div>

      {editing && (
        <form
          className="agent-shared-profile-form"
          onSubmit={event => {
            event.preventDefault()
            void saveProfile()
          }}>
          <TextAreaField
            label={COPY.aboutYouLabel}
            value={draft}
            rows={3}
            maxLength={USER_PROFILE_MAX_CHARS}
            placeholder={COPY.aboutYouPlaceholder}
            autoFocus
            disabled={locked}
            onChange={event => setDraft(event.target.value)}
          />
          {tooLong && (
            <p className="skill-proposal-warn" role="status">
              {COPY.profileLimit}
            </p>
          )}
          <WriteNotice
            state={profileState}
            onRetry={() => void writes.retry<AgentUserProfile>().then(saved => saved && (setEditing(false), onSaved?.(saved)))}
          />
          <div className="agent-form-actions">
            <span className="agent-form-spacer" />
            <Button
              size="sm"
              disabled={writes.saving}
              onClick={() => {
                setEditing(false)
              }}>
              {COPY.cancel}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={locked || tooLong || draft.trim() === content}
              loading={profileState !== null && 'phase' in profileState && profileState.phase === 'saving'}>
              {COPY.save}
            </Button>
          </div>
        </form>
      )}
      <WriteNotice state={switchState} onRetry={() => void writes.retry()} />
    </section>
  )
}

function CategoryPicker({
  value,
  disabled,
  onChange,
}: {
  value: AgentMemoryCategory | undefined
  disabled: boolean
  onChange: (next: AgentMemoryCategory | undefined) => void
}) {
  const options: Array<{ value: 'none' | AgentMemoryCategory; label: string }> = [
    { value: 'none', label: COPY.categoryNone },
    ...AGENT_MEMORY_CATEGORIES.map(cat => ({ value: cat, label: COPY.categories[cat] })),
  ]
  return (
    <div className="agent-memory-cat-picker">
      <span className="agent-memory-cat-label">{COPY.categoryLabel}</span>
      <FilterPills<'none' | AgentMemoryCategory>
        label={COPY.categoryLabel}
        value={value ?? 'none'}
        options={options}
        onValueChange={picked => {
          if (disabled) return
          onChange(picked === 'none' ? undefined : picked)
        }}
      />
    </div>
  )
}

/**
 * 记忆: the personal chat's notes, optional suggestions and a separate shared profile. On older Hosts all
 * proposals still require a decision.
 */
export function MemoryTab({
  owner,
  memories,
  changes = [],
  proposals = [],
  effect,
  writes,
  disabled,
  onReload,
  onBatchSaveStateChange,
  onAdoptMemory,
  onAdoptAgent,
  topicTitle = () => undefined,
  onOpenTopic,
  knowsYou,
  sharedProfile,
  automatic,
  link,
}: {
  owner: string
  memories: AgentMemory[]
  /** Each memory's last edit or delete that can still be undone. */
  changes?: AgentMemoryChange[]
  proposals?: MemoryProposal[]
  /** When a saved proposal takes effect, where every topic of this Agent runs on one kind of Harness. */
  effect?: string | undefined
  writes: AgentWrites
  disabled: boolean
  onReload: () => void
  onBatchSaveStateChange?: ((active: boolean) => void) | undefined
  onAdoptMemory?: ((memory: AgentMemory) => void) | undefined
  onAdoptAgent?: ((agent: CustomAgent) => void) | undefined
  /** A topic's title while it is listed on this device; undefined otherwise. */
  topicTitle?: (sessionId: string) => string | undefined
  onOpenTopic?: ((sessionId: string) => void) | undefined
  /** Backwards-compatible legacy prop; superseded when `sharedProfile` is supplied. */
  knowsYou?: { agent: CustomAgentSummary; canRun: boolean } | undefined
  /** Workspace-wide 「关于你」 profile and per-Agent sharing switch. */
  sharedProfile?: SharedProfileBinding | undefined
  automatic?: AutomaticMemory | undefined
  link?: { memoryId: string } | undefined
}) {
  const [adding, setAdding] = useState(false)
  const [text, setText] = useState('')
  const [newPinned, setNewPinned] = useState(false)
  const [newCategory, setNewCategory] = useState<AgentMemoryCategory | undefined>(undefined)
  const [editing, setEditing] = useState<{
    id: string
    text: string
    pinned: boolean
    category: AgentMemoryCategory | undefined
  } | null>(null)
  const [deleting, setDeleting] = useState<AgentMemory | null>(null)
  const [clearing, setClearing] = useState<{ memoryId: string; baseRevision: number } | null>(null)
  const [filter, setFilter] = useState<MemoryFilter>('all')
  const [query, setQuery] = useState('')
  const [batchSaving, setBatchSaving] = useState(false)
  const linked = useRef<HTMLLIElement>(null)
  const [previousLink, setPreviousLink] = useState(link)
  // A new receipt can point outside the current search. Later typing must not keep snapping back to this entry.
  if (link !== previousLink) {
    setPreviousLink(link)
    if (link) {
      setFilter('all')
      setQuery('')
    }
  }
  const hasTarget = !!link && memories.some(row => row.id === link.memoryId)
  useEffect(() => {
    if (!link || !hasTarget) return undefined
    const frame = requestAnimationFrame(() => {
      linked.current?.scrollIntoView({ block: 'nearest' })
      linked.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [link, hasTarget])

  const base = `custom-agents/${encodeURIComponent(owner)}/memories`
  const locked = disabled || writes.saving || writes.held || batchSaving
  const added = writeFor(writes.state, 'memory:new')
  // A proposal this device is deciding stays here until the Host answers, so its result is never out of sight.
  const waiting = proposals.filter(
    proposal => proposal.state === 'pending' || writes.state?.write.key.startsWith(`proposal:${proposal.id}:`) === true,
  )
  const decisions = automatic ? waiting.filter(proposal => proposal.kind === 'skill') : waiting
  const trustedPending = decisions.filter(proposal => proposal.state === 'pending' && !proposal.external && proposal.kind === undefined)
  const deleted = changes.filter(change => change.operation === 'delete' && !memories.some(memory => memory.id === change.memoryId))

  const coreCount = useMemo(() => memories.filter(memory => memory.pinned && !outsideMemory(memory)).length, [memories])
  const showToolbar = memories.length >= 4 || filter !== 'all' || query.trim().length > 0

  const indexedMemories = useMemo(
    () =>
      memories.map((memory, index) => ({
        memory,
        index,
        folded: memory.content.normalize('NFKC').toLowerCase(),
      })),
    [memories],
  )

  const filteredMemories = useMemo(() => {
    const rawParts = query
      .normalize('NFKC')
      .toLowerCase()
      .split(/[\s,，、;；]+/u)
      .filter(Boolean)
    const terms = rawParts.flatMap(part => {
      if ([...part].length <= 3 || !/\p{Script=Han}/u.test(part)) return [part]
      const segs = part
        .split(/[的了在是我你他她它们这那有和与或都也就把被吗呢吧啊哈啥怎么什么]+/u)
        .map(s => s.trim())
        .filter(s => [...s].length >= 2)
      return segs.length > 0 ? segs : [part]
    })
    return indexedMemories
      .filter(({ memory, folded }) => {
        if (filter === 'core' && !memory.pinned) return false
        if (filter === 'inferred' && !inferredMemory(memory)) return false
        if (filter !== 'all' && filter !== 'core' && filter !== 'inferred' && memory.category !== filter) return false
        if (terms.length > 0 && !terms.every(term => folded.includes(term))) return false
        return true
      })
      .toSorted((a, b) => {
        if (Boolean(a.memory.pinned) !== Boolean(b.memory.pinned)) return a.memory.pinned ? -1 : 1
        return b.index - a.index
      })
      .map(row => row.memory)
  }, [indexedMemories, filter, query])

  const filterOptions = useMemo<Array<{ value: MemoryFilter; label: string }>>(
    () => [
      { value: 'all', label: COPY.filterAll },
      ...(memories.some(inferredMemory) || filter === 'inferred' ? [{ value: 'inferred' as const, label: COPY.inferred }] : []),
      { value: 'core', label: COPY.coreBadge },
      ...AGENT_MEMORY_CATEGORIES.map(cat => ({ value: cat, label: COPY.categories[cat] })),
    ],
    [memories, filter],
  )

  // 撤销 and 清除 carry the revision shown, so a change made elsewhere since is not undone or cleared unseen.
  const undo = (memoryId: string, baseRevision: number) => {
    void writes.run(`memory:${memoryId}:undo`, `${base}/${memoryId}/undo`, 'POST', { baseRevision })
  }
  const add = async () => {
    if (!text.trim() || locked) return
    const saved = await writes.run<AgentMemory>(`memory:new`, base, 'POST', {
      content: text.trim(),
      ...(newPinned ? { pinned: true } : {}),
      ...(newCategory ? { category: newCategory } : {}),
    })
    if (saved) {
      onAdoptMemory?.(saved)
      setText('')
      setNewPinned(false)
      setNewCategory(undefined)
      setAdding(false)
    }
  }
  const saveAllTrusted = async () => {
    if (locked || trustedPending.length < 2) return
    setBatchSaving(true)
    onBatchSaveStateChange?.(true)
    try {
      for (const proposal of trustedPending) {
        const ok = await writes.run(
          `proposal:${proposal.id}:save`,
          `custom-agents/${encodeURIComponent(owner)}/proposals/${encodeURIComponent(proposal.id)}/save`,
          'POST',
          {},
        )
        if (!ok) break
      }
    } finally {
      setBatchSaving(false)
      onBatchSaveStateChange?.(false)
    }
  }

  const effectiveProfileBinding: SharedProfileBinding | undefined =
    sharedProfile ?? (knowsYou ? { agent: knowsYou.agent, canRun: knowsYou.canRun } : undefined)
  const profileRow = effectiveProfileBinding && <KnowsYou binding={effectiveProfileBinding} disabled={disabled} writes={writes} />

  return (
    <div className="agent-memory">
      {automatic && (
        <AutoMemoryControls
          {...automatic}
          proposals={proposals}
          effect={effect}
          disabled={locked}
          hasMaterial={memories.some(outsideMemory)}
          onReload={onReload}
        />
      )}
      {!automatic && profileRow}
      <div className="agent-memory-bar">
        <Hint label={COPY.thisAgent}>{automatic ? COPY.personalMemoryDetail : COPY.memoryDetail}</Hint>
        {coreCount >= CORE_MEMORY_LIMITS.count - CORE_NEAR_LIMIT && (
          <span className="agent-memory-core-meter">{COPY.coreCount(coreCount, CORE_MEMORY_LIMITS.count)}</span>
        )}
        <TakesEffect />
        <span className="agent-form-spacer" />
        {!adding && (
          <Button
            icon={PlusGlyph}
            disabled={locked}
            onClick={() => {
              setAdding(true)
            }}>
            {COPY.add}
          </Button>
        )}
      </div>
      {decisions.length > 0 && (
        <section className="agent-memory-proposals" aria-label={COPY.proposals}>
          <div className="agent-memory-proposals-head">
            <h4>
              {COPY.proposals} <span className="agent-memory-count">{formatNumber(decisions.length)}</span>
            </h4>
            {trustedPending.length >= 2 && (
              <Button size="xs" variant="outline" disabled={locked} loading={batchSaving} onClick={() => void saveAllTrusted()}>
                {COPY.saveAllTrusted(trustedPending.length)}
              </Button>
            )}
          </div>
          {decisions.map(proposal =>
            proposal.kind === 'skill' ? (
              <SkillProposalRow
                key={proposal.id}
                owner={owner}
                proposal={proposal}
                writes={writes}
                effect={effect}
                disabled={disabled || batchSaving}
                compact
                onSavedAgent={onAdoptAgent}
              />
            ) : (
              <ProposalRow
                key={proposal.id}
                owner={owner}
                proposal={proposal}
                writes={writes}
                effect={effect}
                disabled={disabled || batchSaving}
                compact
              />
            ),
          )}
        </section>
      )}
      {adding && (
        <form
          className="agent-memory-edit"
          onSubmit={event => {
            event.preventDefault()
            void add()
          }}>
          <TextAreaField
            label={COPY.newMemory}
            value={text}
            rows={3}
            maxLength={4000}
            autoFocus
            disabled={locked}
            onChange={event => {
              setText(event.target.value)
            }}
          />
          <CategoryPicker value={newCategory} disabled={locked} onChange={setNewCategory} />
          <Checkbox
            label={COPY.pinCoreCheckbox}
            checked={newPinned}
            disabled={locked}
            onChange={event => setNewPinned(event.target.checked)}
          />
          <WriteNotice
            state={added}
            onRetry={() =>
              void writes.retry().then(done => done && (setText(''), setNewPinned(false), setNewCategory(undefined), setAdding(false)))
            }
          />
          <div className="agent-form-actions">
            <span className="agent-form-spacer" />
            <Button
              disabled={writes.saving}
              onClick={() => {
                setAdding(false)
                setText('')
                setNewPinned(false)
                setNewCategory(undefined)
              }}>
              {COPY.cancel}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={locked || !text.trim()}
              loading={added !== null && 'phase' in added && added.phase === 'saving'}>
              {COPY.save}
            </Button>
          </div>
        </form>
      )}
      {showToolbar && (
        <div className="agent-memory-toolbar">
          <SearchField
            className="agent-memory-search"
            label={COPY.filterLabel}
            value={query}
            placeholder={COPY.filterPlaceholder}
            onValueChange={setQuery}
          />
          <FilterPills<MemoryFilter>
            className="agent-memory-filters"
            label={COPY.filterLabel}
            value={filter}
            options={filterOptions}
            onValueChange={setFilter}
          />
        </div>
      )}
      {memories.length === 0 && !adding ? (
        <EmptyState title={COPY.empty} />
      ) : filteredMemories.length === 0 && !adding ? (
        <div className="agent-memory-filter-empty">
          <span>{COPY.filterNoMatch}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setFilter('all')
              setQuery('')
            }}>
            {COPY.clearFilter}
          </Button>
        </div>
      ) : (
        <ul className="agent-memory-list" aria-label={COPY.memory}>
          {filteredMemories.map(memory => {
            const state =
              writeFor(writes.state, `memory:${memory.id}`)
              ?? writeFor(writes.state, `memory:${memory.id}:pin`)
              ?? writeFor(writes.state, `memory:${memory.id}:undo`)
              ?? writeFor(writes.state, `memory:${memory.id}:own`)
            const material = outsideMemory(memory)
            const saved = state !== null && 'phase' in state && state.phase === 'done' && state.write.method === 'PATCH'
            const undone = state !== null && 'phase' in state && state.phase === 'done' && state.write.key.endsWith(':undo')
            const edited = changes.some(change => change.memoryId === memory.id && change.operation === 'update')
            if (editing?.id === memory.id) {
              const unchanged =
                editing.text.trim() === memory.content && editing.pinned === Boolean(memory.pinned) && editing.category === memory.category
              return (
                <li key={memory.id}>
                  <form
                    className="agent-memory-edit"
                    onSubmit={event => {
                      event.preventDefault()
                      if (locked || !editing.text.trim() || unchanged) return
                      void writes
                        .run<AgentMemory>(`memory:${memory.id}`, `${base}/${memory.id}`, 'PATCH', {
                          content: editing.text.trim(),
                          pinned: editing.pinned,
                          category: editing.category ?? null,
                          baseRevision: memory.revision,
                        })
                        .then(done => {
                          if (done) {
                            onAdoptMemory?.(done)
                            setEditing(null)
                          }
                        })
                    }}>
                    <TextAreaField
                      label={COPY.editMemory}
                      value={editing.text}
                      rows={3}
                      maxLength={4000}
                      autoFocus
                      disabled={locked}
                      onChange={event => {
                        setEditing({ ...editing, text: event.target.value })
                      }}
                    />
                    <CategoryPicker
                      value={editing.category}
                      disabled={locked}
                      onChange={category => setEditing({ ...editing, category })}
                    />
                    {!material && (
                      <Checkbox
                        label={COPY.pinCoreCheckbox}
                        checked={editing.pinned}
                        disabled={locked}
                        onChange={event => setEditing({ ...editing, pinned: event.target.checked })}
                      />
                    )}
                    <WriteNotice
                      state={state}
                      onRetry={() => void writes.retry().then(done => done && setEditing(null))}
                      onReload={() => {
                        setEditing(null)
                        writes.clear()
                        onReload()
                      }}
                    />
                    <div className="agent-form-actions">
                      <span className="agent-form-spacer" />
                      <Button
                        disabled={writes.saving}
                        onClick={() => {
                          setEditing(null)
                        }}>
                        {COPY.cancel}
                      </Button>
                      <Button type="submit" variant="primary" disabled={locked || !editing.text.trim() || unchanged}>
                        {COPY.save}
                      </Button>
                    </div>
                  </form>
                </li>
              )
            }
            return (
              <li
                key={memory.id}
                className="agent-memory-row"
                data-pinned={memory.pinned ? '' : undefined}
                ref={memory.id === link?.memoryId ? linked : undefined}
                tabIndex={memory.id === link?.memoryId ? -1 : undefined}>
                <div className="agent-memory-text">
                  {memory.category && (
                    <span className="agent-memory-badges">
                      <span className="agent-memory-badge">{COPY.categories[memory.category]}</span>
                    </span>
                  )}
                  <p>{memory.content}</p>
                  <span className="agent-memory-meta">
                    {saved ? (
                      <StatusWord tone="done">{COPY.saved}</StatusWord>
                    ) : undone ? (
                      <StatusWord tone="done">{COPY.undone}</StatusWord>
                    ) : memory.source ? (
                      <MemorySource memory={memory} topicTitle={topicTitle} onOpenTopic={onOpenTopic} />
                    ) : memory.imported ? (
                      <span className="agent-memory-source">
                        <span>{COPY.imported}</span>
                        {memory.imported.external && <StatusWord tone="warn">{COPY.external}</StatusWord>}
                        <time dateTime={memory.createdAt}>{relativeTime(memory.createdAt)}</time>
                      </span>
                    ) : (
                      <time dateTime={memory.updatedAt}>{relativeTime(memory.updatedAt)}</time>
                    )}
                    {memory.owned && <span>{COPY.markedMine}</span>}
                    {material && <span>{COPY.asReference}</span>}
                  </span>
                  {material && (
                    <div>
                      <Button
                        variant="ghost"
                        disabled={locked}
                        onClick={() => {
                          void writes.run(`memory:${memory.id}:own`, `${base}/${memory.id}/own`, 'POST', { baseRevision: memory.revision })
                        }}>
                        {COPY.markMine}
                      </Button>
                    </div>
                  )}
                  {state && 'kind' in state && <WriteNotice state={state} onRetry={() => void writes.retry()} onReload={onReload} />}
                </div>
                <div className="agent-memory-row-actions">
                  {!material && (
                    <IconButton
                      size="sm"
                      className={memory.pinned ? 'agent-memory-pin is-pinned' : 'agent-memory-pin'}
                      label={memory.pinned ? COPY.unpinCore : COPY.pinCore}
                      pressed={Boolean(memory.pinned)}
                      icon={PinGlyph}
                      disabled={locked}
                      onClick={() => {
                        void writes
                          .run<AgentMemory>(`memory:${memory.id}:pin`, `${base}/${memory.id}`, 'PATCH', {
                            pinned: !memory.pinned,
                            baseRevision: memory.revision,
                          })
                          .then(done => {
                            if (done) onAdoptMemory?.(done)
                          })
                      }}
                    />
                  )}
                  {edited && (
                    <IconButton
                      size="sm"
                      label={COPY.undoEdit}
                      icon={UndoGlyph}
                      disabled={locked}
                      onClick={() => {
                        undo(memory.id, memory.revision)
                      }}
                    />
                  )}
                  <IconButton
                    size="sm"
                    label={COPY.edit}
                    icon={EditGlyph}
                    disabled={locked}
                    onClick={() => {
                      writes.clear()
                      setEditing({
                        id: memory.id,
                        text: memory.content,
                        pinned: Boolean(memory.pinned),
                        category: memory.category,
                      })
                    }}
                  />
                  <IconButton
                    size="sm"
                    label={COPY.delete}
                    icon={TrashGlyph}
                    disabled={locked}
                    onClick={() => {
                      setDeleting(memory)
                    }}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {automatic && profileRow}
      {deleted.length > 0 && (
        <ul className="agent-memory-list agent-memory-deleted" aria-label={COPY.deleted}>
          {deleted.map(change => {
            const state = writeFor(writes.state, `memory:${change.memoryId}:undo`)
            return (
              <li key={change.memoryId} className="agent-memory-row">
                <div className="agent-memory-text">
                  <p>
                    <VisibleText text={change.previous.content} />
                  </p>
                  <span className="agent-memory-meta">
                    {COPY.deletedAt} <time dateTime={change.at}>{relativeTime(change.at)}</time>
                    <Hint label={COPY.sevenDays}>{COPY.undoWindow}</Hint>
                  </span>
                  <WriteNotice state={state} onRetry={() => void writes.retry()} onReload={onReload} />
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={UndoGlyph}
                  disabled={locked}
                  loading={state !== null && 'phase' in state && state.phase === 'saving' && state.write.method === 'POST'}
                  onClick={() => {
                    undo(change.memoryId, change.previous.revision)
                  }}>
                  {COPY.undo}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={locked}
                  loading={state !== null && 'phase' in state && state.phase === 'saving' && state.write.method === 'DELETE'}
                  onClick={() => {
                    setClearing({ memoryId: change.memoryId, baseRevision: change.previous.revision })
                  }}>
                  {COPY.clear}
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {clearing && (
        <ConfirmDialog
          title={COPY.confirmClear}
          danger
          confirmLabel={COPY.clear}
          message={COPY.permanent}
          onClose={() => {
            setClearing(null)
          }}
          onConfirm={async () => {
            const { memoryId, baseRevision } = clearing
            const done = await writes.run(`memory:${memoryId}:undo`, `${base}/${memoryId}/undo`, 'DELETE', { baseRevision })
            if (done === undefined) throw new MessageError(COPY.clearFailed)
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={COPY.confirmDelete}
          danger
          confirmLabel={COPY.delete}
          message={COPY.deleteDetail}
          onClose={() => {
            setDeleting(null)
          }}
          onConfirm={async () => {
            const done = await writes.run(`memory:${deleting.id}`, `${base}/${deleting.id}`, 'DELETE', {})
            if (done === undefined) throw new MessageError(COPY.deleteFailed)
          }}
        />
      )}
    </div>
  )
}
