import { useState } from 'react'
import type { AppSnapshot, WorkspaceInfo } from '@latch-code/protocol'
import { Button, ChevronDownGlyph, Icon } from '@latch-code/ui'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { basename } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { topicOwner } from './chat.ts'
import '../styles/lazy/agent-project-skills.css'

const COPY = defineCopy(
  {
    title: '项目技能',
    detail: '选择这位同事参与过的项目。回放和采用规则只影响该项目之后派出的任务。',
    choose: '选择项目',
    open: '查看与试用规则',
  },
  {
    title: 'Project skills',
    detail: 'Choose a project this Agent has worked on. Rules only affect future assignments there.',
    choose: 'Choose a project',
    open: 'Review and try rules',
  },
)

/** Match visible, Host-issued project references only. A preferred folder or a matching path is not proof of participation. */
export function skillProjects(
  snapshot: Pick<AppSnapshot, 'tasks' | 'agentRooms' | 'automations' | 'projectCoordinators'>,
  projects: readonly WorkspaceInfo[],
  owner: string,
) {
  const ids = new Set<string>()
  for (const project of snapshot.projectCoordinators ?? []) if (project.coordinator?.agentId === owner) ids.add(project.projectId)
  for (const task of snapshot.tasks) {
    if (task.projectCoordinatorOf?.agentId === owner) ids.add(task.projectCoordinatorOf.projectId)
    if (task.workspaceId && topicOwner(task) === owner) ids.add(task.workspaceId)
  }
  for (const room of snapshot.agentRooms ?? []) if (room.workspaceId && room.memberIds.includes(owner)) ids.add(room.workspaceId)
  for (const schedule of snapshot.automations ?? []) if (schedule.projectId && schedule.customAgentId === owner) ids.add(schedule.projectId)
  return projects.filter(project => project.id !== 'default' && !project.unavailable && ids.has(project.id))
}

export function AgentProjectSkills({ shell, owner, disabled }: { shell: ShellState; owner: string; disabled: boolean }) {
  const [selected, select] = useState<string>()
  const { catalog, snapshot } = shell
  if (
    !catalog?.features?.projectGovernance
    || !catalog.features.projectCoordinators
    || snapshot.device.dataScope !== 'all'
    || !shell.access.scopes.has('view')
  )
    return null
  const projects = skillProjects(snapshot, catalog.workspaces, owner)
  const target = projects.find(project => project.id === selected) ?? projects[0]
  if (!target) return null
  return (
    <section className="agent-profile-section">
      <h3>{COPY.title}</h3>
      <p className="agent-profile-quiet">{COPY.detail}</p>
      <div className="agent-project-skills">
        <span className="agent-select-wrap">
          <select
            className="ui-input"
            aria-label={COPY.choose}
            value={target.id}
            disabled={disabled}
            onChange={event => select(event.currentTarget.value)}>
            {projects.map(project => (
              <option key={project.id} value={project.id}>
                {escapeHiddenCharacters(project.name || basename(project.path))}
              </option>
            ))}
          </select>
          <Icon icon={ChevronDownGlyph} size={12} className="agent-select-chevron" />
        </span>
        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={disabled}
          onClick={() => shell.showProject(target.id, undefined, 'governance', owner)}>
          {COPY.open}
        </Button>
      </div>
    </section>
  )
}
