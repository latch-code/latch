import { expect, it } from 'vitest'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { workbenchPanes } from '../src/shell/WorkbenchPanes.tsx'

const shell = (over: object) =>
  ({
    route: { entry: 'sessions', start: false },
    board: false,
    boardOnStage: false,
    boardWindow: false,
    phone: false,
    summary: { id: 's1' },
    canBrowseFiles: true,
    canTerminal: true,
    terminalTarget: { kind: 'session' },
    homeInspector: false,
    ...over,
  }) as unknown as ShellState

/** What stands beside the bell, a toggle or its empty place: the bell moves when this changes. */
const taken = (over: object) => {
  const panes = workbenchPanes(shell(over))
  return [panes.terminal || panes.terminalPlace, panes.right || panes.rightPlace]
}

it('keeps the same places beside the bell in a session, on the start page and in 我的 Agent', () => {
  const session = taken({})
  expect(session).toEqual([true, true])
  expect(taken({ route: { entry: 'sessions', start: true }, summary: undefined, canTerminal: false })).toEqual(session)
  expect(taken({ route: { entry: 'agents', start: false }, canTerminal: false })).toEqual(session)
  // Single Personal Agent pages (主页 / 任务 / 协作 / first-day chat) expose the right panel toggle for 资料 while keeping bell slots steady.
  const agentHome = workbenchPanes(
    shell({
      route: { entry: 'agents', start: false },
      canTerminal: false,
      hasTerminal: true,
      profileOwner: 'agt_1',
      profileReadable: true,
    }),
  )
  expect(agentHome).toEqual({ terminal: false, terminalPlace: true, right: true, rightPlace: false })
  // So does a computer without a terminal, or the bell would move between two computers. 看板 over the window and a phone have neither.
  expect(taken({ canTerminal: false, terminalTarget: undefined })).toEqual(session)
  // An SSH-managed computer fills that exact terminal slot instead of adding a second icon before the bell.
  expect(workbenchPanes(shell({ canTerminal: false, terminalTarget: undefined, toggleSshTools: () => {} }))).toEqual({
    terminal: true,
    terminalPlace: false,
    right: true,
    rightPlace: false,
  })
  expect(taken({ board: true, boardWindow: true, canTerminal: false })).toEqual([false, false])
  // Beside a rail 看板 is a page like any other: the bell stands where it stood, and neither toggle is offered.
  expect(workbenchPanes(shell({ board: true, boardOnStage: true }))).toEqual({
    terminal: false,
    terminalPlace: true,
    right: false,
    rightPlace: true,
  })
  expect(taken({ phone: true, canTerminal: false })).toEqual([false, false])
})
