import { afterEach, describe, expect, it } from 'vitest'
import type { AgentReachPerson, AgentReachRequest, AppSnapshot, CustomAgentDetail } from '@latch-code/protocol'
import { sourceChipLabel } from '../src/agents/conversationSource.ts'
import { draftOf, patchOf } from '../src/agents/model.ts'
import {
  chooseReach,
  REACH_COPY,
  reachCleared,
  reachDecisions,
  reachDroppedLine,
  reachPeopleKept,
  reachPersonFrom,
  reachPersonName,
  reachRequestChip,
  reachRequestTitle,
  reachSectionShown,
  reachState,
} from '../src/agents/reach.ts'
import { agentWorkbenchData } from '../src/agents/workbench.ts'
import { needsYouIn } from '../src/core/needsYou.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { setLocale } from '../src/core/i18n.ts'

afterEach(() => setLocale('zh-CN'))

const at = '2026-12-01T08:00:00.000Z'
const person = (n: number, changed: Partial<AgentReachPerson> = {}): AgentReachPerson => ({
  id: n.toString(16).repeat(64),
  name: `Person ${n}`,
  addedAt: at,
  ...changed,
})
const request = (changed: Partial<AgentReachRequest> = {}): AgentReachRequest => ({
  id: 'f'.repeat(64),
  pluginId: 'lark',
  name: '周敏',
  canAdd: true,
  line: '帮我看一下周报',
  heldAt: at,
  expiresAt: '2026-12-01T16:00:00.000Z',
  ...changed,
})
const snapshot = (agentReach: AppSnapshot['agentReach'], agentReachFeature = true) =>
  ({
    device: { dataScope: 'all', scopes: ['view', 'run'] },
    tasks: [],
    handoffs: [],
    teams: [],
    ...(agentReach ? { agentReach } : {}),
    catalog: { features: agentReachFeature ? { agentReach: true } : {} },
  }) as unknown as AppSnapshot

describe('「谁能找它」 in an Agent’s settings', () => {
  it('shows only on a Host that keeps the list, for an Agent that works on this computer', () => {
    expect(reachSectionShown({ agentReach: true }, {})).toBe(true)
    expect(reachSectionShown({}, {})).toBe(false)
    expect(reachSectionShown(undefined, {})).toBe(false)
    expect(reachSectionShown({ agentReach: true }, { workComputer: { hostId: 'a'.repeat(52), agentId: 'agt_1' } })).toBe(false)
  })

  it('offers two choices, and only ever takes people off the list', () => {
    const saved = [person(1), person(2)]
    // Open by default; choosing the list on an Agent that never had one starts it empty.
    expect(chooseReach('listed', undefined, undefined)).toEqual([])
    expect(chooseReach('open', [person(1).id], saved)).toBeUndefined()
    // Back to the list within one edit brings the saved people back, and a list already being edited is kept as it is.
    expect(chooseReach('listed', undefined, saved)).toEqual([person(1).id, person(2).id])
    expect(chooseReach('listed', [person(2).id], saved)).toEqual([person(2).id])

    expect(reachPeopleKept(saved, [person(2).id, person(9).id])).toEqual([person(2)])
    expect(reachPeopleKept(saved, undefined)).toEqual([])
    expect(reachPeopleKept(undefined, [])).toEqual([])
    // Switching to everyone drops the list on save: the form says how many people that is.
    expect(reachCleared(saved, undefined)).toBe(2)
    expect(reachCleared(saved, [])).toBe(0)
    expect(reachCleared(undefined, undefined)).toBe(0)
  })

  it('names a person and where they were added from', () => {
    expect(reachPersonName(person(1, { name: ' 周敏 ' }))).toBe('周敏')
    expect(reachPersonName(person(1, { name: '' }))).toBe('没有名字的人')
    expect(reachPersonFrom(person(1, { from: '周报群' }))).toBe('从「周报群」加入')
    expect(reachPersonFrom(person(1))).toBeUndefined()
    expect(reachPersonFrom(person(1, { from: '  ' }))).toBeUndefined()
  })

  it('saves the list with the form: only a change is sent, the IDs kept, or null for everyone', () => {
    const agent = (people?: AgentReachPerson[]) =>
      ({
        id: 'agt_1',
        name: 'Triage Bot',
        description: '',
        instructions: '',
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        ...(people ? { reach: { mode: 'listed', people } } : {}),
      }) as unknown as CustomAgentDetail['agent']
    const open = draftOf(agent())
    const listed = draftOf(agent([person(1), person(2)]))
    expect(open.reach).toBeUndefined()
    expect(listed.reach).toEqual([person(1).id, person(2).id])
    expect(patchOf(open, open)).toEqual({})
    expect(patchOf(listed, listed)).toEqual({})
    expect(patchOf(open, { ...open, reach: [] })).toEqual({ reach: { mode: 'listed', people: [] } })
    expect(patchOf(listed, { ...listed, reach: [person(2).id] })).toEqual({ reach: { mode: 'listed', people: [person(2).id] } })
    const { reach: _reach, ...everyone } = listed
    expect(patchOf(listed, everyone)).toEqual({ reach: null })
  })
})

describe('a held outside request on the Agent’s home', () => {
  it('says who wants to reach the Agent, and stays plain when nobody is named', () => {
    expect(reachRequestTitle(request())).toBe('周敏 想找它')
    expect(reachRequestTitle(request({ name: '  ' }))).toBe('有人想找它')
    expect(reachRequestTitle({})).toBe('有人想找它')
  })

  it('carries the same chip a topic from that conversation would', () => {
    expect(sourceChipLabel(reachRequestChip(request({ source: { kind: 'group', title: ' 周报群 ' } })))).toBe('飞书 · 周报群')
    // A private conversation is known by the person; a group is never named after whoever spoke.
    expect(sourceChipLabel(reachRequestChip(request({ source: { kind: 'private' } })))).toBe('飞书 · 周敏')
    expect(sourceChipLabel(reachRequestChip(request({ source: { kind: 'group' } })))).toBe('飞书群')
    expect(sourceChipLabel(reachRequestChip(request()))).toBe('飞书')
    expect(reachRequestChip(request({ pluginId: 'connector-fixture', source: { kind: 'group', title: '周报群' } }))).toEqual({
      service: 'plugin',
    })
  })

  it('offers three decisions with the quiet default last, and hides adding when it cannot apply', () => {
    expect(reachDecisions(request(), true)).toEqual(['decline', 'add', 'once'])
    // No verified sender: there is nobody to put on the list.
    expect(reachDecisions(request({ canAdd: false }), true)).toEqual(['decline', 'once'])
    // The Agent went back to everyone meanwhile: it keeps no list to add to.
    expect(reachDecisions(request(), false)).toEqual(['decline', 'once'])
    expect([REACH_COPY.once, REACH_COPY.add, REACH_COPY.decline]).toEqual(['接这一次', '接并加入名单', '不接'])
    expect(REACH_COPY.outside).toBe('外部内容')
  })

  it('counts requests that were not kept in one visible line', () => {
    expect(reachDroppedLine(0)).toBeUndefined()
    expect(reachDroppedLine(3)).toBe('还有 3 条没留下')
  })

  it('counts toward what needs the owner, only on a Host with the feature and only while something is held', () => {
    const held = snapshot({ agt_1: { held: 2, at }, agt_2: { held: 0, at } })
    expect(reachState(held, 'agt_1')).toEqual({ held: 2, at })
    expect(reachState(held, 'agt_2')).toBeUndefined()
    expect(reachState(held, 'agt_3')).toBeUndefined()
    expect(agentWorkbenchData(held, 'agt_1').heldRequests).toBe(2)
    const needs = (state: AppSnapshot, id: string) => {
      const customAgents = [{ id, name: id }] as unknown as NonNullable<AppSnapshot['customAgents']>
      return needsYouIn(needsYouOf([], { ...state, customAgents }), { agent: id }).map(item => item.requests)
    }
    // One thing to decide on, whose row says how many messages it holds.
    expect(needs(held, 'agt_1')).toEqual([2])
    expect(needs(held, 'agt_2')).toEqual([])
    // An older Host, or a snapshot that carries none: nothing is counted and nothing is asked for.
    expect(needs(snapshot(undefined), 'agt_1')).toEqual([])
    const older = snapshot({ agt_1: { held: 2, at } }, false)
    expect(reachState(older, 'agt_1')).toBeUndefined()
    expect(needs(older, 'agt_1')).toEqual([])
  })

  it('reads in English', () => {
    setLocale('en')
    expect(REACH_COPY.title).toBe('Who can reach it')
    expect(reachRequestTitle(request({ name: 'Min' }))).toBe('Min wants to reach it')
    expect(reachRequestTitle(request({ name: '' }))).toBe('Someone wants to reach it')
    expect([REACH_COPY.once, REACH_COPY.add, REACH_COPY.decline]).toEqual(['Take this once', 'Take and add to list', 'Decline'])
    expect(reachDroppedLine(1)).toBe('1 more was not kept')
    expect(reachDroppedLine(4)).toBe('4 more were not kept')
    expect(reachPersonFrom(person(1, { from: 'Weekly' }))).toBe('Added from “Weekly”')
    expect(REACH_COPY.clears(1)).toBe('Saving clears the 1 person on the list.')
    expect(REACH_COPY.clears(2)).toBe('Saving clears the 2 people on the list.')
  })
})
