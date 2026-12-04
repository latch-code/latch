import type { ArgumentView } from '../format.ts'

/** How many of a far folder's last names are shown; the whole path is in the row's tooltip. */
const FOLDER_PARTS = 4

/** The requested destination only. Never open it or assume the shell succeeded in opening it. */
export function redirectedOutput(command: string): { path: string; stream: 'stdout' | 'stderr' | 'both' } | undefined {
  const tail = /[ \t]([12&]?>>?)[ \t]*('[^'\r\n]+'|"[^"$`\\\r\n]+"|[\p{L}\p{N}_./:@%+,-]+)(?:[ \t]+(2>&1|1>&2))?[ \t]*$/u.exec(command)
  if (!tail || /[\r\n]/u.test(command)) return undefined
  // Mask complete literal quotes, then accept only a simple invocation. Unmatched quotes, comments, pipes,
  // substitutions or earlier redirections leave shell syntax behind, so we cannot identify one destination.
  const prefix = command
    .slice(0, tail.index)
    .replace(/'[^']*'|"[^"$`\\]*"/gu, '_')
    .trim()
  if (!/^[\w./:@%+,= \t-]+$/u.test(prefix) || !prefix.split(/[ \t]+/u).some(word => !/^[A-Za-z_]\w*=/u.test(word))) return undefined
  const [, op, target, dup] = tail
  const stream = op!.startsWith('&') ? 'both' : op!.startsWith('2') ? 'stderr' : 'stdout'
  if (dup && !((stream === 'stdout' && dup === '2>&1') || (stream === 'stderr' && dup === '1>&2'))) return undefined
  return { path: /^['"]/u.test(target!) ? target!.slice(1, -1) : target!, stream: dup ? 'both' : stream }
}

/**
 * The folder a command ran in, as its opened row shows it: nothing when it is one of the session's folders, the part
 * under one of them, or the path itself, shortened from the front when it is long.
 */
export function commandFolder(cwd: string | undefined, roots: readonly string[]): string | undefined {
  const folder = cwd?.trim().replace(/(.)[\\/]+$/u, '$1')
  if (!folder) return undefined
  for (const root of roots) {
    const base = root.replace(/(.)[\\/]+$/u, '$1')
    if (folder === base) return undefined
    if (folder.startsWith(`${base}/`)) return folder.slice(base.length + 1)
  }
  const parts = folder.split('/')
  return parts.length > FOLDER_PARTS + 1 ? `…/${parts.slice(-FOLDER_PARTS).join('/')}` : folder
}

/** The folder a call says it ran in, from its arguments. */
export function reportedFolder(view: ArgumentView): string | undefined {
  if (view.kind !== 'entries') return undefined
  return view.entries.find(([key, value]) => (key === 'cwd' || key === 'workdir') && value.trim() && !value.includes('\n'))?.[1]
}
