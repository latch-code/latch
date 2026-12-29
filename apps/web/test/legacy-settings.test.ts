import { createElement } from 'react'
import { testHarness } from '@latch-code/testkit'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AppSnapshot, HostCatalog, TaskDetail } from '@latch-code/protocol'
import { Transcript } from '../src/components/Transcript.tsx'
import { ApiError, pageApi } from '../src/core/api.ts'
import { deviceAccess } from '../src/core/permissions.ts'
import { isMissingTask, missingMeansDeleted } from '../src/core/useHarness.ts'
import { SetupCard } from '../src/newSession/NewSession.tsx'
import { sessionMenuSections } from '../src/sessionMenu.ts'
import { SettingsPage, settingsSections } from '../src/settings/SettingsPage.tsx'
import { harnessName, startBlock } from '../src/composerChoice.ts'

const noop = () => {}
const catalog: HostCatalog = {
  harnesses: [testHarness('standard', { kind: 'builtin', label: 'Standard' })],
  providers: [],
  workspaces: [{ id: 'default', name: 'app', path: '/work/app' }],
  defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
}
/**
 * An owner on a Host that predates the catalog (and its provider, agent, workspace and session APIs) and
 * device confirmation (its snapshot has no `host`, and the device still carries the old owner role).
 */
const legacy = {
  instanceId: 'host',
  device: { id: 'd', name: 'Mac', role: 'owner', createdAt: '', lastSeenAt: '', revoked: false },
  tasks: [],
  approvals: [],
  demo: false,
  hostName: 'host',
  execution: { ready: false, providerId: 'openai-compatible', modelConfigurationRequired: true },
} as unknown as AppSnapshot

describe('older Host without a catalog', () => {
  it('offers only settings the Host can serve', () => {
    const sectionsOf = (snapshot: AppSnapshot) => settingsSections(snapshot, deviceAccess(snapshot, null, pageApi))
    // The device page needs the newer device API, and model services the catalog, so both are hidden on such a Host.
    expect(sectionsOf(legacy)).toEqual(['general', 'appearance', 'plugins', 'shortcuts', 'about'])
    expect(sectionsOf({ ...legacy, catalog })).toEqual([
      'general',
      'appearance',
      'providers',
      'engines',
      'workspaces',
      'plugins',
      'shortcuts',
      'about',
    ])
    const html = renderToStaticMarkup(
      createElement(SettingsPage, { snapshot: legacy, section: 'general', onClose: noop, onSection: noop, onChanged: noop }),
    )
    expect(html).not.toContain('settings-tab-engines')
  })

  it('says model services cannot be set up here instead of offering a page the Host cannot serve', () => {
    const block = startBlock(legacy, { harnessId: 'standard', mode: 'agent' } as never)
    expect(block).toMatchObject({ kind: 'model-required', settable: false })
    if (block?.kind !== 'model-required') throw new Error('expected the model service block')
    const html = renderToStaticMarkup(createElement(SetupCard, { block, owner: true, onSetup: noop }))
    expect(html).toContain('较旧')
    expect(html).not.toContain('<button')
  })

  it('keeps session actions to export', () => {
    const task = { harnessId: 'standard', id: 's', title: 't', status: 'idle' as const, updatedAt: '' }
    const actions = { rename: noop, pin: noop, archive: noop, export: noop, remove: noop }
    expect(sessionMenuSections(task, actions, 'legacy').flatMap(section => section.items.map(item => item.id))).toEqual(['export'])
    expect(sessionMenuSections(task, actions, 'run').flatMap(section => section.items.map(item => item.id))).toEqual([
      'rename',
      'pin',
      'export',
      'archive',
      'delete',
    ])
  })
})

describe('selection that the Host no longer has', () => {
  it('is recognized from the task-not-found answer, not from connection failures', () => {
    expect(isMissingTask(new ApiError(404, 'task-not-found', '找不到该任务'))).toBe(true)
    expect(isMissingTask(new ApiError(404, 'not-found', '接口不存在'))).toBe(false)
    expect(isMissingTask(new ApiError(503, 'unavailable', '暂不可用'))).toBe(false)
    expect(isMissingTask(new TypeError('Failed to fetch'))).toBe(false)
  })
  it('counts as deleted only when the same listing was whole, never while a Harness is off or remounting', () => {
    expect(missingMeansDeleted({ tasksComplete: true })).toBe(true)
    expect(missingMeansDeleted({})).toBe(false)
  })
})

describe('history from a Host that records no times', () => {
  it('renders without times, durations, separators or a thinking timer, and its footer keeps the tokens', () => {
    const detail: TaskDetail = {
      summary: { harnessId: 'standard', id: 's', title: 't', status: 'idle', updatedAt: '' },
      messages: [
        { id: 'u', role: 'user', text: '一' },
        { id: 'a', role: 'assistant', text: '答', reasoning: '想', usage: { inputTokens: 1200, outputTokens: 30 } },
        { id: 'tool:1', role: 'tool', text: 'ok', toolName: 'run', state: 'completed', tool: { kind: 'execute' } },
        { id: 'b', role: 'assistant', text: '好' },
      ],
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    const html = renderToStaticMarkup(createElement(Transcript, { detail, approvals: [], harnessName: 'Latch' }))
    expect(html).not.toContain('<time')
    expect(html).not.toContain('time-separator')
    expect(html).not.toContain('用时')
    expect(html).not.toContain('思考了')
    expect(html).not.toContain('process-time')
    expect(html).toContain('思考过程')
    expect(html).toContain('>输入 1.2k<span class="turn-fact-unit"> tokens</span></span>')
    expect(html).toContain('>输出 30<span class="turn-fact-unit"> tokens</span></span>')
  })
})
