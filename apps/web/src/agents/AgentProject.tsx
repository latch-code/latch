import type { WorkspaceInfo } from '@latch-code/protocol'
import { ChevronRightGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { ProjectIcon, projectName } from '../projects.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'

/** The projects this device can open. The `default` folder is where sessions outside a project run. */
export const openableProjects = (workspaces: readonly WorkspaceInfo[] | undefined): Map<string, WorkspaceInfo> =>
  new Map(workspaces?.flatMap(project => (project.id === 'default' ? [] : [[project.id, project] as const])))

/** The heading of one project's rows: the sidebar's project heading, without its folding and actions. */
export function AgentProjectHeading({
  shell,
  project,
  name,
  id,
}: {
  shell: ShellState
  project: WorkspaceInfo | undefined
  name: string
  id: string
}) {
  const label = (
    <span className="project-group-name">
      <VisibleText text={name} />
    </span>
  )
  return (
    <h4 id={id} className="project-group-heading phone-shelf-heading agent-project-heading">
      {project ? (
        <button type="button" className="phone-project-open" onClick={() => shell.showProject(project.id)}>
          <ProjectIcon project={project} size={14} />
          {label}
          <ChevronRightGlyph size={14} aria-hidden="true" />
        </button>
      ) : (
        label
      )}
      <span className="phone-group-rule" />
    </h4>
  )
}

/** The project one code session runs in, in a row's secondary line; nothing for a session outside any project. */
export function AgentProjectName({ workspaces, id }: { workspaces: readonly WorkspaceInfo[] | undefined; id: string | undefined }) {
  const project = openableProjects(workspaces).get(id ?? '')
  return project ? (
    <span>
      <VisibleText text={projectName(project)} />
    </span>
  ) : null
}
