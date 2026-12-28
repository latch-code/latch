import { useContext, useState } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { Button, CodeGlyph, InlineNotice, Menu, SegmentedControl, SelectButton, SwitchRow, UI_COPY } from '@latch-code/ui'
import { useViewport } from '../breakpoints.ts'
import { CustomizationActionsContext } from '../core/customization.ts'
import { DICTATION_LANGUAGES, DICTATION_SETTINGS_COPY, dictationMicrophoneNote, type DictationLanguage } from '../core/dictation.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, type LocalePreference } from '../core/i18n.ts'
import { deviceAccess } from '../core/permissions.ts'
import { computerLabel } from '../core/securityCopy.ts'
import { currentShell } from '../core/shell.ts'
import { keepAwakeLine, loginItemNote, useShellLifecycle } from '../core/shellLifecycle.ts'
import { backdropLevel, setPreference, usePreferences, type FollowUpDefault, type SendKey } from '../preferences.ts'
import { SettingsFold, SettingsGroup, SettingsRow } from './common.tsx'
import { SETTINGS_COPY } from './settings.copy.ts'
import { NotificationSettings } from './NotificationSettings.tsx'
import { PushChannelsSection } from './PushChannelsSection.tsx'
import { chooseEditor, useEditors } from '../components/OpenInEditor.tsx'
import { PromptTemplatesSettings } from './PromptTemplatesSettings.tsx'
import { CustomizationSettings } from './CustomizationSettings.tsx'
import {
  AccentTiles,
  BackdropStyleTiles,
  BackdropTiles,
  DensityTiles,
  FloatingMaterialChoice,
  MotionChoice,
  PaletteTiles,
  ThemeTiles,
} from './AppearanceTiles.tsx'
import { CliSettings } from './CliSettings.tsx'
import { requestOnboarding } from '../onboarding/gate.ts'

const COPY = defineCopy(
  {
    appearance: '主题',
    backdrop: '背景效果',
    density: '密度',
    motion: '动效',
    rail: '桌面保留左侧快捷导航',
    look: '材质、背景与动效',
    language: '界面语言',
    system: '跟随系统',
    chinese: '简体中文',
    english: 'English',
    send: '发送消息',
    followUp: '运行中默认发送方式',
    queue: '排队',
    sendNow: '立即发送',
    enter: '⏎ 发送',
    commandEnter: '⌘⏎ 发送',
    controlEnter: 'Ctrl ⏎ 发送',
    autoOpen: '新文档生成后自动打开',
    name: '名称',
    editor: '编辑器',
    editorFailed: '没有保存编辑器，请重试',
    login: '登录时打开 Latch',
    awake: '有任务时保持 Mac 唤醒',
    onboarding: '首次引导',
    reopen: '重新查看引导',
  },
  {
    appearance: 'Theme',
    backdrop: 'Background effects',
    density: 'Density',
    motion: 'Motion',
    rail: 'Keep the navigation rail on desktop',
    look: 'Material, background and motion',
    language: 'Display language',
    system: 'System',
    chinese: '简体中文',
    english: 'English',
    send: 'Send message',
    followUp: 'Default action during a turn',
    queue: 'Queue',
    sendNow: 'Send now',
    enter: '⏎ Send',
    commandEnter: '⌘⏎ Send',
    controlEnter: 'Ctrl ⏎ Send',
    autoOpen: 'Open new documents automatically',
    name: 'Name',
    editor: 'Editor',
    editorFailed: 'Could not save the editor. Try again.',
    login: 'Open Latch at login',
    awake: 'Keep Mac awake during tasks',
    onboarding: 'First-run guide',
    reopen: 'View guide again',
  },
)

/**
 * The computer's name and, in the Latch app on it, how it starts and stays awake. The group is titled 「这台 Mac」 there
 * and with the computer's name on other devices. Opening at login needs a packaged app, so the row is left out while the
 * shell reports it unavailable (a development run, another platform) and comes back with an installer. Main owns the
 * state; the page asks.
 */
function ThisMac({ hostName, local }: { hostName: string; local: boolean }) {
  const api = useApi()
  const lifecycle = useShellLifecycle()
  const [busy, setBusy] = useState<'login' | 'awake' | null>(null)
  const [error, setError] = useState('')
  const act = async (kind: 'login' | 'awake', action: () => Promise<string>) => {
    setBusy(kind)
    setError('')
    setError(await action())
    setBusy(null)
  }
  const view = lifecycle.view
  const editors = useEditors()
  const chosenEditor = editors?.editors.find(editor => editor.id === editors.chosen)
  return (
    <SettingsGroup title={computerLabel(local, hostName)} anchor="computer">
      <SettingsRow title={COPY.name} trailing={<span className="settings-row-value">{hostName || computerLabel(true)}</span>} />
      {local && editors && editors.editors.length > 0 && (
        <SettingsRow
          title={COPY.editor}
          trailing={
            <Menu
              label={COPY.editor}
              align="end"
              selection
              sections={[
                {
                  id: 'editors',
                  items: editors.editors.map(editor => ({
                    id: editor.id,
                    label: editor.name,
                    checked: editor.id === editors.chosen,
                    onSelect: () => {
                      setError('')
                      void chooseEditor(api, editor.id).then(next => {
                        if (next?.chosen !== editor.id) setError(COPY.editorFailed)
                      })
                    },
                  })),
                },
              ]}
              trigger={menu => (
                <SelectButton {...menu} icon={CodeGlyph}>
                  {chosenEditor?.name ?? UI_COPY.unselected}
                </SelectButton>
              )}
            />
          }
        />
      )}
      {view?.loginItem.available && (
        <SwitchRow
          className="settings-row"
          title={COPY.login}
          description={loginItemNote(view.loginItem) || undefined}
          checked={view.loginItem.enabled}
          disabled={busy !== null}
          onCheckedChange={enabled => {
            void act('login', () => lifecycle.setLoginItem(enabled))
          }}
        />
      )}
      {view && (
        <SwitchRow
          className="settings-row"
          title={COPY.awake}
          description={keepAwakeLine(view.keepAwake) || undefined}
          checked={view.keepAwake.enabled}
          disabled={busy !== null}
          onCheckedChange={enabled => {
            void act('awake', () => lifecycle.setKeepAwake(enabled))
          }}
        />
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {local && <CliSettings />}
    </SettingsGroup>
  )
}

export function GeneralSettings({ snapshot, admin, onChanged }: { snapshot: AppSnapshot; admin: boolean; onChanged: () => void }) {
  const api = useApi()
  const access = deviceAccess(snapshot, currentShell(), api)
  const preferences = usePreferences()
  const phone = useViewport() === 'phone'
  const writer = useContext(CustomizationActionsContext)
  // Touch screens always send with the button, and phones never open a document by themselves: nothing to choose there.
  const usage = !phone
  return (
    <>
      {/* The page's name is the group's: only where it is kept says anything. */}
      <SettingsGroup meta={SETTINGS_COPY.onlyHere}>
        <SettingsRow
          title={COPY.language}
          trailing={
            <SegmentedControl<LocalePreference>
              className="display-language"
              label={COPY.language}
              value={preferences.locale}
              options={[
                { value: 'system', label: COPY.system },
                { value: 'zh-CN', label: COPY.chinese },
                { value: 'en', label: COPY.english },
              ]}
              onValueChange={value => {
                setPreference('locale', value)
              }}
            />
          }
        />
        {usage && (
          <SettingsRow
            title={COPY.send}
            trailing={
              <SegmentedControl<SendKey>
                label={COPY.send}
                value={preferences.sendKey}
                options={[
                  { value: 'enter', label: COPY.enter },
                  { value: 'mod-enter', label: /Mac|iPhone|iPad/.test(navigator.platform) ? COPY.commandEnter : COPY.controlEnter },
                ]}
                onValueChange={value => {
                  setPreference('sendKey', value)
                }}
              />
            }
          />
        )}
        <SettingsRow
          title={DICTATION_SETTINGS_COPY.language}
          tip={dictationMicrophoneNote()}
          trailing={
            <SegmentedControl<DictationLanguage>
              label={DICTATION_SETTINGS_COPY.language}
              value={preferences.dictationLanguage}
              options={DICTATION_LANGUAGES.map(value => ({ value, label: DICTATION_SETTINGS_COPY.languages[value] }))}
              onValueChange={value => setPreference('dictationLanguage', value)}
            />
          }
        />
        <SettingsRow
          title={COPY.followUp}
          trailing={
            <SegmentedControl<FollowUpDefault>
              label={COPY.followUp}
              value={preferences.followUpDefault}
              options={[
                { value: 'steer', label: COPY.sendNow },
                { value: 'queue', label: COPY.queue },
              ]}
              onValueChange={value => setPreference('followUpDefault', value)}
            />
          }
        />
        {usage && snapshot.catalog?.features?.filePreview && (
          <SwitchRow
            className="settings-row"
            title={COPY.autoOpen}
            checked={preferences.autoOpenDocuments}
            onCheckedChange={enabled => setPreference('autoOpenDocuments', enabled)}
          />
        )}
        {admin && (
          <SettingsRow
            title={COPY.onboarding}
            trailing={
              <Button size="sm" onClick={requestOnboarding}>
                {COPY.reopen}
              </Button>
            }
          />
        )}
      </SettingsGroup>
      <NotificationSettings deviceId={snapshot.device.id} />
      <PushChannelsSection
        enabled={admin && access.local}
        appleKey={admin && access.local && snapshot.device.listener === 'unix' && access.scopes.has('secrets')}
      />
      <ThisMac hostName={snapshot.hostName} local={access.local} />
      {admin && snapshot.catalog?.features?.promptTemplates && <PromptTemplatesSettings snapshot={snapshot} onChanged={onChanged} />}
    </>
  )
}

/** 设置 › 外观: local appearance preferences and the Host's shared customisation. */
export function AppearanceSettings({ snapshot, admin, onChanged }: { snapshot: AppSnapshot; admin: boolean; onChanged: () => void }) {
  const preferences = usePreferences()
  const phone = useViewport() === 'phone'
  const writer = useContext(CustomizationActionsContext)
  return (
    <>
      <SettingsGroup title={COPY.appearance} anchor="theme" meta={SETTINGS_COPY.onlyHere} bare>
        <ThemeTiles
          value={preferences.theme}
          onValueChange={value => {
            setPreference('theme', value)
          }}
        />
        {!phone && (
          <SwitchRow
            className="settings-row"
            title={COPY.rail}
            checked={!preferences.classicNavigation}
            onCheckedChange={enabled => setPreference('classicNavigation', !enabled)}
          />
        )}
        <PaletteTiles value={preferences.palette} onValueChange={value => setPreference('palette', value)} />
        <AccentTiles value={preferences.accent} onValueChange={value => setPreference('accent', value)} />
        <div className="layout-choice-head">{COPY.density}</div>
        <DensityTiles
          value={preferences.density}
          onValueChange={value => {
            setPreference('density', value)
          }}
        />
        {/* What is changed less often stays folded, named by what it holds. */}
        <SettingsFold label={COPY.look} anchor="look">
          <FloatingMaterialChoice value={preferences.floatingMaterial} onValueChange={value => setPreference('floatingMaterial', value)} />
          <div className="layout-choice-head">{COPY.backdrop}</div>
          <BackdropStyleTiles
            value={preferences.backdropStyle}
            onValueChange={value => {
              setPreference('backdropStyle', value)
            }}
          />
          <BackdropTiles
            kind={preferences.backdropStyle}
            value={backdropLevel(preferences, phone)}
            onValueChange={value => {
              setPreference('backdrop', value)
            }}
          />
          <div className="layout-choice-head">{COPY.motion}</div>
          <MotionChoice
            value={preferences.motion}
            onValueChange={value => {
              setPreference('motion', value)
            }}
          />
        </SettingsFold>
      </SettingsGroup>
      {snapshot.catalog?.features?.customization && (admin || writer.pending) && (
        <CustomizationSettings admin={admin} writer={writer} onChanged={onChanged} />
      )}
    </>
  )
}
