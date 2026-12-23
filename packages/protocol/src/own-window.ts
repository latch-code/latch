import type { ComputerSummary } from './computers.ts'
import { HOST_API_VERSION } from './snapshot.ts'

/**
 * Whether a computer is known to need a window of its own: the desktop app's pages drive a Host through exactly the
 * HTTP/SSE API version they are built for, so one that names another, or answers without naming any (it predates the
 * field), is worked with in its own page. Nothing else (its build, a headless mode, its directory) counts. One that has
 * not answered yet is not known to: the shell tries it and shows it connecting, and main refuses every request to a Host
 * that turns out to differ.
 */
export const needsOwnWindow = (computer: Pick<ComputerSummary, 'local' | 'state' | 'apiVersion'>): boolean =>
  computer.local !== true && (computer.apiVersion === undefined ? computer.state === 'online' : computer.apiVersion !== HOST_API_VERSION)
