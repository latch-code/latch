import { createContext, type ReactNode } from 'react'
import type { Approval, HarnessInfo, HostCatalog, TaskSummary, TeamMember, TeamMemberDiff, TeamSummary } from '@latch-code/protocol'
import { StatusWord } from '@latch-code/ui'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import type { ApprovalDrawerProps, ApprovalStatus } from '../composer/ApprovalDrawer.tsx'
import { runClock } from '../conversation.ts'
import type { UncertainChoice } from '../core/approvalDecision.ts'
import { parseTime, useHostNow, useTicker } from '../core/hostClock.ts'
import { formatNumber } from '../core/i18n.ts'
import type { ApprovalGate, DeviceAccess } from '../core/permissions.ts'
import { TEAM_COPY, memberWords } from './copy.ts'
import { MEMBER_TONE } from './model.ts'

/** What the team's parts in a conversation need from the page around them. */
export interface TeamPage {
  harnesses: readonly HarnessInfo[]
  openSession: (sessionId: string) => void
  reveal: (messageId: string) => void
  refresh: () => Promise<void>
  canStop: boolean
  onError: (error: string) => void
  catalog?: HostCatalog | undefined
  deviceId?: string | undefined
  access?: Pick<DeviceAccess, 'legacy' | 'local' | 'admin' | 'scopes'> | undefined
  dataScope?: 'work' | 'files' | 'all' | undefined
  manageProviders?: ((providerId?: string) => void) | undefined
  computer?: string | undefined
  leadWorkspaceId?: string | undefined
  leadHarnessId?: string | undefined
  approvals?: readonly Approval[] | undefined
  gateFor?: ((approval: Approval) => ApprovalGate) | undefined
  approvalBusy?: ReadonlyMap<string, string> | undefined
  statuses?: ReadonlyMap<string, ApprovalStatus> | undefined
  onDecide?: ApprovalDrawerProps['onDecide'] | undefined
  canRetryApproval?: ((choice: UncertainChoice) => boolean) | undefined
  checkApproval?: (() => Promise<unknown>) | undefined
}

export const TeamPageContext = createContext<TeamPage | undefined>(undefined)

/** What the round and mid-flight parts read of the page beyond `TeamPage`: the sessions and the teams. */
export interface RoundPage {
  tasks: readonly Pick<TaskSummary, 'id' | 'status' | 'archived'>[]
  teams: readonly TeamSummary[] | undefined
}

export const RoundPageContext = createContext<RoundPage | undefined>(undefined)

export function MemberTile({
  harnessId,
  harnesses,
  size = 16,
}: {
  harnessId: string
  harnesses: readonly HarnessInfo[]
  size?: 14 | 16 | 20
}) {
  const harness = harnesses.find(item => item.id === harnessId)
  return harness ? <HarnessTile harness={harness} size={size} /> : <MarkTile mark={undefined} size={size} />
}

/** Host-verified Git diff summary badge (`+added −removed`). */
export function MemberDiffBadge({ diff }: { diff: TeamMemberDiff | undefined }): ReactNode {
  if (!diff || diff.files === 0) return null
  return (
    <span className="team-diff-stat" title={TEAM_COPY.diffFiles(diff.files)}>
      <span className="stat-add">+{formatNumber(diff.added)}</span>
      {diff.removed > 0 && <span className="stat-del"> −{formatNumber(diff.removed)}</span>}
    </span>
  )
}

function Elapsed({ since }: { since: string }) {
  useTicker('second')
  const now = useHostNow()
  const started = parseTime(since)
  return started === undefined ? null : <span className="team-clock">{runClock(now - started)}</span>
}

export function MemberState({ member }: { member: TeamMember }) {
  return (
    <StatusWord tone={member.held ? 'waiting' : MEMBER_TONE[member.state]} className="team-member-state">
      {memberWords(member.state, member.held, member.stopAfterTurn)}
      {member.state === 'running' && !member.held && member.startedAt && <Elapsed since={member.startedAt} />}
    </StatusWord>
  )
}
