// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HostCatalog, TaskDetail, WorkProposal } from '@latch-code/protocol'
import type { ProposalWrites, TodoProposal } from '../src/board/proposals.ts'
import type { HostApi } from '../src/core/api.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { TeamSplitCard } from '../src/teams/TeamSplitCard.tsx'

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

/** A group of these to-dos, the first after the one named 写结论. One that is no longer pending was decided on the board. */
const proposalOf = (id: string, revision: number, titles: string[], decided: string[] = []): WorkProposal => ({
  id,
  kind: 'todo',
  from: { sessionId: 'lead' },
  teamSplit: true,
  createdAt: '2026-11-19T00:00:00.000Z',
  updatedAt: '2026-11-19T00:00:00.000Z',
  revision,
  entries: titles.map((title, index) => ({
    index,
    title,
    name: title,
    prompt: title,
    ...(index === 0 ? { after: ['写结论'] } : {}),
    state: decided.includes(title) ? 'accepted' : 'pending',
  })) as WorkProposal['entries'],
})

/** One card, drawn again with whatever changed around it. */
function cards(first: WorkProposal) {
  let proposal = first
  const api = Object.assign(async () => ({ proposal }), { scope: 'test' }) as unknown as HostApi
  const draw = (version = 1) => {
    // A session that just ran leaves its Harness with a new state, and the list of them is a new object.
    const catalog = {
      harnesses: [
        {
          id: 'alpha',
          status: 'ready',
          modes: ['agent'],
          level: 'L3',
          version: `${version}`,
          capabilities: {
            display: { label: 'Alpha', mark: 'plugin' },
            models: { owner: 'harness', catalogue: 'none', wires: [] },
            permission: { enforcement: 'harness', rejectionNote: false },
            tools: { shell: true, fileMentions: false },
          },
        },
      ],
      providers: [],
      workspaces: [],
      defaults: { harnessId: 'alpha', mode: 'agent', workspaceId: null },
      features: { teams: true },
    } as unknown as HostCatalog
    const shell = {
      catalog,
      snapshot: { device: { id: 'dev', dataScope: 'all' }, tasks: [], teams: [] },
      access: { scopes: new Set(['view', 'run']), local: true, legacy: false },
      refresh: async () => {},
    } as unknown as ShellState
    const detail = { summary: { id: 'lead', harnessId: 'alpha', title: '带队' }, messages: [] } as unknown as TaskDetail
    const writes = { states: new Map() } as unknown as ProposalWrites
    return act(async () =>
      root.render(
        createElement(HostScope, {
          api,
          children: createElement(TeamSplitCard, { proposal: proposal as unknown as TodoProposal, detail, writes, shell }),
        }),
      ),
    )
  }
  return {
    draw,
    leave: () => act(async () => root.render(null)),
    change: (next: WorkProposal) => (proposal = next),
  }
}
const rows = () => [...container.querySelectorAll('.team-task')]
const said = () => rows().map(row => row.querySelector('.team-task-editor')!.textContent)
const remove = (position: number) =>
  act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="移除第 ${position} 项"]`)!.click())

it('keeps what the person changed while the Harnesses change, and while the card is away', async () => {
  const card = cards(proposalOf('wpp_keeps', 1, ['查网关', '查重试', '写结论']))
  await card.draw()
  await remove(2)
  expect(said()).toEqual(['查网关', '写结论'])
  const [first] = rows()
  await card.draw(2)
  expect(said()).toEqual(['查网关', '写结论'])
  // The same row, so what is open on it stays open.
  expect(rows()[0]).toBe(first)
  await card.leave()
  await card.draw(3)
  expect(said()).toEqual(['查网关', '写结论'])
})

it('takes in what the proposal gains and lets go of what was decided elsewhere, around what the person changed', async () => {
  // The Host keeps a group one entry at a time, so the card can be there before the last of them.
  const card = cards(proposalOf('wpp_grows', 2, ['查网关', '查重试']))
  await card.draw()
  const [first] = rows()
  await remove(2)
  expect(first!.querySelector('.team-task-wait')?.textContent ?? '').not.toContain('3')
  card.change(proposalOf('wpp_grows', 4, ['查网关', '查重试', '补用例', '写结论']))
  await card.draw()
  expect(said()).toEqual(['查网关', '补用例', '写结论'])
  expect(rows()[0]).toBe(first)
  // Whom it waits for was not there yet when its row was made.
  expect(first!.querySelector('.team-task-wait')!.textContent).toContain('3')
  card.change(proposalOf('wpp_grows', 5, ['查网关', '查重试', '补用例', '写结论'], ['补用例']))
  await card.draw()
  expect(said()).toEqual(['查网关', '写结论'])
})
