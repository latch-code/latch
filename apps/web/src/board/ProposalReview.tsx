import { useEffect, useMemo, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import {
  escapeSecurityText,
  TEAM_LIMITS,
  WORK_ITEM_LIMITS,
  type HostCatalog,
  type TaskSummary,
  type WorkProposal,
  type WorkProposalAnswer,
  type WorkProposalEntryEdit,
} from '@latch-code/protocol'
import { Button, Checkbox, ConfirmDialog, InlineNotice, Loading, Modal, ModalHeader, TextAreaField, TextField } from '@latch-code/ui'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { harnessName } from '../core/harnessName.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import type { TodoProposal, ProposalWrites, ProposalWriteState } from './proposals.ts'
import { ExternalMark, ProposedBy } from './WorkBoardProposalCard.tsx'
import { BOARD_CARD_COPY, TagChips } from './WorkBoardCard.tsx'
import { ItemWriteLine } from './WriteLine.tsx'
import { readChoice } from '../composerChoice.ts'
import { TEAM_COPY } from '../teams/copy.ts'
import { HarnessPick } from '../teams/HarnessPick.tsx'
import { memberChoice, memberModel, memberStart } from '../teams/memberModel.ts'
import { proposalStart } from '../teams/model.ts'
import { draftKey, useTeamStart } from '../teams/start.ts'

const chars = (text: string) => Array.from(text).length
const noRefresh = () => Promise.resolve()
const COPY = defineCopy(
  {
    saveFailed: '没有保存',
    heading: '提议的待办',
    review: '审阅提议',
    from: '提议自',
    destination: '保存至',
    result: '接受后加入待办，暂不执行。',
    forget: '停止核对这次提议？',
    consequence: '这只会移除重试入口，电脑已接受的操作仍然有效。请先核对项目里的待办。',
    stopChecking: '停止核对',
    loading: '读取中',
    choose: (position: number) => `收下第 ${formatNumber(position)} 条`,
    title: '标题',
    instructions: '要求',
    dismissAll: '全部不要',
    select: (position: number) => `选择第 ${formatNumber(position)} 条`,
    dismissCount: (count: number) => `拒绝 ${formatNumber(count)} 条`,
    elsewhere: '这份提议的上一次操作结果未知。请在发起操作的项目或全局看板中核对。',
    dismiss: '不要',
    acceptCount: (count: number) => `接受 ${formatNumber(count)} 条`,
    accept: '接受',
    accepted: '已收下的待办',
  },
  {
    saveFailed: 'Changes weren’t saved',
    heading: 'Proposed task',
    review: 'Review proposal',
    from: 'Proposed by',
    destination: 'Save to',
    result: 'Accepted tasks stay unstarted.',
    forget: 'Stop checking this decision?',
    consequence: 'This removes the retry option. Decisions already accepted on the computer still apply. Check the project tasks first.',
    stopChecking: 'Stop checking',
    loading: 'Loading',
    choose: (position: number) => `Accept task ${formatNumber(position)}`,
    title: 'Title',
    instructions: 'Instructions',
    dismissAll: 'Dismiss all',
    select: (position: number) => `Select task ${formatNumber(position)}`,
    dismissCount: (count: number) => `Dismiss ${formatNumber(count)}`,
    elsewhere: 'A previous decision on this proposal is unconfirmed. Check the originating project or the global board.',
    dismiss: 'Dismiss',
    acceptCount: (count: number) => `Accept ${formatNumber(count)}`,
    accept: 'Accept',
    accepted: 'Accepted tasks',
  },
)

export function AcceptedItems({ ids, shell, onClose }: { ids: readonly string[]; shell: ShellState; onClose: () => void }) {
  const visible = ids.flatMap(id => {
    const item = shell.snapshot.items?.find(row => row.id === id)
    return item ? [item] : []
  })
  return (
    <Modal label={COPY.accepted} variant={shell.phone ? 'sheet' : 'dialog'} onClose={onClose} className="work-board-proposal-review">
      <ModalHeader title={COPY.accepted} onClose={onClose} />
      <div className="ui-modal-body item-accepted-links">
        {visible.map(item => (
          <Button
            key={item.id}
            variant="outline"
            onClick={() => {
              shell.openWorkItem(item.id)
              onClose()
            }}>
            {escapeSecurityText(item.title)}
          </Button>
        ))}
      </div>
    </Modal>
  )
}

interface Draft {
  index: number
  chosen: boolean
  title: string
  prompt: string
  /** The Harness this entry runs on when the entries are started together. */
  harnessId: string
  read: { title: string; prompt: string }
}

/** The session that proposed, where it can start what it proposed as a team. */
export interface ProposalTeam {
  lead: TaskSummary
  catalog: HostCatalog
  deviceId: string
  access: { legacy: boolean; local: boolean }
  refresh: () => Promise<void>
}

export function ProjectProposalRecovery({
  state,
  retry,
  forget,
}: {
  state: Extract<ProposalWriteState, { state: 'unknown' }>
  retry: () => void
  forget: () => void
}) {
  const [asking, setAsking] = useState(false)
  return (
    <>
      <ItemWriteLine state={state} onRetry={retry} onDismiss={() => setAsking(true)} />
      {asking && (
        <ConfirmDialog
          title={COPY.forget}
          message={COPY.consequence}
          confirmLabel={COPY.stopChecking}
          danger
          onClose={() => setAsking(false)}
          onConfirm={() => {
            forget()
            return Promise.resolve()
          }}
        />
      )}
    </>
  )
}

/**
 * 审阅 an agent's proposal of 待办: each pending one with its full 要求, read from the Host at the revision the card
 * showed, to edit, pick and accept (they become unstarted 待办; nothing starts), or to dismiss. Accepting names that
 * revision, so what the person read is what is kept.
 */
export function ProposalReview({
  proposal,
  writes,
  shell,
  onClose,
  team,
  projectId,
}: {
  projectId?: string | undefined
  proposal: TodoProposal
  writes: ProposalWrites
  shell: ShellState
  onClose: () => void
  /** 一起开始: the entries chosen start at once as this session's team, each on the Harness chosen in its row. */
  team?: ProposalTeam | undefined
}) {
  const api = useApi()
  const [read, setRead] = useState<WorkProposal | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [accepted, setAccepted] = useState<string[]>([])
  const mounted = useMounted()
  const write = writes.states.get(proposal.id)
  const unknown = write?.state === 'unknown'
  const leadHarness = team?.lead.harnessId
  const teamStart = useTeamStart(draftKey(team?.deviceId ?? '', `proposal:${proposal.id}`), team?.lead.id ?? '', team?.refresh ?? noRefresh)
  const starting = teamStart.status.state === 'sending'
  const startUnknown = teamStart.status.state === 'unknown'
  const remembered = useMemo(() => (team ? readChoice(api, team.deviceId) : null), [api, team?.deviceId])
  const ready = useMemo(() => team?.catalog.harnesses.filter(harness => harness.status === 'ready') ?? [], [team?.catalog.harnesses])
  const modelOf = (harnessId: string) =>
    team ? memberModel(team.catalog, remembered, harnessId, { projectId: team.lead.workspaceId, access: team.access }) : undefined
  // The proposal changed under 一起开始: what the card holds is the revision it was opened at, so read it again here.
  const [reread, setReread] = useState(0)
  const startRefusal = teamStart.status.state === 'refused' ? teamStart.status.code : undefined
  useEffect(() => {
    if (startRefusal === 'proposal-changed') setReread(count => count + 1)
  }, [startRefusal])
  useEffect(() => {
    let live = true
    api<WorkProposalAnswer>(`work/proposals/${encodeURIComponent(proposal.id)}`)
      .then(({ proposal: full }) => {
        if (!live) return
        setRead(full)
        setDrafts(
          (full.entries ?? [])
            .filter(entry => entry.state === 'pending' && (!projectId || entry.projectId === projectId))
            .map(entry => ({
              index: entry.index,
              chosen: true,
              title: entry.title,
              prompt: entry.prompt,
              harnessId: entry.harnessId ?? leadHarness ?? '',
              read: { title: entry.title, prompt: entry.prompt },
            })),
        )
      })
      .catch((cause: unknown) => {
        if (live) setError(errorMessage(cause))
      })
    return () => {
      live = false
    }
  }, [proposal.id, proposal.revision, projectId, leadHarness, reread, api])
  const chosen = drafts.filter(draft => draft.chosen)
  const invalid = chosen.some(
    draft =>
      !draft.title.trim() || chars(draft.title.trim()) > WORK_ITEM_LIMITS.titleChars || draft.prompt.length > WORK_ITEM_LIMITS.promptChars,
  )
  const edit = (index: number, change: Partial<Draft>) => {
    setDrafts(previous => previous.map(draft => (draft.index === index ? { ...draft, ...change } : draft)))
  }
  const finish = async (action: 'accept' | 'dismiss') => {
    if (!read || busy || unknown || !drafts.length || (projectId && !chosen.length) || (action === 'accept' && (!chosen.length || invalid)))
      return
    setBusy(true)
    setError('')
    const result =
      action === 'accept'
        ? await writes.accept(
            read,
            chosen.map(draft => {
              const entry: WorkProposalEntryEdit = { index: draft.index }
              if (draft.title.trim() !== draft.read.title) entry.title = draft.title.trim()
              if (draft.prompt.trim() !== draft.read.prompt) entry.prompt = draft.prompt.trim()
              return entry
            }),
            projectId,
          )
        : await writes.dismiss(read, projectId ? chosen.map(draft => draft.index) : undefined, projectId)
    if (!mounted.current) return
    if (result.ok) {
      showAccepted(result.itemIds)
    } else if (!result.unknown) {
      writes.forget(read.id)
      setError(result.reason ?? COPY.saveFailed)
    }
    setBusy(false)
  }
  // Offered for a split, two or more waiting entries; what is chosen of them starts.
  const teamOffered = team !== undefined && drafts.length >= 2
  const teamReady =
    chosen.length > 0 && chosen.length <= TEAM_LIMITS.members && !invalid && chosen.every(draft => draft.prompt.trim() && draft.harnessId)
  const startTogether = async () => {
    if (!read || busy || unknown || starting) return
    setError('')
    const started = await teamStart.start({
      proposal: proposalStart(
        read,
        // Each starts on what a new session of its Harness would, as an untouched row of the panel does.
        chosen.map(draft => ({
          ...draft,
          ...(team
            ? memberStart(
                team.catalog,
                memberChoice(team.catalog, remembered, draft.harnessId, { projectId: team.lead.workspaceId, access: team.access }),
              )
            : {}),
        })),
      ),
    })
    // The team's card takes the proposal's place in the conversation, which can mount this review anew: close it either way.
    if (started) onClose()
  }
  const locked = busy || unknown || starting || startUnknown
  const showAccepted = (ids: string[] | undefined) => {
    if (projectId) {
      onClose()
      return
    }
    if (ids && ids.length > 1) {
      setAccepted(ids)
      return
    }
    if (ids?.[0]) shell.openWorkItem(ids[0])
    onClose()
  }
  const retry = async () => {
    setBusy(true)
    const result = await writes.retry(proposal.id)
    if (!mounted.current) return
    setBusy(false)
    if (result.ok) showAccepted(result.itemIds)
  }
  const close = () => {
    if (!busy && !starting) onClose()
  }
  const destination = projectId && shell.catalog?.workspaces.find(project => project.id === projectId)
  const group = read?.goal !== undefined
  const heading = group ? escapeSecurityText(read.goal!) : COPY.heading
  if (accepted.length) return <AcceptedItems ids={accepted} shell={shell} onClose={close} />
  return (
    <Modal
      label={COPY.review}
      variant={shell.phone ? 'sheet' : 'dialog'}
      dismissible={!busy && !starting}
      onClose={close}
      className="work-board-proposal-review">
      <form
        onSubmit={event => {
          event.preventDefault()
          void finish('accept')
        }}>
        <ModalHeader title={heading} onClose={close} />
        <div className="ui-modal-body">
          <div className="work-board-proposal-line">
            <span className="work-board-proposal-word">{COPY.from}</span>
            <ProposedBy
              proposal={proposal}
              shell={shell}
              details
              onOpenSession={
                busy
                  ? undefined
                  : id => {
                      close()
                      shell.choose(id, () => shell.setRoute({ entry: 'sessions' }))
                      shell.showView('chat')
                    }
              }
            />
            {proposal.external && <ExternalMark />}
          </div>
          {projectId && (
            <div className="work-board-proposal-line work-board-proposal-target">
              <span className="work-board-proposal-word">{COPY.destination}</span>
              <strong dir="auto">
                {escapeSecurityText([shell.computer, destination ? destination.name || projectId : projectId].filter(Boolean).join(' · '))}
              </strong>
              <span>{COPY.result}</span>
            </div>
          )}
          {read === null && !error ? (
            <Loading label={COPY.loading} />
          ) : (
            drafts.map((draft, index) => {
              const entry = read?.entries?.find(item => item.index === draft.index)
              const titleLong = chars(draft.title.trim()) > WORK_ITEM_LIMITS.titleChars
              const promptLong = draft.prompt.length > WORK_ITEM_LIMITS.promptChars
              const project = entry?.projectId
                ? (shell.catalog?.workspaces.find(item => item.id === entry.projectId)?.name
                  ?? (entry.projectId === 'default' ? BOARD_CARD_COPY.noProject : entry.projectId))
                : undefined
              const listed = shell.catalog?.harnesses.find(item => item.id === entry?.harnessId)
              const harness = listed ? harnessName(listed) : entry?.harnessId
              return (
                <section key={draft.index} className="work-board-proposal-entry" data-off={draft.chosen ? undefined : ''}>
                  {drafts.length > 1 && (
                    <Checkbox
                      label={projectId ? COPY.select(index + 1) : COPY.choose(draft.index + 1)}
                      checked={draft.chosen}
                      disabled={locked}
                      onChange={() => {
                        edit(draft.index, { chosen: !draft.chosen })
                      }}
                    />
                  )}
                  <TextField
                    label={COPY.title}
                    value={draft.title}
                    disabled={locked || !draft.chosen}
                    autoComplete="off"
                    error={
                      titleLong ? `${formatNumber(chars(draft.title.trim()))} / ${formatNumber(WORK_ITEM_LIMITS.titleChars)}` : undefined
                    }
                    onChange={event => {
                      edit(draft.index, { title: event.target.value.replace(/\n/gu, ' ') })
                    }}
                  />
                  <TextAreaField
                    label={COPY.instructions}
                    value={draft.prompt}
                    rows={drafts.length > 1 ? 5 : 8}
                    disabled={locked || !draft.chosen}
                    error={promptLong ? `${formatNumber(draft.prompt.length)} / ${formatNumber(WORK_ITEM_LIMITS.promptChars)}` : undefined}
                    onChange={event => {
                      edit(draft.index, { prompt: event.target.value })
                    }}
                  />
                  {(project || harness || entry?.tags?.length || teamOffered) && (
                    <span className="work-board-proposal-facts">
                      {teamOffered && (
                        <HarnessPick
                          value={draft.harnessId}
                          ready={ready}
                          listed={team.catalog.harnesses}
                          model={draft.harnessId ? modelOf(draft.harnessId) : undefined}
                          disabled={locked || !draft.chosen}
                          onChange={harnessId => edit(draft.index, { harnessId })}
                        />
                      )}
                      {project && !teamOffered && <span>{escapeSecurityText(project)}</span>}
                      {harness && !teamOffered && <span>{escapeSecurityText(harness)}</span>}
                      <TagChips tags={entry?.tags} />
                    </span>
                  )}
                </section>
              )
            })
          )}
          {error && <InlineNotice tone="error">{error}</InlineNotice>}
          {teamStart.status.state === 'refused' && <InlineNotice tone="error">{teamStart.status.reason}</InlineNotice>}
          {teamStart.status.state === 'unknown' && (
            <InlineNotice
              tone="warn"
              action={
                <>
                  <Button size="xs" variant="ghost" onClick={teamStart.forget}>
                    {TEAM_COPY.giveUp}
                  </Button>
                  <Button size="xs" variant="outline" onClick={() => void startTogether()}>
                    {TEAM_COPY.retry}
                  </Button>
                </>
              }>
              {teamStart.status.reason || TEAM_COPY.unanswered}
            </InlineNotice>
          )}
          {unknown
            && (projectId && write.project?.id !== projectId ? (
              <p role="alert">{COPY.elsewhere}</p>
            ) : projectId ? (
              <ProjectProposalRecovery state={write} retry={() => void retry()} forget={() => writes.forget(proposal.id)} />
            ) : (
              <ItemWriteLine state={write} onRetry={() => void retry()} onDismiss={() => writes.forget(proposal.id)} />
            ))}
        </div>
        <footer className="ui-modal-footer">
          <Button
            size="md"
            variant="ghost"
            disabled={locked || read === null || !(projectId ? chosen : drafts).length}
            onClick={() => {
              void finish('dismiss')
            }}>
            {drafts.length > 1 ? (projectId ? COPY.dismissCount(chosen.length) : COPY.dismissAll) : COPY.dismiss}
          </Button>
          <Button
            size="md"
            variant={teamOffered ? 'outline' : 'primary'}
            type="submit"
            disabled={locked || read === null || !chosen.length || invalid}
            loading={busy}>
            {drafts.length > 1 ? COPY.acceptCount(chosen.length) : COPY.accept}
          </Button>
          {teamOffered && (
            <Button
              size="md"
              variant="primary"
              disabled={busy || unknown || startUnknown || read === null || !teamReady}
              loading={starting}
              onClick={() => void startTogether()}>
              {TEAM_COPY.startTogether}
            </Button>
          )}
        </footer>
      </form>
    </Modal>
  )
}
