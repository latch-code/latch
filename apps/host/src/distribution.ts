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

export function cliStopCommand(program = CLI_PROGRAM): string {
  return program === 'latch' ? 'latch stop' : 'pnpm stop'
}
