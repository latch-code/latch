import { describe, expect, it } from 'vitest'
import { testHarness } from '@latch-code/testkit'
import { helperRequest, templateFill } from '../src/agents/HelperCreate.tsx'
import { agentTemplates, findAgentTemplate, type AgentTemplate } from '../src/agents/templates.ts'

// Apart from the gallery's own test (which needs a page): the test kit reads its fixtures from disk, so this one runs in Node.
const template = (id: string) => {
  const found = findAgentTemplate(id)
  if (!found) throw new Error(`no template ${id}`)
  return found
}
const standard = { ...testHarness('standard', { kind: 'builtin' }), agentContext: 'private' as const, skills: 'native' as const }
const draftOf = (item: AgentTemplate) => ({ harnessId: 'standard', name: item.name, description: item.description, ...templateFill(item) })

describe('creating from a role template', () => {
  it('sends a dispatch mode at 创建 only when the template names one and the Agent may dispatch', () => {
    for (const item of agentTemplates()) {
      const body = helperRequest(standard, draftOf(item))
      expect(body.avatar).toEqual({ kind: 'matrix', ...item.face, icon: item.icon, tone: 'tint' })
      if (item.dispatchMode) expect(body).toMatchObject({ canDispatchCode: true, dispatchPreferences: { mode: item.dispatchMode } })
      else expect(body).not.toHaveProperty('dispatchPreferences')
    }
    const chief = template('chief')
    // Color distinguishes templates, while the glyph, role and powers still come from the same selection.
    expect(templateFill(chief)).toMatchObject({
      avatar: { kind: 'matrix', ...chief.face, icon: chief.icon, tone: 'tint' },
      instructions: chief.instructions,
      canConsultLocal: true,
      canDispatchCode: true,
      canSearchWeb: true,
      canUseGitHub: true,
    })
    expect(templateFill(template('research'))).not.toHaveProperty('dispatchMode')
    // An ability a template does not name stays off: the Agent gets what the preview listed and no more.
    for (const item of agentTemplates()) {
      const filled = templateFill(item)
      expect({ code: filled.canDispatchCode, web: filled.canSearchWeb, github: filled.canUseGitHub }).toEqual({
        code: item.capabilities.canDispatchCode === true,
        web: item.capabilities.canSearchWeb === true,
        github: item.capabilities.canUseGitHub === true,
      })
    }
    const research = helperRequest(standard, draftOf(template('research')))
    // What stays off is said: a request with no switch at all would get the ones a new Agent starts with.
    expect(research).toMatchObject({ canSearchWeb: true, canDispatchCode: false, canUseGitHub: false })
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
