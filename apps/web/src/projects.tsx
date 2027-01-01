import { BookOpen, Database, Folders, PenTool, Server, TestTubeDiagonal, Wrench } from 'lucide-react'
import {
  isBackingSession,
  type AppSnapshot,
  type HarnessInfo,
  type ProjectGlyph,
  type TaskSummary,
  type WorkspaceFolder,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { Icon, type IconComponent, CodeGlyph, FolderGlyph, GlobeGlyph, PhoneGlyph } from '@latch-code/ui'
import type { Brief } from './core/securityCopy.ts'
import { basename } from './format.ts'
import { defineCopy } from './core/i18n.ts'

const COPY = defineCopy(
  {
    folder: '文件夹',
    code: '代码',
    web: '网页',
    service: '服务',
    mobile: '移动应用',
    docs: '文档',
    data: '数据',
    experiment: '实验',
    design: '设计',
    tools: '工具',
    maxFolders: (max: number) => `最多使用 ${max} 个文件夹，不能在这个项目中新建会话`,
    allFolders: (count: number) => `使用全部 ${count} 个文件夹`,
    asks: '只使用主文件夹，访问其他文件夹前会询问你',
    unbounded: '只收到主文件夹；它不限制可以访问的目录',
    primary: '只收到主文件夹',
    primaryUse: (folder: string) => `只用主文件夹「${folder}」`,
    asksDetail: (harness: string) => `${harness} 访问其他文件夹前会询问你。`,
    primaryGiven: (folder: string) => `只收到主文件夹「${folder}」`,
    unboundedDetail: (harness: string) => `${harness} 不限制可以访问的目录。`,
    primaryOnly: (folder: string) => `只能用主文件夹「${folder}」`,
    primaryDetail: (harness: string) => `${harness} 用不了这个项目的其他文件夹。`,
  },
  {
    folder: 'Folder',
    code: 'Code',
    web: 'Web page',
    service: 'Service',
    mobile: 'Mobile app',
    docs: 'Documentation',
    data: 'Data',
    experiment: 'Experiment',
    design: 'Design',
    tools: 'Tools',
    maxFolders: (max: number) => `Can use up to ${max} folders. A new session can’t start in this project.`,
    allFolders: (count: number) => `Uses all ${count} folders`,
    asks: 'Uses the main folder and asks before accessing other folders',
    unbounded: 'Receives only the main folder and can access other directories',
    primary: 'Receives only the main folder',
    primaryUse: (folder: string) => `Uses only the main folder “${folder}”`,
    asksDetail: (harness: string) => `${harness} will ask before accessing other folders.`,
    primaryGiven: (folder: string) => `Receives only the main folder “${folder}”`,
    unboundedDetail: (harness: string) => `${harness} doesn’t restrict which directories can be accessed.`,
    primaryOnly: (folder: string) => `Can use only the main folder “${folder}”`,
    primaryDetail: (harness: string) => `${harness} can’t use the other folders in this project.`,
  },
)

export const PROJECT_EDIT_COPY = defineCopy(
  {
    systemDialog: '另一个系统对话框还没结束，请稍后再试。',
    folderActionFailed: '没有完成文件夹操作，请同步项目后重试。',
    projectIcon: '项目图标',
    folderLimit: '每个项目最多 8 个文件夹',
    addFolder: '添加文件夹…',
    needsFolder: '项目至少要有一个文件夹',
    folderInUse: '有正在运行或等待批准的会话使用它',
    main: '主文件夹',
    projectInUse: '有会话正在项目中运行，请先结束',
    remove: '移除项目',
    removeConfirm: '移除',
    confirmFolder: (name: string) => `从项目中移除「${name}」？`,
    confirmProject: (name: string) => `移除项目「${name}」？`,
  },
  {
    systemDialog: 'Another system dialog is still open. Try again shortly.',
    folderActionFailed: 'The folder action didn’t finish. Sync the project and try again.',
    projectIcon: 'Project icon',
    folderLimit: 'Up to 8 folders per project',
    addFolder: 'Add folder…',
    needsFolder: 'A project needs at least one folder',
    folderInUse: 'A running session or one waiting for approval uses it',
    main: 'Main folder',
    projectInUse: 'End the running session in this project first.',
    remove: 'Remove project',
    removeConfirm: 'Remove',
    confirmFolder: (name: string) => `Remove “${name}” from the project?`,
    confirmProject: (name: string) => `Remove the project “${name}”?`,
  },
)

export const PROJECT_ICONS: Record<ProjectGlyph, { label: string; icon: IconComponent }> = {
  folder: {
    get label() {
      return COPY.folder
    },
    icon: FolderGlyph,
  },
  code: {
    get label() {
      return COPY.code
    },
    icon: CodeGlyph,
  },
  globe: {
    get label() {
      return COPY.web
    },
    icon: GlobeGlyph,
  },
  server: {
    get label() {
      return COPY.service
    },
    icon: Server,
  },
  smartphone: {
    get label() {
      return COPY.mobile
    },
    icon: PhoneGlyph,
  },
  'book-open': {
    get label() {
      return COPY.docs
    },
    icon: BookOpen,
  },
  database: {
    get label() {
      return COPY.data
    },
    icon: Database,
  },
  'flask-conical': {
    get label() {
      return COPY.experiment
    },
    icon: TestTubeDiagonal,
  },
  'pen-tool': {
    get label() {
      return COPY.design
    },
    icon: PenTool,
  },
  wrench: {
    get label() {
      return COPY.tools
    },
    icon: Wrench,
  },
}

export const projectFolders = (project: WorkspaceInfo): WorkspaceFolder[] =>
  project.folders?.length ? project.folders : [{ id: 'default', path: project.path }]
export const projectName = (project: WorkspaceInfo) => project.name || basename(project.path)

/** The shortest path suffix that distinguishes each folder, preserving the Host's path separators. */
export function projectFolderLabels(folders: readonly WorkspaceFolder[]): string[] {
  const paths = folders.map(({ path }) => {
    const trimmed = path.replace(/[\\/]+$/u, '')
    const parts = [...trimmed.matchAll(/[^\\/]+/gu)].toReversed()
    // Drive and UNC roots have no folder name. Keep the full root as their label.
    const volumeRoot = /^[a-z]:$/iu.test(trimmed) || (/^[\\/]{2}/u.test(path) && parts.length === 2)
    return { path, trimmed, parts: volumeRoot ? [] : parts }
  })
  return paths.map(folder => {
    let depth = 1
    for (const other of paths) {
      if (other === folder) continue
      let shared = 0
      while (shared < folder.parts.length && folder.parts[shared]?.[0] === other.parts[shared]?.[0]) shared++
      depth = Math.max(depth, shared + 1)
    }
    const first = folder.parts[depth - 1]
    return first ? folder.trimmed.slice(first.index) : folder.path
  })
}

export function ProjectIcon({
  project,
  size = 16,
  className,
}: {
  project: WorkspaceInfo
  size?: 12 | 14 | 16 | 20 | 24
  className?: string
}) {
  return (
    <Icon
      icon={
        project.glyph ? (PROJECT_ICONS[project.glyph]?.icon ?? FolderGlyph) : projectFolders(project).length > 1 ? Folders : FolderGlyph
      }
      size={size}
      className={className}
    />
  )
}

export function folderAccessText(harness: Pick<HarnessInfo, 'projectFolders'>, count: number): string {
  const support = harness.projectFolders
  if (support?.access === 'all')
    return support.max !== undefined && count > support.max ? COPY.maxFolders(support.max) : COPY.allFolders(count)
  if (support?.access === 'primary-asks') return COPY.asks
  if (support?.access === 'primary-unbounded') return COPY.unbounded
  return COPY.primary
}

export function folderInUse(project: WorkspaceInfo, folder: WorkspaceFolder, snapshot: AppSnapshot): boolean {
  return snapshot.tasks.some(
    task =>
      (task.status === 'running' || task.status === 'waiting-approval')
      && (task.workspaceId === project.id || task.workspaceId === undefined)
      && (task.folders?.some(item => item.path === folder.path) || task.cwd === folder.path),
  )
}

export function projectInUse(project: WorkspaceInfo, snapshot: AppSnapshot): boolean {
  return snapshot.tasks.some(task => (task.status === 'running' || task.status === 'waiting-approval') && task.workspaceId === project.id)
}

/** A count describes membership; it never changes the settings navigation. */
export function projectSessionCount(project: WorkspaceInfo, tasks: readonly TaskSummary[]): number {
  const paths = new Set(projectFolders(project).map(folder => folder.path))
  return tasks.filter(
    task =>
      !isBackingSession(task)
      && (task.workspaceId === project.id
        || ((task.workspaceId === undefined || task.workspaceId === 'default') && task.cwd !== undefined && paths.has(task.cwd))),
  ).length
}

/**
 * The selected driver's actual multi-folder support before a session starts: the folder it gets, and behind ⓘ what it
 * does past it (a Harness that does not limit itself must not read as limited).
 */
export function projectScopeCaption(
  project: WorkspaceInfo | undefined,
  harness: HarnessInfo | undefined,
  selected?: readonly string[],
): Brief | undefined {
  if (!project || !harness || harness.projectFolders?.access === 'all') return undefined
  const folders = projectFolders(project).filter(folder => !selected || selected.includes(folder.id))
  if (folders.length < 2) return undefined
  const primary = basename(folders[0].path)
  const name = harness.capabilities.display.label
  const access = harness.projectFolders?.access
  return access === 'primary-asks'
    ? { label: COPY.primaryUse(primary), detail: COPY.asksDetail(name) }
    : access === 'primary-unbounded'
      ? { label: COPY.primaryGiven(primary), detail: COPY.unboundedDetail(name) }
      : { label: COPY.primaryOnly(primary), detail: COPY.primaryDetail(name) }
}
