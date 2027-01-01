import type { DialectIo } from '../../src/wires/dialect.ts'

/** The wire under a dialect that is tested alone: nothing answers, and Latch shows no turn the agent begins. */
export const dialectIo = (over: Partial<DialectIo> = {}): DialectIo => ({
  request: () => Promise.reject(new Error('unused')),
  notify: () => {},
  report: () => {},
  beginTurn: () => Promise.resolve(false),
  endTurn: () => {},
  endPrompt: () => {},
  quit: () => {},
  unattended: false,
  ...over,
})
