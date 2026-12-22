import {
  AppWindow,
  BookOpen,
  Bug,
  Calendar,
  ChartColumn,
  ClipboardList,
  Gauge,
  GitPullRequest,
  LayoutDashboard,
  ListChecks,
  MessagesSquare,
  NotebookPen,
  Package,
  Rocket,
  ShieldCheck,
  SquareCheckBig,
  SquareKanban,
  Star,
  Table,
  TestTubeDiagonal,
  Wrench,
} from 'lucide-react'
import { FileGlyph, InboxGlyph, SearchGlyph, type IconComponent } from '@latch-code/ui'

const ICONS: Record<string, IconComponent> = {
  'list-checks': ListChecks,
  'clipboard-list': ClipboardList,
  'layout-dashboard': LayoutDashboard,
  'chart-column': ChartColumn,
  'file-text': FileGlyph,
  'git-pull-request': GitPullRequest,
  bug: Bug,
  rocket: Rocket,
  calendar: Calendar,
  'notebook-pen': NotebookPen,
  table: Table,
  gauge: Gauge,
  'square-kanban': SquareKanban,
  search: SearchGlyph,
  sparkles: Star,
  'flask-conical': TestTubeDiagonal,
  'shield-check': ShieldCheck,
  package: Package,
  wrench: Wrench,
  'square-check-big': SquareCheckBig,
  'messages-square': MessagesSquare,
  inbox: InboxGlyph,
  'book-open': BookOpen,
}

/** A page's manifest icon when Latch carries it, otherwise the neutral window icon. */
export function appIconComponent(name: string | undefined): IconComponent {
  return (name && Object.hasOwn(ICONS, name) ? ICONS[name] : undefined) ?? AppWindow
}
