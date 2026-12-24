import { describe, expect, it } from 'vitest'
import type { ComputerSession, ComputerSummary } from '@latch-code/protocol'
import { computerState, lastSeenTime, otherComputerLists, startComputers } from '../src/core/computers.ts'
import { openFailureText } from '../src/shell/useComputerNavigation.ts'

const A = 'a'.repeat(52),
  B = 'b'.repeat(52),
  C = 'c'.repeat(52)
const session = (taskId: string, at: number, project?: string): ComputerSession => ({
  taskId,
  title: taskId,
  status: 'idle',
  updatedAt: new Date(Date.UTC(2026, 10, 17, 8, at)).toISOString(),
  ...(project ? { project: { id: project, name: `项目 ${project}` } } : {}),
})
const here: ComputerSummary = { hostId: A, name: 'studio', local: true, state: 'online' }

describe('the unified list across computers', () => {
  it('groups each other computer’s sessions by project, newest first, 无项目 last, and never lists this page’s own Host', () => {
    const view = {
      computers: [
        here,
        {
          hostId: B,
          name: 'build-mini',
          local: false,
          state: 'online' as const,
          sessions: [session('old', 1, 'web'), session('loose', 9), session('new', 5, 'api'), session('newer', 7, 'web')],
        },
      ],
    }
    const lists = otherComputerLists(view, A)
    expect(lists).toHaveLength(1)
    expect(lists[0]).toMatchObject({ hostId: B, name: 'build-mini', live: true, count: 4, stateText: '在线', capped: false })
    const many = Array.from({ length: 60 }, (_, index) => session(`s${index}`, index % 50))
    expect(
      otherComputerLists({ computers: [here, { hostId: B, name: 'b', local: false, state: 'online', sessions: many }] }, A)[0]!.capped,
    ).toBe(true)
    expect(lists[0]!.projects.map(project => [project.name, project.sessions.map(item => item.taskId)])).toEqual([
      ['项目 web', ['newer', 'old']],
      ['项目 api', ['new']],
      ['无项目', ['loose']],
    ])
    // The header counts what the list under it holds: a chat room that waits there is not one of these sessions.
    const wait = (taskId: string, room?: true) => ({
      hostId: B,
      taskId,
      title: taskId,
      kind: 'approval' as const,
      since: new Date(0).toISOString(),
      ...(room ? { room } : {}),
    })
    const waiting = otherComputerLists(
      {
        computers: [
          here,
          {
            hostId: B,
            name: 'b',
            local: false,
            state: 'online',
            sessions: [session('s', 1)],
            waiting: [wait('s'), wait('hidden-room', true)],
          },
        ],
      },
      A,
    )
    expect(waiting[0]!.waitingCount).toBe(1)
    // Two computers with a project of the same ID stay apart: each is grouped inside its own computer.
    const two = otherComputerLists(
      { computers: [...view.computers, { hostId: C, name: 'other', local: false, state: 'online', sessions: [session('x', 1, 'web')] }] },
      A,
    )
    expect(two.map(list => [list.hostId, list.projects.flatMap(project => project.sessions.map(item => item.taskId))])).toEqual([
      [B, ['newer', 'old', 'new', 'loose']],
      [C, ['x']],
    ])
    // Another computer's own window is that computer: it is never listed as "other" there (and gets no sessions anyway).
    expect(otherComputerLists(view, B)).toEqual([])
  })

  it('marks a computer that does not answer as not live, with its state, and keeps its last rows', () => {
    const lists = otherComputerLists(
      {
        computers: [
          here,
          {
            hostId: B,
            name: 'build-mini',
            local: false,
            state: 'offline',
            lastSeenAt: '2026-11-17T08:42:00Z',
            sessions: [session('s', 1)],
          },
          { hostId: C, name: 'never-read', local: false, state: 'connecting' },
        ],
      },
      A,
    )
    expect(lists[0]).toMatchObject({ live: false, count: 1 })
    // Last seen on another day says which day: a bare 08:42 would read as this morning.
    expect(lists[0]!.stateText).toMatch(/^离线 · 上次在线 \d{1,2}\/\d{1,2} \d{2}:\d{2}$/u)
    const seen = new Date(2026, 10, 17, 8, 42)
    expect(lastSeenTime(seen.toISOString(), new Date(2026, 10, 17, 20, 0))).toMatch(/^\d{2}:\d{2}$/u)
    expect(lastSeenTime(seen.toISOString(), new Date(2026, 10, 18, 9, 0))).toMatch(/^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/u)
    expect(lastSeenTime(seen.toISOString(), new Date(2027, 0, 2, 9, 0))).toMatch(/^2026\/\d{1,2}\/\d{1,2} \d{2}:\d{2}$/u)
    expect(lastSeenTime(undefined)).toBe('')
    // A credential this Mac lost is not that computer removing this device.
    expect(computerState({ state: 'revoked' }).text).toBe('已被移除')
    expect(computerState({ state: 'revoked', reason: 'credential-missing' }).text).toBe('凭据丢失')
    expect(lists[0]!.stateWord).toBe('离线')
    expect(lists[1]).toMatchObject({ live: false, count: 0, projects: [] })
  })

  it('offers the computer choice where adding is available, and while another computer than the one shown can take the session', () => {
    const current = here.hostId
    expect(startComputers(undefined, { current })).toEqual([])
    expect(startComputers(undefined, { current, canAdd: true })).toEqual([])
    expect(startComputers({ computers: [here] }, { current })).toEqual([])
    expect(startComputers({ computers: [here] }, { current, canAdd: true })).toEqual([here])
    const offline = { computers: [here, { hostId: B, name: 'b', local: false, state: 'offline' as const }] }
    expect(startComputers(offline, { current })).toEqual([])
    expect(startComputers(offline, { current, canAdd: true })).toHaveLength(2)
    // On the start page of the computer that stopped answering, this Mac is the way on.
    expect(startComputers(offline, { current: B })).toHaveLength(2)
    expect(startComputers(offline, { current: B, ownWindow: true })).toHaveLength(2)
    expect(
      startComputers(
        {
          computers: [
            here,
            { hostId: B, name: 'b', local: false, state: 'online' },
            { hostId: C, name: 'c', local: false, state: 'revoked' },
          ],
        },
        { current },
      ),
    ).toHaveLength(3)
  })
})

describe('why a computer could not be opened', () => {
  it('uses the state its row shows, and the general sentence only for one that is listed as answering', () => {
    const base = { name: 'build-mini' }
    expect(openFailureText({ ...base, state: 'sleeping' })).toBe(`未能打开 build-mini：${computerState({ state: 'sleeping' }).text}。`)
    expect(openFailureText({ ...base, state: 'revoked', reason: 'credential-missing' })).toContain(
      computerState({ state: 'revoked', reason: 'credential-missing' }).text,
    )
    expect(openFailureText({ ...base, state: 'offline' })).not.toContain('请检查连接')
    expect(openFailureText({ ...base, state: 'online' })).toBe('未能打开 build-mini，请检查连接后重试。')
    expect(openFailureText({ ...base, state: 'connecting' })).toBe('未能打开 build-mini，请检查连接后重试。')
  })
})
