import { useEffect, useState } from 'react'
import type { DispatchCatalog, DispatchPreferences } from '@latch-code/protocol'
import { Button, InlineNotice, Loading } from '@latch-code/ui'
import { DispatchPick, DispatchProfileFields, isDispatchProfileValid } from '../composer/DispatchProfileFields.tsx'
import { api } from '../core/api.ts'
import { defineCopy } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { TermText } from './Term.tsx'

const COPY = defineCopy(
  {
    mode: '派发确认',
    modes: { smart: '智能确认', always: '每次确认', defaults: '使用默认配置' },
    details: {
      smart: '首次派发、更换项目或配置时先确认。同项目、同配置的独立工作树任务可一起执行。团队分工或同时咨询其他 Agent 时仍需确认。',
      always: '每次派发前都由你确认，可以修改或取消。',
      defaults: '单项任务和同项目、同配置的多项独立工作树任务可直接派发。其他组合、团队分工、扩大权限或配置不可用时仍需确认。',
    },
    execution: '执行配置',
    profiles: { code: '跟随 Code 默认', custom: '自定义' },
    worktree: '工作树',
    trees: { auto: '自动', new: '新建工作树', current: '当前文件夹' },
    returns: '自动交回',
    scopes: { 'summary-and-evidence': '摘要与证据', summary: '仅摘要', none: '不交回' },
    automatic: '自动模式会为支持工作树的已保存项目新建工作树。',
    current: '任务可能直接修改当前文件夹里的文件。',
    rule: '允许常规编辑时，每次派发都要确认。确认后，项目内的常规编辑可直接执行。',
    team: '团队沿用编制中的执行配置。',
    loading: '正在读取执行配置',
    unavailable: '无法读取执行配置。请重试或选择跟随 Code 默认。',
    invalid: '已选的配置不可用，请重新选择。',
    retry: '重试',
  },
  {
    mode: 'Confirm dispatch',
    modes: { smart: 'Smart', always: 'Every time', defaults: 'Use defaults' },
    details: {
      smart:
        'Confirm the first dispatch and changes to the project or settings. Tasks with the same project and settings can run together in separate worktrees. Teams and plans with consultations still require review.',
      always: 'Review, change or cancel each dispatch before it starts.',
      defaults:
        'Single tasks and tasks with the same project and settings in separate worktrees can start directly. Other combinations, teams, broader permissions and unavailable settings still require review.',
    },
    execution: 'Execution settings',
    profiles: { code: 'Use Code defaults', custom: 'Customize' },
    worktree: 'Worktree',
    trees: { auto: 'Automatic', new: 'New worktree', current: 'Current folder' },
    returns: 'Return to chat',
    scopes: { 'summary-and-evidence': 'Summary and evidence', summary: 'Summary only', none: 'No return' },
    automatic: 'Automatic creates a worktree in saved projects that support it.',
    current: 'The task may edit files in the current folder directly.',
    rule: 'Allowing routine edits requires confirmation on every dispatch. After confirmation, routine project edits can run directly.',
    team: 'Teams use the execution settings in their preset.',
    loading: 'Loading execution settings',
    unavailable: 'Couldn’t load execution settings. Retry or use Code defaults.',
    invalid: 'A selected setting is unavailable. Choose again.',
    retry: 'Retry',
  },
)

/** The hint explains 工作树 where it first names it; a field's label stays plain words. */
const HINT_TERMS = ['worktree'] as const

/** A permission change can narrow the options even while the Agent settings stay open. */
export function useDispatchOptions(enabled: boolean, { device, scopes }: DeviceAccess) {
  const [attempt, setAttempt] = useState(0)
  const key = enabled ? JSON.stringify([attempt, device?.id, device?.dataScope, [...scopes].toSorted()]) : undefined
  const [read, setRead] = useState<{ key: string; catalog: DispatchCatalog | null }>()
  useEffect(() => {
    if (!key) {
      setRead(undefined)
      return undefined
    }
    const controller = new AbortController()
    void api<DispatchCatalog>('agent-dispatch/options', { signal: controller.signal }).then(
      catalog => {
        if (!controller.signal.aborted) setRead({ key, catalog })
      },
      () => {
        if (!controller.signal.aborted) setRead({ key, catalog: null })
      },
    )
    return () => controller.abort()
  }, [key])
  return { catalog: read && read.key === key ? read.catalog : undefined, retry: () => setAttempt(value => value + 1) }
}

export function dispatchPreferenceProblem(catalog: DispatchCatalog | null | undefined, preferences: DispatchPreferences | undefined) {
  if (!preferences?.profile) return undefined
  if (!catalog) return catalog === null ? COPY.unavailable : COPY.loading
  return isDispatchProfileValid(catalog, preferences.profile) ? undefined : COPY.invalid
}

function Preference<T extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string
  options: Record<T, string>
  value: T
  disabled: boolean
  onChange: (value: T) => void
}) {
  const keys = Object.keys(options) as T[]
  return (
    <DispatchPick
      label={label}
      items={keys.map(id => ({ id, label: options[id] }))}
      disabled={disabled}
      value={value}
      onPick={id => {
        const chosen = keys.find(key => key === id)
        if (chosen) onChange(chosen)
      }}
    />
  )
}

export function DispatchPreferencesSetting({
  value = { mode: 'smart' },
  options,
  disabled,
  onChange,
}: {
  value: DispatchPreferences | undefined
  options: ReturnType<typeof useDispatchOptions>
  disabled: boolean
  onChange: (value: DispatchPreferences) => void
}) {
  const { catalog, retry } = options
  const { profile, ...rest } = value
  const invalid = catalog && dispatchPreferenceProblem(catalog, value)
  const lead = profile?.permission === 'rule' ? COPY.rule : COPY.details[value.mode]
  const tree = value.worktree === undefined ? COPY.automatic : value.worktree === false ? COPY.current : ''
  return (
    <div className="agent-dispatch-settings">
      <div className="dispatch-profile-fields">
        <Preference
          label={COPY.mode}
          options={COPY.modes}
          value={value.mode}
          disabled={disabled}
          onChange={mode => onChange({ ...value, mode })}
        />
        <Preference
          label={COPY.execution}
          options={COPY.profiles}
          value={profile ? 'custom' : 'code'}
          disabled={disabled || (!catalog && !profile)}
          onChange={choice => {
            if (choice === 'code') onChange(rest)
            else if (catalog) onChange({ ...rest, profile: { harnessId: catalog.defaultHarnessId } })
          }}
        />
        <Preference
          label={COPY.worktree}
          options={COPY.trees}
          value={value.worktree === undefined ? 'auto' : value.worktree ? 'new' : 'current'}
          disabled={disabled}
          onChange={choice => {
            const { worktree: _tree, ...next } = value
            onChange(choice === 'auto' ? next : { ...next, worktree: choice === 'new' })
          }}
        />
        <Preference
          label={COPY.returns}
          options={COPY.scopes}
          value={value.returnScope ?? 'summary-and-evidence'}
          disabled={disabled}
          onChange={returnScope => onChange({ ...value, returnScope })}
        />
      </div>
      {profile && catalog && (
        <DispatchProfileFields
          catalog={catalog}
          profile={profile}
          disabled={disabled}
          onChange={next => onChange({ ...rest, profile: next })}
        />
      )}
      <div className="ui-field-hint">
        <TermText text={`${lead} ${profile ? COPY.team : ''} ${tree}`} terms={HINT_TERMS} />
      </div>
      {catalog === undefined && profile && <Loading label={COPY.loading} />}
      {(catalog === null || invalid) && (
        <InlineNotice
          tone="warn"
          action={
            <Button size="xs" variant="outline" disabled={disabled} onClick={retry}>
              {COPY.retry}
            </Button>
          }>
          {invalid || COPY.unavailable}
        </InlineNotice>
      )}
    </div>
  )
}
