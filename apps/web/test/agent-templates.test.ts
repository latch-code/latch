// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testHarness } from '@latch-code/testkit'
import { TemplateGalleryPanel, helperRequest, templateFill } from '../src/agents/HelperCreate.tsx'
import {
  TEMPLATE_FILTERS,
  agentTemplates,
  dispatchLevelLabel,
  findAgentTemplate,
  templateBadges,
  templateFilterLabel,
  templatePreviewRows,
  templatesIn,
  type AgentTemplate,
} from '../src/agents/templates.ts'
import { currentLocale, setLocale } from '../src/core/i18n.ts'

// The gallery draws a face per template; a face joins the page's motion scheduler, which this test has no use for.
vi.mock('../src/agents/AgentAvatar.tsx', async original => ({
  ...(await original<typeof import('../src/agents/AgentAvatar.tsx')>()),
  AgentAvatar: () => null,
}))

const HAN = /\p{Script=Han}/u
const ids = (list: readonly AgentTemplate[]) => list.map(item => item.id)
const template = (id: string) => {
  const found = findAgentTemplate(id)
  if (!found) throw new Error(`no template ${id}`)
  return found
}
const standard = { ...testHarness('standard', { kind: 'builtin' }), agentContext: 'private' as const, skills: 'native' as const }
const draftOf = (item: AgentTemplate) => ({ harnessId: 'standard', name: item.name, description: item.description, ...templateFill(item) })

afterEach(() => {
  setLocale('zh-CN')
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('role templates', () => {
  it('keeps the first five ids and adds four, each unique and written in both languages', () => {
    const zh = agentTemplates()
    expect(ids(zh)).toEqual([
      'chief',
      'pr-review',
      'ci-watch',
      'standup',
      'research',
      'issue-triage',
      'release-follow',
      'deps-upgrade',
      'oncall-handoff',
    ])
    expect(new Set(ids(zh)).size).toBe(9)
    expect(zh.map(item => item.name).slice(5)).toEqual(['Issue 分拣', '发版跟进', '依赖升级', '值班交接'])
    const previous = currentLocale()
    try {
      setLocale('en')
      const en = agentTemplates()
      expect(ids(en)).toEqual(ids(zh))
      for (const [index, item] of en.entries()) {
        const source = zh[index]!
        const pairs: Array<[string, string]> = [
          [source.name, item.name],
          [source.tagline, item.tagline],
          [source.description, item.description],
          [source.instructions, item.instructions],
          [source.firstStepLabel, item.firstStepLabel],
          [source.firstStepPrompt, item.firstStepPrompt],
        ]
        expect(Boolean(source.suggestedSchedule)).toBe(Boolean(item.suggestedSchedule))
        if (source.suggestedSchedule && item.suggestedSchedule) {
          pairs.push([source.suggestedSchedule.name, item.suggestedSchedule.name])
          pairs.push([source.suggestedSchedule.prompt, item.suggestedSchedule.prompt])
        }
        for (const [chinese, english] of pairs) {
          expect(chinese).toMatch(HAN)
          expect(english.trim().length).toBeGreaterThan(0)
          expect(english).not.toMatch(HAN)
        }
        expect(item.instructions.trim().length).toBeGreaterThan(20)
        expect(templateBadges(item).length).toBeGreaterThan(0)
        for (const row of templatePreviewRows(item)) expect(`${row.label}${row.value}${row.note ?? ''}`).not.toMatch(HAN)
      }
    } finally {
      setLocale(previous)
    }
  })

  it('files each template under one category, and filters locally', () => {
    expect(TEMPLATE_FILTERS.map(templateFilterLabel)).toEqual(['全部', '写代码', '盯流程', '信息'])
    expect(ids(templatesIn('all'))).toEqual(ids(agentTemplates()))
    expect(ids(templatesIn('code'))).toEqual(['chief', 'pr-review', 'deps-upgrade'])
    expect(ids(templatesIn('flow'))).toEqual(['ci-watch', 'issue-triage', 'release-follow'])
    expect(ids(templatesIn('info'))).toEqual(['standup', 'research', 'oncall-handoff'])
    expect(templatesIn('code').length + templatesIn('flow').length + templatesIn('info').length).toBe(9)
  })

  it('names a dispatch level only on a template that dispatches code, and never 放手做', () => {
    expect(Object.fromEntries(agentTemplates().map(item => [item.id, item.dispatchMode ?? null]))).toEqual({
      chief: 'always',
      'pr-review': 'smart',
      'ci-watch': 'smart',
      standup: null,
      research: null,
      'issue-triage': null,
      'release-follow': 'always',
      'deps-upgrade': 'smart',
      'oncall-handoff': null,
    })
    for (const item of agentTemplates()) {
      expect(item.dispatchMode).not.toBe('defaults')
      if (item.dispatchMode) expect(item.capabilities.canDispatchCode).toBe(true)
    }
    expect([dispatchLevelLabel('always'), dispatchLevelLabel('smart'), dispatchLevelLabel('defaults')]).toEqual([
      '先给我看',
      '熟活直接做',
      '放手做',
    ])
  })

  it('previews only rows that are true of the template', () => {
    const rows = (id: string) => templatePreviewRows(template(id))
    expect(rows('deps-upgrade').map(row => row.id)).toEqual(['duty', 'can', 'when', 'level'])
    expect(rows('deps-upgrade').map(row => row.label)).toEqual(['职责', '能做', '建议什么时候跑', '放手程度'])
    expect(rows('deps-upgrade')[0]?.value).toBe(template('deps-upgrade').description)
    expect(rows('deps-upgrade')[1]?.value).toContain('代码会话')
    expect(rows('deps-upgrade')[2]).toMatchObject({ value: '每周一 10:00，「每周依赖巡看」' })
    // A suggestion in words: nothing is scheduled by choosing a template.
    expect(rows('deps-upgrade')[2]?.note).toContain('只是建议')
    expect(rows('deps-upgrade')[3]).toMatchObject({ value: '熟活直接做' })
    expect(rows('release-follow').map(row => row.id)).toEqual(['duty', 'can', 'level'])
    expect(rows('release-follow')[2]).toMatchObject({ value: '先给我看' })
    expect(rows('oncall-handoff').map(row => row.id)).toEqual(['duty', 'can', 'when'])
    expect(rows('oncall-handoff')[2]?.value).toContain('每天 18:00')
    expect(rows('ci-watch').map(row => row.id)).toEqual(['duty', 'can', 'when', 'level'])
    // No schedule, no code dispatch: no row for either, and none for what an Agent does not have.
    expect(rows('research').map(row => row.id)).toEqual(['duty', 'can'])
    expect(rows('issue-triage').map(row => row.id)).toEqual(['duty', 'can'])
    expect(rows('research')[1]?.value).not.toContain('代码会话')
    const labels = new Set(agentTemplates().flatMap(item => templatePreviewRows(item).map(row => row.label)))
    expect([...labels].toSorted()).toEqual(['职责', '能做', '建议什么时候跑', '放手程度'].toSorted())
  })

  it('sends a dispatch mode at 创建 only when the template names one and the Agent may dispatch', () => {
    for (const item of agentTemplates()) {
      const body = helperRequest(standard, draftOf(item))
      if (item.dispatchMode) expect(body).toMatchObject({ canDispatchCode: true, dispatchPreferences: { mode: item.dispatchMode } })
      else expect(body).not.toHaveProperty('dispatchPreferences')
    }
    const chief = template('chief')
    // The rest of what applying fills in is what it filled in before.
    expect(templateFill(chief)).toMatchObject({
      avatar: { kind: 'face', ...chief.face },
      instructions: chief.instructions,
      canConsultLocal: true,
      canDispatchCode: true,
      canSearchWeb: true,
      canUseGitHub: true,
    })
    expect(templateFill(template('research'))).not.toHaveProperty('dispatchMode')
    // Code dispatch switched off after applying: the mode goes with it.
    expect(helperRequest(standard, { ...draftOf(chief), canDispatchCode: false })).not.toHaveProperty('dispatchPreferences')
    // A Harness that cannot dispatch, and an Agent on a work computer, carry no local grant and no mode.
    const external = { ...testHarness('codex', { kind: 'agent' }), agentContext: 'first-turn' as const }
    expect(helperRequest(external, draftOf(chief))).not.toHaveProperty('dispatchPreferences')
    const elsewhere = { hostId: 'a'.repeat(52), agentId: 'agt_remote' }
    expect(helperRequest(standard, draftOf(chief), elsewhere)).not.toHaveProperty('dispatchPreferences')
    // A blank Agent keeps the built-in default: no mode is sent.
    const { dispatchMode: _mode, ...blank } = draftOf(chief)
    expect(helperRequest(standard, blank)).not.toHaveProperty('dispatchPreferences')
  })
})

describe('template gallery', () => {
  function mount(selected?: string) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    // The gallery brings the preview into view on a tap; this DOM has no layout to scroll.
    Element.prototype.scrollIntoView = vi.fn()
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const onPick = vi.fn<(picked: AgentTemplate) => void>()
    const onClear = vi.fn<() => void>()
    act(() => {
      root.render(createElement(TemplateGalleryPanel, { templates: agentTemplates(), selected, disabled: false, onPick, onClear }))
    })
    const listed = () => [...container.querySelectorAll<HTMLButtonElement>('[data-template-id]')]
    const shown = () => listed().map(item => item.dataset.templateId)
    const tabStops = () => {
      const buttons = listed()
      return buttons.filter(item => item.tabIndex === 0).map(item => item.dataset.templateId)
    }
    const previewed = () => container.querySelector<HTMLElement>('[data-template-preview]')?.dataset.templatePreview
    const filterTo = (label: string) => {
      const pill = [...container.querySelectorAll<HTMLButtonElement>('.helper-tpl-filter button')].find(item => item.textContent === label)
      if (!pill) throw new Error(`no filter ${label}`)
      act(() => pill.click())
    }
    const item = (id: string) => {
      const found = container.querySelector<HTMLButtonElement>(`[data-template-id="${id}"]`)
      if (!found) throw new Error(`no template ${id}`)
      return found
    }
    return { container, root, onPick, onClear, shown, tabStops, previewed, filterTo, item }
  }

  it('filters by category and previews before anything is applied', () => {
    const gallery = mount()
    try {
      expect(gallery.shown()).toHaveLength(9)
      expect(gallery.previewed()).toBe('chief')
      const pills = [...gallery.container.querySelectorAll('.helper-tpl-filter button')]
      expect(pills.map(pill => pill.textContent)).toEqual(['全部', '写代码', '盯流程', '信息'])
      expect(pills.map(pill => pill.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'false'])

      gallery.filterTo('盯流程')
      expect(gallery.shown()).toEqual(['ci-watch', 'issue-triage', 'release-follow'])
      // The previewed template left the list: the first one of the category takes its place.
      expect(gallery.previewed()).toBe('ci-watch')

      // Choosing a row only previews it.
      act(() => gallery.item('release-follow').click())
      expect(gallery.previewed()).toBe('release-follow')
      expect(gallery.onPick).not.toHaveBeenCalled()
      const rows = [...gallery.container.querySelectorAll<HTMLElement>('[data-row]')]
      expect(rows.map(row => row.dataset.row)).toEqual(['duty', 'can', 'level'])
      expect(rows.map(row => row.querySelector('dt')?.textContent)).toEqual(['职责', '能做', '放手程度'])
      expect(rows[2]?.querySelector('dd')?.textContent).toContain('先给我看')
      expect(gallery.container.querySelector('.helper-tpl-instructions')?.textContent).toBe(template('release-follow').instructions)

      // One primary action, and it is what applies the template.
      const primary = [...gallery.container.querySelectorAll<HTMLButtonElement>('button[data-template-use]')]
      expect(primary).toHaveLength(1)
      expect(primary[0]?.textContent).toBe('用这个模板')
      act(() => primary[0]?.click())
      expect(gallery.onPick).toHaveBeenCalledTimes(1)
      expect(gallery.onPick.mock.calls[0]?.[0].id).toBe('release-follow')
    } finally {
      act(() => gallery.root.unmount())
    }
  })

  it('is one tab stop that the arrow keys move, and offers 改用空白 on the applied template', () => {
    const gallery = mount('pr-review')
    try {
      expect(gallery.previewed()).toBe('pr-review')
      expect(gallery.item('pr-review').getAttribute('aria-pressed')).toBe('true')
      expect(gallery.tabStops()).toEqual(['pr-review'])
      // The applied template is not offered again; clearing it is a quiet action.
      expect(gallery.container.querySelector('button[data-template-use]')).toBeNull()

      act(() => {
        gallery.item('pr-review').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(gallery.previewed()).toBe('ci-watch')
      expect(gallery.tabStops()).toEqual(['ci-watch'])
      act(() => {
        gallery.item('ci-watch').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
      })
      expect(gallery.previewed()).toBe('oncall-handoff')
      // Past the end there is nowhere to go.
      act(() => {
        gallery.item('oncall-handoff').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(gallery.previewed()).toBe('oncall-handoff')
      expect(gallery.onPick).not.toHaveBeenCalled()
      expect(gallery.onClear).not.toHaveBeenCalled()
    } finally {
      act(() => gallery.root.unmount())
    }
  })
})
