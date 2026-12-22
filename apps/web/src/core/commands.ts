import { currentShell } from './shell.ts'

/** The application packager marks its HTML, including the page served to unenrolled browsers. */
const page = typeof document !== 'undefined' ? document.documentElement.dataset : undefined
const installed = page?.latchDistribution === 'installed'
export const DEVELOPMENT_PROFILE = !installed && page?.latchProfile === 'dev'
export const LATCH_COMMAND = installed ? 'latch' : DEVELOPMENT_PROFILE ? 'pnpm latch --dev' : 'pnpm latch'
export const DESKTOP_COMMAND = DEVELOPMENT_PROFILE ? 'pnpm desktop:dev' : 'pnpm desktop'

/** One shell word for the executable supplied by the local desktop bridge. */
export function latchExecutableWord(path: string): string | undefined {
  if (!path.startsWith('/') || /[\x00-\x1f\x7f]/u.test(path)) return undefined
  return `'${path.replaceAll("'", "'\\''")}'`
}

/** Commands for this Mac can use its installed path before the person has linked the short name. */
export function localLatchCommand(): string {
  const executable = currentShell()?.cli?.executable
  return typeof executable === 'string' ? (latchExecutableWord(executable) ?? LATCH_COMMAND) : LATCH_COMMAND
}
