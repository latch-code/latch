import { useSidebarReorder, type ProjectReorder } from './useProjectReorder.ts'
import { useListedWork, useStageItem } from './dispatched.ts'
import { useProjectBranch } from './projectTree.ts'
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { FolderGlyph, Icon, IconButton, Tooltip, PinGlyph } from '@latch-code/ui'
import { MessageSquare, PinOff } from 'lucide-react'
import type { WorkspaceInfo } from '@latch-code/protocol'
import { projectPinKey, setProjectPin, type ProjectPin } from '../preferences.ts'
import { defineCopy } from '../core/i18n.ts'
import type { OtherComputerList } from '../core/computers.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { projectName } from '../projects.tsx'
import { useCutText } from './MiddleEllipsis.tsx'
import { escapeHiddenCharacters, VisibleText } from './VisibleText.tsx'

export const PIN_COPY = defineCopy(
  {
    workers: '后台会话',
    coordinated: '已指定统筹',
    room: '聊天室',
    pin: '置顶项目',
    drag: '拖动调整置顶顺序，也可按 Alt + ↑ 或 ↓',
    unpin: '取消置顶',
    session: '置顶会话',
    shelf: '置顶',
    offline: '离线',
    untitled: '未命名会话',
    open: (name: string) => '打开项目 ' + name,
    fold: (name: string) => '折叠或展开 ' + name,
    remove: (name: string) => '取消置顶 ' + name,
  },
  {
    workers: 'Background sessions',
    coordinated: 'Has coordinator',
    room: 'Room',
    pin: 'Pin project',
    drag: 'Drag or use Alt + ↑ or ↓ to reorder pins',
    unpin: 'Unpin',
    session: 'Pin session',
    shelf: 'Pinned',
    offline: 'Offline',
    untitled: 'Untitled session',
    open: (name: string) => 'Open project ' + name,
    fold: (name: string) => 'Toggle ' + name,
    remove: (name: string) => 'Unpin ' + name,
  },
)

export function useProjectShortcuts(shell: ShellState) {
  const {
    codePins,
    ownHostId: home,
    computerFocus: focus,
    activeHostId,
    remoteStageActive,
    position,
    navigateComputer,
    showProject,
    openRemoteSession,
  } = shell
  const device = shell.snapshot.device.id
  const stored = shell.preferences.projectPinsByComputer
  const active = remoteStageActive ? position?.workspaceId : undefined
  const room = remoteStageActive ? position?.roomId : undefined
  const task = remoteStageActive && !position?.workspaceId && !position?.inbox ? position?.taskId : undefined
  return useMemo(() => {
    const pins = stored.filter(pin => pin.home === home && pin.device === device)
    const selected = new Set(pins.map(projectPinKey))
    return {
      pins,
      codePins,
      home,
      focus,
      active,
      activeHostId,
      task,
      room,
      openRoom: (hostId: string, roomId: string) => navigateComputer(hostId, { kind: 'room', roomId }),
      toggle: (hostId: string | undefined, kind: ProjectPin['kind'], id: string) => {
        if (!hostId || !home) return undefined
        const pin = { home, device, hostId, kind, id }
        const pinned = selected.has(projectPinKey(pin))
        return {
          id: 'toggle-pin',
          label: pinned ? PIN_COPY.unpin : kind === 'session' ? PIN_COPY.session : PIN_COPY.pin,
          icon: pinned ? PinOff : PinGlyph,
          onSelect: () => setProjectPin(pin, !pinned),
        }
      },
      open: (hostId: string, kind: ProjectPin['kind'], id: string) => {
        if (kind === 'session') openRemoteSession(hostId, id)
        else if (hostId === home) showProject(id)
        else navigateComputer(hostId, { kind: 'project', workspaceId: id })
      },
    }
  }, [codePins, home, device, focus, stored, active, activeHostId, task, room, openRemoteSession, showProject, navigateComputer])
}

type Shortcuts = ReturnType<typeof useProjectShortcuts>
export const ProjectShortcuts = createContext<Shortcuts | null>(null)
export const LocalProject = createContext<string | undefined>(undefined)

// Keep the selection out of the navigation actions. Changing the current project must not rebuild the full session list.
export function ProjectShortcutsProvider({
  value,
  current,
  children,
}: {
  value: Shortcuts
  current: string | undefined
  children: ReactNode
}) {
  return (
    <ProjectShortcuts.Provider value={value}>
      <LocalProject.Provider value={current}>{children}</LocalProject.Provider>
    </ProjectShortcuts.Provider>
  )
}

export function resolvePins(
  pins: ProjectPin[],
  focus: string | undefined,
  projects: readonly WorkspaceInfo[] | undefined,
  computers: readonly OtherComputerList[],
) {
  return pins.flatMap(pin => {
    if (focus && pin.hostId !== focus) return []
    const local = pin.home === pin.hostId
    const remote = local ? undefined : computers.find(c => c.hostId === pin.hostId)
    let name: string | undefined
    if (local) {
      const project = projects?.find(p => p.id === pin.id)
      if (project && pin.kind === 'project') name = projectName(project)
    } else if (remote) {
      if (pin.kind === 'project') name = remote.projects.find(p => p.id === pin.id)?.name
      else
        for (const project of remote.projects) {
          const match = project.sessions.find(s => s.taskId === pin.id)
          if (match) {
            name = match.title || PIN_COPY.untitled
            break
          }
        }
    }
    if (!name) return []
    return [{ pin, name, computer: remote?.name, offline: !!remote && !remote.live }]
  })
}

export function ProjectPins({
  rows,
  sessions,
}: {
  rows: ReturnType<typeof resolvePins>
  sessions?: { key: string; render: (reorder: ProjectReorder) => ReactNode }[]
}) {
  const links = useContext(ProjectShortcuts)
  const local = useContext(LocalProject)
  const { tree } = useProjectBranch(local)
  const work = useListedWork(local)
  const stageItem = useStageItem()
  // The project's own row in the list below stands for its open task or governance page.
  const inside = tree?.governance ?? (work.some(item => item.id === stageItem) ? local : undefined)
  const entries = new Map<string, (reorder: ProjectReorder) => ReactNode>()
  if (links) {
    for (const row of rows) {
      const { pin } = row
      const project = pin.hostId === links.home ? local : links.active
      const active =
        (pin.hostId !== links.home || pin.id !== inside)
        && links.activeHostId === pin.hostId
        && (pin.kind === 'project' ? project : links.task) === pin.id
      const key = projectPinKey(pin)
      entries.set(key, reorder => <PinnedRow key={key} row={row} active={active} open={links.open} reorder={reorder} />)
    }
  }
  for (const session of sessions ?? []) entries.set(session.key, session.render)
  const ids = links?.codePins.order.filter(key => entries.has(key)) ?? [...entries.keys()]
  const reorder = useSidebarReorder({
    ids,
    save: sessions ? links?.codePins.move : undefined,
    itemSelector: '[data-pin-key]',
    itemIdOf: row => row.dataset.pinKey,
    labelOf: button => button.querySelector('.session-title')?.textContent ?? button.textContent ?? '',
  })
  if (!entries.size) return null
  return <ul className="project-pins">{ids.map(key => entries.get(key)?.(reorder))}</ul>
}

function PinnedRow({
  row: { pin, name, computer, offline },
  active,
  open,
  reorder,
}: {
  reorder: ProjectReorder
  row: ReturnType<typeof resolvePins>[number]
  active: boolean
  open: Shortcuts['open']
}) {
  const title = escapeHiddenCharacters([name, computer, offline ? PIN_COPY.offline : undefined].filter(Boolean).join(' · '))
  const [ref, cut] = useCutText<HTMLButtonElement>(title)
  return (
    <li className="project-pin" data-pinned-host={pin.hostId} data-pin-key={projectPinKey(pin)}>
      <Tooltip content={cut ? title : undefined} describe={false}>
        <button
          ref={ref}
          type="button"
          className="project-child"
          {...reorder}
          aria-description={reorder ? PIN_COPY.drag : undefined}
          aria-label={title}
          aria-current={active ? 'page' : undefined}
          onClick={() => open(pin.hostId, pin.kind, pin.id)}>
          <Icon icon={pin.kind === 'project' ? FolderGlyph : MessageSquare} size={14} />
          <span>
            <VisibleText text={name} />
          </span>
          {computer && (
            <small>
              <VisibleText text={computer} />
              {offline ? ' · ' + PIN_COPY.offline : ''}
            </small>
          )}
        </button>
      </Tooltip>
      <IconButton
        className="project-unpin"
        size="xs"
        icon={PinOff}
        label={PIN_COPY.remove(escapeHiddenCharacters(name))}
        onClick={() => setProjectPin(pin, false)}
      />
    </li>
  )
}
