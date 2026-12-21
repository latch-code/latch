let loaded: Promise<unknown> | undefined

/** Loads team card and round control stylesheets once on first team interaction or card mount. */
export function ensureTeamStyles(): void {
  loaded ??= Promise.all([import('../styles/lazy/teams.css'), import('../styles/lazy/team-rounds.css')])
}
