import { escapeSecurityText, projectSessionEligible, type WorkspaceInfo, type AppSnapshot } from '@latch-code/protocol'
import { sharedLabel } from '../agents/collaboration/shareText.ts'
import { GROUP_LABELS } from '../board/model.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { PROJECT_GROUPS, cardMembers, cardName, type ProjectCards } from './projectCards.ts'
import { projectActors } from './projectTaskFilter.ts'

const COPY = defineCopy(
  {
    heading: '项目交接',
    ended: '近 7 天结束',
    own: '执行',
    by: '派活',
    action: '下一步',
    sessions: (n: number) => formatNumber(n) + ' 个会话',
  },
  {
    heading: 'Project handoff',
    ended: 'Ended in the past 7 days',
    own: 'Execution',
    by: 'Dispatched by',
    action: 'Next steps',
    sessions: (n: number) => formatNumber(n) + ' sessions',
  },
)

/** Use only visible, single-project work. Suggested locations and being able to see
 * one member of a mixed task are insufficient. No source text or identity link travels with it. */
export function projectHandoffRows(snapshot: AppSnapshot, projectId: string, cards: ProjectCards) {
  if (snapshot.device.dataScope !== 'all' || !snapshot.device.scopes.includes('view') || snapshot.device.status !== 'active') return []
  const actors = projectActors(snapshot, projectId, cards)
  return PROJECT_GROUPS.flatMap(group =>
    cards.groups[group].flatMap(card => {
      if (
        card.kind === 'proposal'
        || (card.kind === 'item' && (card.item.private || card.item.roomSource || card.item.sessionIds.length !== card.sessions.length))
      )
        return []
      const members = cardMembers(card)
      if (members.some(task => !projectSessionEligible(task, projectId) || task.archived)) return []
      const label = escapeSecurityText(cardName(card)).trim()
      if (!label) return []
      const details = [group === 'done' ? COPY.ended : GROUP_LABELS[group]]
      if (members.length > 1) details.push(COPY.sessions(members.length))
      // A multi-session task can have different executors. Keep their names grouped by role.
      const names = (role: 'executor' | 'dispatcher') =>
        [...new Set(members.flatMap(task => actors.get(task.id)?.[role] ?? []))].map(escapeSecurityText)
      const executors = names('executor')
      const dispatchers = names('dispatcher')
      if (executors.length) details.push(COPY.own + ' · ' + executors.join(' / '))
      if (dispatchers.length) details.push(COPY.by + ' · ' + dispatchers.join(' / '))
      const summary = details.join(' · ')
      const version = JSON.stringify([
        card.kind,
        card.kind === 'item' ? card.item.revision : null,
        members.map(task => [task.id, task.runId, task.status]),
        label,
        summary,
      ])
      return [{ id: card.id, label, summary, version }]
    }),
  )
}

export function projectHandoffText(project: string, rows: ReturnType<typeof projectHandoffRows>, note: string, workspace?: WorkspaceInfo) {
  return [
    COPY.heading + ' · ' + sharedLabel(project, workspace),
    ...rows.map((row, i) => formatNumber(i + 1) + '. ' + sharedLabel(row.label, workspace) + '\n   ' + sharedLabel(row.summary, workspace)),
    ...(note.trim() ? ['\n' + COPY.action + '\n' + escapeSecurityText(note.trim())] : []),
  ].join('\n')
}
