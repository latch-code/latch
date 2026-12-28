import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceAccess } from '../src/core/permissions.ts'
import { DEVICES_COPY, ENROLLMENT_COPY, NATIVE_LINK_COPY } from '../src/core/securityCopy.ts'
import {
  AGENT_PRESETS,
  PROVIDER_PRESETS,
  type AgentPreset,
  type AgentSettings,
  type AppSnapshot,
  type HarnessInfo,
} from '@latch-code/protocol'
import { AboutSettings } from '../src/settings/AboutSettings.tsx'
import {
  AccountGroupRow,
  AgentPage,
  AgentRow,
  INSTALLABLE_SHOWN,
  engineGroups,
  installableShown,
  missingText,
  settingsEngines,
} from '../src/settings/AgentsSettings.tsx'
import { licenseKind } from '../src/core/harnessPresetCopy.ts'
import { PresetGrid, protocolChoices, ProviderAddForm } from '../src/settings/ProvidersSettings.tsx'
import { ProviderSetupPanel } from '../src/components/SetupPanels.tsx'
import { SERVICE_FORM } from '../src/core/providerSetup.ts'
import { SettingsGroup } from '../src/settings/common.tsx'
import { NotificationSwitches } from '../src/settings/NotificationSettings.tsx'
import { ProjectRow } from '../src/settings/WorkspacesSettings.tsx'

const noop = () => {}
/** What the markup says as text: a path cut in the middle is still one string here. */
const words = (html: string) => html.replace(/<[^>]+>/gu, '')
afterEach(() => {
  vi.unstubAllGlobals()
})
/** An adapter preset's detection: the adapter `found`, and the program it drives when `program` is given. */
const adapter = (found: boolean, program?: boolean) => ({
  command: 'codex-acp',
  detected: { found, ...(program === undefined ? {} : { agent: { command: 'codex', found: program } }) },
})

describe('about', () => {
  const snapshot = (presence: { status: 'available' | 'unavailable'; message?: string }) =>
    ({ version: '1', host: { hostId: 'h', presence, devMode: false } }) as unknown as AppSnapshot
  const render = (value: AppSnapshot) => renderToStaticMarkup(createElement(AboutSettings, { snapshot: value, access: { legacy: false } }))

  it('says when this Mac cannot confirm, and is quiet when it can', () => {
    expect(render(snapshot({ status: 'unavailable', message: '确认组件已变化' }))).toContain('确认组件已变化')
    expect(render(snapshot({ status: 'available' }))).not.toContain('暂时不能确认')
  })
})

describe('explanations', () => {
  it('puts what a group is about on its heading, reachable by the keyboard, and never on a line', () => {
    const group = (tip?: string) =>
      renderToStaticMarkup(createElement(SettingsGroup, { title: '请求头', children: null, ...(tip ? { tip } : {}) }))
    const html = group('值只存在这台 Mac 上')
    expect(html).toMatch(/<h3[^>]* tabindex="0"[^>]*>请求头<\/h3>/iu)
    expect(html).toContain('值只存在这台 Mac 上')
    expect(html).not.toContain('settings-caption')
    expect(group()).not.toMatch(/tabindex/iu)
  })

  it('says what each notification switch covers in its tooltip, with where a browser shows them', () => {
    const switches = (tooltip?: string) =>
      renderToStaticMarkup(
        createElement(NotificationSwitches, {
          value: { approval: true, completion: true, failure: true, title: false, sound: true },
          disabled: false,
          tooltip,
          onChange: noop,
        }),
      )
    expect(switches()).not.toContain('ui-switch-row-description')
    expect(switches()).toContain('审批、方案确认、提问与阻塞')
    expect(switches('标签页保持打开时有效')).toContain('审批、方案确认、提问与阻塞。标签页保持打开时有效')
  })
})

describe('engine rows', () => {
  const agent = (overrides: Partial<AgentSettings>) =>
    ({
      id: 'a',
      name: 'pi',
      presetId: 'pi',
      enabled: true,
      verified: true,
      command: 'pi',
      args: [],
      detected: { found: true },
      ...overrides,
    }) as AgentSettings
  const row = (value: AgentSettings, extra: { harness?: HarnessInfo; local?: boolean; accountBrand?: string } = {}) =>
    renderToStaticMarkup(
      createElement(AgentRow, {
        agent: value,
        preset: { id: 'pi', description: '预设的说明' } as AgentPreset,
        busy: false,
        onOpen: noop,
        onToggle: noop,
        onConfirm: noop,
        ...extra,
      }),
    )

  it('shows what an altered definition really runs, not the description of the preset it left', () => {
    expect(row(agent({}))).toContain('预设的说明')
    const altered = row(agent({ verified: false, command: '/tmp/other', args: ['--flag'] }))
    expect(altered).toContain('未验证的定义')
    expect(altered).toContain('/tmp/other --flag')
    expect(altered).not.toContain('预设的说明')
  })

  it('says nothing about a harness that works, and one word about one that does not', () => {
    expect(row(agent({}))).not.toContain('service-status')
    expect(words(row(agent({ enabled: false })))).toContain('已停用')
    const update = { current: '1.0.0', latest: '1.1.0' }
    expect(words(row(agent({ detected: { found: true, update } as AgentSettings['detected'] })))).toContain('有新版本')
  })

  it('names the plugin a definition was added from, by its ID once the plugin is gone', () => {
    const offered = { verified: false, presetId: undefined, command: 'vendor-acp' }
    const linked = row(agent({ ...offered, offer: { pluginId: 'vendor-tools', id: 'vendor', pluginName: 'Vendor tools' } }))
    expect(linked).toContain('Vendor tools')
    expect(linked).not.toContain('未验证的定义')
    expect(row(agent({ ...offered, offer: { pluginId: 'vendor-tools', id: 'vendor' } }))).toContain('vendor-tools')
  })

  it('shows the program a moved command now finds, with the confirmation on this Mac and a word elsewhere', () => {
    const moved = agent({ detected: { found: true, path: '/Users/me/.local/bin/pi' } })
    const harness = {
      id: 'a',
      status: 'unavailable',
      statusReason: 'moved',
      statusMessage: 'pi 的命令现在指向另一个程序',
      bound: { id: 'x', path: '/Users/me/.npm-global/bin/pi' },
    } as HarnessInfo
    const here = row(moved, { harness, local: true })
    expect(words(here)).toContain('/Users/me/.local/bin/pi')
    expect(here).not.toContain('.npm-global')
    expect(here).toContain('确认新程序')
    const elsewhere = row(moved, { harness })
    expect(elsewhere).toContain('需要确认')
    expect(elsewhere).not.toContain('确认新程序')
    // Any other reason it cannot start keeps its own word.
    expect(row(moved, { harness: { ...harness, statusReason: undefined }, local: true })).toContain('需要处理')
  })

  it('folds a long 可以安装 to a few rows behind 全部, and never folds away a single row', () => {
    const list = (count: number) => Array.from({ length: count }, (_, index) => index)
    expect(installableShown(list(INSTALLABLE_SHOWN + 1), false)).toEqual({ shown: list(INSTALLABLE_SHOWN + 1), hidden: 0 })
    expect(installableShown(list(10), false)).toEqual({ shown: list(INSTALLABLE_SHOWN), hidden: 10 - INSTALLABLE_SHOWN })
    expect(installableShown(list(10), true)).toEqual({ shown: list(10), hidden: 0 })
  })

  it('calls a preset open source only when its licence is exactly an open-source identifier', () => {
    const kinds = Object.fromEntries(AGENT_PRESETS.map(preset => [preset.id, licenseKind(preset.license)]))
    expect(kinds).toMatchObject({ codex: 'open', pi: 'open', qwen: 'open', goose: 'open', cursor: 'proprietary' })
    expect(kinds['claude-agent']).toBe('proprietary')
    // Release terms over open-source code are the vendor's terms, though the words name an open-source licence.
    expect(kinds.grok).toBe('proprietary')
    expect(licenseKind('Apache-2.0 适配器；Claude Code 专有')).toBe('proprietary')
  })

  it('keeps a definition whose program is missing out of 已安装', () => {
    const missing = agent({ id: 'b', detected: { found: false } })
    expect(engineGroups([agent({}), missing])).toEqual({ installed: [agent({})], missing: [missing] })
  })

  const codex = { ...AGENT_PRESETS.find(preset => preset.id === 'codex')!, detected: { found: true } }
  const work = agent({ id: 'work', name: 'Codex · 工作', presetId: codex.id, account: true })
  const personal = agent({ id: 'personal', name: 'Codex · 个人', presetId: codex.id, account: true, enabled: false })

  it('places one added account under its brand, with the default found on this Mac in the same group', () => {
    expect(settingsEngines([codex], [work])).toEqual({
      installed: [{ preset: codex, accounts: [work], foundDefault: true }],
      missing: [],
      found: [],
      installable: [],
    })
    expect(settingsEngines([codex], [work, personal])).toEqual({
      installed: [{ preset: codex, accounts: [work, personal], foundDefault: true }],
      missing: [],
      found: [],
      installable: [],
    })
  })

  it('includes the verified default once and keeps additional definitions on their own rows', () => {
    const other = agent({ id: 'other', name: 'Codex', presetId: codex.id, verified: false })
    const copy = agent({ id: 'codex-2', name: 'Codex 旧配置', presetId: codex.id })
    const savedDefault = agent({ id: codex.id, name: 'Codex', presetId: codex.id, detected: { found: false } })
    expect(settingsEngines([codex], [other, copy, work, savedDefault])).toEqual({
      installed: [other, copy, { preset: codex, accounts: [savedDefault, work], foundDefault: false }],
      missing: [],
      found: [],
      installable: [],
    })
    expect(settingsEngines([codex], [other, work]).installed).toEqual([other, { preset: codex, accounts: [work], foundDefault: false }])
  })

  it('keeps accounts together with a separate installation entry when none of their commands are found', () => {
    const missingCodex = { ...codex, detected: { found: false } }
    const missingWork = { ...work, detected: { found: false } }
    const missingPersonal = { ...personal, detected: { found: false } }
    expect(settingsEngines([missingCodex], [missingWork, missingPersonal])).toEqual({
      installed: [],
      missing: [{ preset: missingCodex, accounts: [missingWork, missingPersonal], foundDefault: false }],
      found: [],
      installable: [missingCodex],
    })
  })

  it('shortens account titles and keeps the full accessible name, switch and warning', () => {
    const html = row(personal, { accountBrand: 'Codex' })
    expect(html).toContain('>个人</span>')
    expect(html).toContain('aria-label="编辑 Codex · 个人"')
    expect(html).toContain('aria-label="启用 Codex · 个人"')
    expect(html).toContain('已停用')
    expect(html).not.toContain('预设的说明')
    expect(row(agent({ name: 'Codex' }), { accountBrand: 'Codex' })).toContain('>默认账号</span>')
    expect(row(agent({ name: '原来的名字' }), { accountBrand: 'Codex' })).toContain('>原来的名字</span>')
    expect(row(agent({ name: 'Codex · 自定名字' }), { accountBrand: 'Codex' })).toContain('aria-label="编辑 Codex · 自定名字"')
  })

  it('names the folder each account keeps under its brand, where this Mac’s page has it', () => {
    const second = agent({ name: 'Codex · 个人', account: true, accountPath: '/Users/me/.codex-second' })
    expect(words(row(second, { accountBrand: 'Codex' }))).toContain('/Users/me/.codex-second')
    expect(words(row(agent({ name: 'Codex', accountPath: '/Users/me/.codex' }), { accountBrand: 'Codex' }))).toContain('/Users/me/.codex')
    expect(row({ ...second, accountPath: undefined }, { accountBrand: 'Codex' })).not.toContain('settings-mono')
  })

  it('lists the default login first in a brand’s group, counted, with its folder and the program on the brand row', () => {
    const found = { ...codex, detected: { found: true, path: '/Users/me/bin/codex' }, accountPath: '/Users/me/.codex' }
    const html = renderToStaticMarkup(
      createElement(AccountGroupRow, {
        group: { preset: found, accounts: [work], foundDefault: true },
        expanded: true,
        onSetExpanded: noop,
        renderAccount: (account: AgentSettings) => createElement('span', { key: account.id }, account.name),
        onOpenDefault: noop,
      }),
    )
    expect(html).toContain('2 个账号')
    expect(words(html)).toContain('/Users/me/bin/codex')
    expect(html.indexOf('默认账号')).toBeGreaterThan(-1)
    expect(html.indexOf('默认账号')).toBeLessThan(html.indexOf('Codex · 工作'))
    expect(words(html)).toContain('/Users/me/.codex')
    expect(html).not.toContain('默认启动方式')
  })

  it('offers the preset’s install command on an agent’s page only while its command is missing', () => {
    const preset = AGENT_PRESETS.find(item => item.id === 'codex')!
    const page = (detected: AgentSettings['detected']) =>
      renderToStaticMarkup(
        createElement(AgentPage, {
          agent: agent({ id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', envKeys: [], detected }),
          preset,
          checking: false,
          probe: false,
          onRecheck: noop,
          onSaved: async () => {},
          onDeleted: noop,
          on: '这台 Mac 上',
          local: true,
        }),
      )

    const missingHtml = page({ found: false })
    expect(missingHtml).toContain('安装命令')
    expect(missingHtml).toContain(preset.install!)

    // Found: never offers `npm i -g …` as an install row, even when an update's own command is unknown.
    for (const detected of [
      { found: true, path: '/Users/me/.local/bin/codex' },
      { found: true, path: '/Users/me/.volta/bin/codex', update: { current: '0.171.0', latest: '0.172.0' } },
      {
        found: true,
        path: '/Users/me/.local/bin/codex',
        update: { current: '0.171.0', latest: '0.172.0', command: 'codex update' },
      },
    ] satisfies Array<AgentSettings['detected']>) {
      const html = page(detected)
      expect(html).not.toContain('安装命令')
      expect(html).toContain('项目主页')
    }
  })
})

describe('phone pairing', () => {
  const access = (local: boolean, admin = true): DeviceAccess => ({
    legacy: false,
    local,
    scopes: new Set(admin ? ['view', 'admin'] : ['view']),
    admin,
    device: null,
  })
  const FLAG = /(?:^|[\s「（(])--[a-z]/u

  it('never names a flag or a command in the words a person holding a phone reads', () => {
    for (const text of [
      NATIVE_LINK_COPY.scan,
      NATIVE_LINK_COPY.sameWifi(),
      DEVICES_COPY.pairElsewhere(),
      ENROLLMENT_COPY.invitationRequired,
    ]) {
      expect(text).not.toMatch(FLAG)
      expect(text).not.toContain('pnpm ')
    }
  })

  it('tells nothing of codes, countdowns, addresses, scopes or fingerprints on the page or in the sheet', () => {
    // 关于连接 is the one place that may name the relay.
    const { savedRelay: _relay, ...page } = DEVICES_COPY
    const words = JSON.stringify([
      page,
      NATIVE_LINK_COPY,
      // The sentences that name the computer are made when read.
      [NATIVE_LINK_COPY.sameWifi(), NATIVE_LINK_COPY.byCable(), NATIVE_LINK_COPY.drivesAgents()],
      [NATIVE_LINK_COPY.noNetwork(), NATIVE_LINK_COPY.networkHelp()],
      ENROLLMENT_COPY.waiting,
      ENROLLMENT_COPY.compare,
      ENROLLMENT_COPY.desktopFirst,
      ENROLLMENT_COPY.desktopSubmit,
    ])
    for (const word of ['六位', '核对码', '指纹', '剩余', '直连', '中继', '局域网', '证书', '权限', 'HTTPS'])
      expect(words).not.toContain(word)
  })
})

describe('agent settings', () => {
  it('says when only the adapter of an installed program is missing', () => {
    expect(missingText(adapter(true))).toBeUndefined()
    expect(missingText(adapter(false))).toBe('未找到命令 codex-acp')
    expect(missingText(adapter(true, false))).toBeUndefined()
    expect(missingText(adapter(false, true))).toBe('已安装 codex，还差让 Latch 连接它的适配器 codex-acp')
    expect(missingText(adapter(false, false))).toBe('未找到命令 codex-acp')
  })
})

describe('service protocols', () => {
  const preset = (id: string) => PROVIDER_PRESETS.find(item => item.id === id)

  it('starts an OpenAI service on Responses and still offers Chat Completions', () => {
    expect(protocolChoices(preset('openai'))).toEqual(['openai-responses', 'openai-compatible'])
  })

  it('offers every protocol to a custom service and none to choose for a single-protocol preset', () => {
    expect(protocolChoices(preset('custom'))).toEqual(['openai-compatible', 'openai-responses', 'anthropic'])
    expect(protocolChoices(undefined)).toEqual(['openai-compatible', 'openai-responses', 'anthropic'])
    expect(protocolChoices(preset('deepseek'))).toEqual(['openai-compatible'])
    expect(protocolChoices(preset('anthropic'))).toEqual(['anthropic'])
  })

  it('keeps a saved protocol its preset no longer lists, first, so the page never shows another', () => {
    expect(protocolChoices(preset('deepseek'), 'anthropic')).toEqual(['anthropic', 'openai-compatible'])
    expect(protocolChoices(preset('openai'), 'openai-compatible')).toEqual(['openai-responses', 'openai-compatible'])
  })
})

describe('the add-service form', () => {
  const preset = (id: string) => PROVIDER_PRESETS.find(item => item.id === id)!
  const data = { providers: [], presets: PROVIDER_PRESETS, confirmedAddresses: [] }
  const thisMac = { keys: true, confirm: true, offline: false }
  const visible = (html: string) => html.replace(/<[^>]+>/gu, '').trim()
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gsu)].map(match => visible(match[1]!))
  /** Each field's label: the first text in its `<label>`, before the hint or the options. */
  const labels = (html: string) => [...html.matchAll(/<label[^>]*>(?:<[^>]+>)*([^<]+)/gsu)].map(match => match[1]!.trim())
  /** The form as the settings dialog draws it (`compact` false) and as the in-place panels do. */
  const form = (id: string, compact: boolean, abilities = thisMac, computer?: string) =>
    renderToStaticMarkup(
      createElement(ProviderAddForm, {
        preset: preset(id),
        data,
        abilities,
        compact,
        ...(computer ? { computer } : {}),
        onConfirmed: noop,
        onSaved: noop,
        onCancel: noop,
      }),
    )

  it('ends both service grids with the same custom choice, and names the panel as the dialog', () => {
    const grid = buttons(renderToStaticMarkup(createElement(PresetGrid, { presets: PROVIDER_PRESETS, onPick: noop })))
    // The custom preset sits anywhere in the Host's list; the grid still ends with it.
    const shuffled = [preset('custom'), ...PROVIDER_PRESETS.filter(item => item.id !== 'custom')]
    const panelHtml = renderToStaticMarkup(
      createElement(ProviderSetupPanel, { access: { legacy: false, local: true, admin: true }, onSaved: noop }),
    )
    expect(grid.at(-1)).toBe(SERVICE_FORM.custom)
    expect(buttons(renderToStaticMarkup(createElement(PresetGrid, { presets: shuffled, onPick: noop }))).at(-1)).toBe(SERVICE_FORM.custom)
    expect(buttons(panelHtml).at(-1)).toBe(SERVICE_FORM.custom)
    expect(panelHtml).toContain(`<h3>${SERVICE_FORM.title}</h3>`)
    expect(SERVICE_FORM).toMatchObject({ title: '添加模型服务', custom: '自定义地址…' })
    expect(panelHtml).not.toContain('其他服务')
  })

  it('draws the same fields and save word in every frame', () => {
    for (const id of ['deepseek', 'custom']) expect(labels(form(id, true))).toEqual(labels(form(id, false)))
    expect(labels(form('deepseek', false))).toEqual(['地址', '密钥'])
    expect(labels(form('custom', false))).toEqual(['名称', '协议', '地址', '密钥'])
    // A known service's address saves its key directly; a local or custom address is confirmed with the save.
    expect(buttons(form('deepseek', true)).slice(-2)).toEqual(['取消', '保存'])
    expect(buttons(form('deepseek', false)).slice(-2)).toEqual(['取消', '保存'])
    expect(buttons(form('ollama', true)).slice(-2)).toEqual(['取消', '用 Touch ID 保存'])
    expect(buttons(form('ollama', false)).slice(-2)).toEqual(['取消', '用 Touch ID 保存'])
    expect(form('ollama', true) + form('deepseek', true)).not.toContain('保存并使用')
  })

  it('names the computer where another device types the key, and draws no key field there', () => {
    const remote = form('deepseek', false, { keys: false, confirm: false, offline: false }, 'Studio')
    expect(remote).toContain('保存后在 Studio 上填写密钥')
    expect(remote).not.toContain('type="password"')
    expect(labels(remote)).toEqual(['地址'])
  })
})

describe('workspace settings', () => {
  it('lists a workspace the Host disabled with its reason and keeps the remove action', () => {
    const reason = '该目录位于受保护目录（如 .git）内，不能作为项目'
    const html = renderToStaticMarkup(
      createElement(ProjectRow, {
        workspace: { id: 'w1', name: 'hooks', path: '/w/.git/hooks', unavailable: reason },
        owner: true,
        isDefault: false,
        folders: null,
        onRemove: noop,
      }),
    )
    expect(html).toContain('<span class="ui-status-word" data-tone="warn" data-lock="">不可用</span>')
    expect(html).toContain(`<span class="workspace-unavailable">${reason}</span>`)
    // Removing is in the project's ⋯ menu.
    expect(html).toContain('aria-label="hooks 的操作"')
    const usable = renderToStaticMarkup(
      createElement(ProjectRow, {
        workspace: { id: 'w2', name: 'app', path: '/w/app' },
        owner: false,
        isDefault: true,
        folders: null,
        onRemove: noop,
      }),
    )
    expect(usable).not.toMatch(/不可用|的操作/)
    expect(usable).toContain('默认')
  })
})
