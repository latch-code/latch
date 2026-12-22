/** Replaced only by the application build; never read from user settings or the process environment. */
declare const __LATCH_PACKAGED__: boolean
export const PACKAGED = typeof __LATCH_PACKAGED__ !== 'undefined' && __LATCH_PACKAGED__

declare const __LATCH_RELEASE__: boolean
/**
 * True only in the Host that `pnpm package:desktop -- --release` builds into the app the owner signs and notarizes.
 * Every other Host (a source checkout, a local ad-hoc package) runs code that other programs of this user can rewrite,
 * and says so as `devMode`.
 */
export const RELEASE = typeof __LATCH_RELEASE__ !== 'undefined' && __LATCH_RELEASE__

export const CLI_PROGRAM = PACKAGED ? 'latch' : 'pnpm latch'

/** A profile selects directories, never a distribution or a signing authority. */
export function developmentProfile(argv: readonly string[]): boolean {
  if (argv.some(arg => arg.startsWith('--dev='))) throw new Error('--dev 不接受值。')
  if (!argv.includes('--dev')) return false
  if (PACKAGED) throw new Error('独立开发环境请从源码运行 pnpm desktop:dev。')
  return true
}

/** Commands printed by a Host or CLI must address its own profile. */
export const CLI_COMMAND = !PACKAGED && process.argv.includes('--dev') ? 'pnpm latch --dev' : CLI_PROGRAM

export function cliStopCommand(program = CLI_PROGRAM): string {
  return program === 'latch' ? 'latch stop' : CLI_COMMAND === 'pnpm latch --dev' ? 'pnpm stop -- --dev' : 'pnpm stop'
}
