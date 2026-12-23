import { useEffect, useState } from 'react'
import type { DispatchCatalog, DispatchPreferences } from '@latch-code/protocol'
import { Button, ChoiceList, Collapse, FoldHeader, Hint, InlineNotice, Loading } from '@latch-code/ui'
import { DispatchPick, DispatchProfileFields, isDispatchProfileValid } from '../composer/DispatchProfileFields.tsx'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { DISPATCH_LEVELS, LEVEL_COPY, type DispatchLevel } from './dispatchLevels.ts'
import { TermText } from './Term.tsx'
import { currentAgentDataAuthority, registerAgentDataCache } from './useAgentData.ts'

const COPY = defineCopy(
  {
    more: '派发默认配置',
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
    more: 'Dispatch defaults',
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

const dispatchCatalogCache = new Map<string, DispatchCatalog>()
registerAgentDataCache(() => {
  dispatchCatalogCache.clear()
})

/** A permission change can narrow the options even while the Agent settings stay open. */
export function useDispatchOptions(enabled: boolean, { device, scopes }: DeviceAccess) {
  const api = useApi()
  const [attempt, setAttempt] = useState(0)
  const authority = currentAgentDataAuthority()
  const scopeKey = enabled ? api.scope + JSON.stringify([authority, device?.id, device?.dataScope, [...scopes].toSorted()]) : undefined
  const key = scopeKey ? `${attempt}:${scopeKey}` : undefined
  const cached = scopeKey ? dispatchCatalogCache.get(scopeKey) : undefined
  const [read, setRead] = useState<{ key: string; catalog: DispatchCatalog | null } | undefined>(() =>
    key && cached ? { key, catalog: cached } : undefined,
  )
  useEffect(() => {
    if (!key || !scopeKey) {
      setRead(undefined)
      return undefined
    }
    const hit = dispatchCatalogCache.get(scopeKey)
    if (hit && attempt === 0) {
      setRead(prev => (prev?.key === key && prev.catalog === hit ? prev : { key, catalog: hit }))
    }
    const controller = new AbortController()
    void api<DispatchCatalog>('agent-dispatch/options', { signal: controller.signal }).then(
      catalog => {
        if (controller.signal.aborted) return
        if (currentAgentDataAuthority()) dispatchCatalogCache.set(scopeKey, catalog)
        setRead({ key, catalog })
      },
      () => {
        if (!controller.signal.aborted) setRead({ key, catalog: null })
      },
    )
    return () => controller.abort()
  }, [api, key, scopeKey, attempt])
  const resolved = read && read.key === key ? read.catalog : cached
  return { catalog: resolved, retry: () => setAttempt(value => value + 1) }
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
  const [moreOpen, setMoreOpen] = useState(false)
  const showMore = moreOpen || Boolean(invalid || catalog === null)
  const moreSummary = [
    profile ? COPY.profiles.custom : undefined,
    value.worktree === true ? COPY.trees.new : value.worktree === false ? COPY.trees.current : undefined,
    value.returnScope && value.returnScope !== 'summary-and-evidence' ? COPY.scopes[value.returnScope] : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
  const notes = [
    profile?.permission === 'rule' && COPY.rule,
    profile && COPY.team,
    value.worktree === undefined ? COPY.automatic : value.worktree === false && COPY.current,
  ].filter(Boolean)
  const detailsText = `${LEVEL_COPY.levels[value.mode].more} ${LEVEL_COPY.press} ${LEVEL_COPY.verified}`
  return (
    <div className="agent-dispatch-settings">
      {/* The radiogroup carries the name; the visible label is only its caption. */}
      <fieldset className="agent-dispatch-level" disabled={disabled}>
        <div className="agent-dispatch-head">
          <span className="ui-field-label" aria-hidden="true">
            {LEVEL_COPY.group}
          </span>
          <Hint label={LEVEL_COPY.details}>{detailsText}</Hint>
        </div>
        <ChoiceList<DispatchLevel>
          label={LEVEL_COPY.group}
          value={value.mode}
          options={DISPATCH_LEVELS.map(level => ({
            value: level,
            title: LEVEL_COPY.levels[level].title,
            ...(level === value.mode ? { description: LEVEL_COPY.levels[level].description } : {}),
            risk: level === 'defaults',
          }))}
          onValueChange={mode => onChange({ ...value, mode })}
        />
      </fieldset>
      <div className="agent-dispatch-more">
        <FoldHeader
          open={showMore}
          onOpenChange={setMoreOpen}
          meta={!showMore && moreSummary ? <span aria-hidden="true">{moreSummary}</span> : undefined}>
          {COPY.more}
        </FoldHeader>
        <Collapse open={showMore} onReveal={() => setMoreOpen(true)}>
          <div className="agent-dispatch-more-body">
            <div className="dispatch-profile-fields agent-dispatch-picks">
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
            {notes.length > 0 && (
              <div className="ui-field-hint">
                <TermText text={notes.join(' ')} terms={HINT_TERMS} />
              </div>
            )}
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
        </Collapse>
      </div>
    </div>
  )
}
