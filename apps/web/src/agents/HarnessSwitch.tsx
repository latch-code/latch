import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { escapeSecurityText, type CustomAgent, type HarnessInfo, type HostCatalog } from '@latch-code/protocol'
import { Button, Checkbox, ValuePicker } from '@latch-code/ui'
import { HarnessTile } from '../components/BrandTile.tsx'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { prefetchOnDraft } from '../composer/harnessCatalogue.tsx'
import { harnessName, sharedStoreAccounts } from '../composerChoice.ts'
import { unknownChecked } from '../core/attend.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { isActive } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentDefaults } from './AgentDefaults.tsx'
import { personalChat } from './chat.ts'
import { supportsDelegation } from './helpers.ts'
import { agentHarnesses, delegationMode, type AgentDraft } from './model.ts'
import type { ExecutionWrites } from './useExecutionWrites.ts'

const COPY = defineCopy(
  {
    runner: '运行方式',
    harness: 'Harness',
    title: (name: string) => `切换至 ${name}`,
    context: '对话记录留在这里。下一条消息会带上已脱敏的近期对话，可在发送前清空上下文。',
    kept: '当前对话的记录会保留，之后的消息不带入之前的内容。',
    identity: '这位 Agent 的指令、记忆和支持的技能会交给新的 Harness。',
    external: '外部程序以你的电脑账户运行，Latch 不提供系统沙箱隔离。',
    unasked: '这个 Harness 不一定先询问你再执行操作。',
    unavailable: '此运行方式已不可用，请重新选择。',
    paused: (count: number, names: string) => `超出后台运行等级上限，${formatNumber(count)} 个定时任务将暂停（${names}）。`,
    schedules: (count: number, names: string) => `${formatNumber(count)} 个已开启的定时任务将改用新的运行方式（${names}）。`,
    unavailableActions: (names: string) => `暂时不能使用${names}。`,
    dispatch: '派活',
    consult: '主动咨询',
    skills: '技能',
    restrict: '内置工具的限制不会应用于外部程序。',
    noTextOnly: '这个 Harness 无法限制为纯文字回复，默认关闭接单。',
    retain: '仍允许按自身权限接单',
    busy: '当前对话还在执行或需要你处理，结束后再切换。',
    blocked: '请先处理排队消息或核对上次的执行结果。',
    cancel: '取消',
    confirm: '确认切换',
    waiting: '正在切换…',
    saveFirst: '请先保存或放弃当前修改。',
    join: '、',
  },
  {
    runner: 'Runs with',
    harness: 'Harness',
    title: (name: string) => `Switch to ${name}`,
    context: 'Your messages stay here. Recent redacted messages go with your next message unless you clear context first.',
    kept: 'Messages stay here. Earlier messages won’t be included in the new context.',
    identity: 'The new Harness will receive this Agent’s instructions, memories and supported skills.',
    external: 'This external program runs under your computer account without an operating system sandbox.',
    unasked: 'This Harness may act without asking you first.',
    unavailable: 'This Harness is no longer available. Choose another one.',
    paused: (count: number, names: string) =>
      `${plural(count, { one: '{n} schedule', other: '{n} schedules' })} will pause because the Harness exceeds the background limit (${names}).`,
    schedules: (count: number, names: string) =>
      `${plural(count, { one: '{n} active schedule', other: '{n} active schedules' })} will use the new Harness (${names}).`,
    unavailableActions: (names: string) => `Temporarily unavailable — ${names}.`,
    dispatch: 'dispatching work',
    consult: 'outgoing consultations',
    skills: 'skills',
    restrict: 'Restrictions on built-in tools don’t apply to external programs.',
    noTextOnly: 'This Harness cannot enforce text-only replies. Incoming consultations will be off by default.',
    retain: 'Keep accepting tasks with this Agent’s permissions',
    busy: 'Finish the current task or handle pending approvals before switching.',
    blocked: 'Review queued messages or check the result of the last run first.',
    cancel: 'Cancel',
    confirm: 'Confirm switch',
    waiting: 'Switching…',
    saveFirst: 'Save or discard pending edits first.',
    join: ', ',
  },
)

/** Shared stores keep the existing session and remain in the model picker. */
export function switchTargets(catalog: HostCatalog, draft: AgentDraft) {
  const current = catalog.harnesses.find(h => h.id === draft.harnessId)
  const shared = sharedStoreAccounts(catalog, current, draft.defaultProjectId ?? 'default')
  return agentHarnesses(catalog).filter(h => h.id !== draft.harnessId && !shared.some(a => a.id === h.id))
}

export function switchDraft(base: AgentDraft, target: HarnessInfo): AgentDraft {
  const { model: _model, engineOptions: _options, ...kept } = base
  return { ...kept, harnessId: target.id, mode: delegationMode(target, base.mode) }
}

export interface ExecutionControl {
  shell: ShellState
  writes: ExecutionWrites
  onSaved: (agent: CustomAgent) => void
}

interface SwitchProps extends ComponentProps<typeof AgentDefaults>, ExecutionControl {
  owner: string
  revision: number
  changed: boolean
  syncing: boolean
  /** While a Harness is being chosen its own model and permission are shown here, so the saved ones step aside. */
  onChoosing?: (choosing: boolean) => void
  children: ReactNode
}

export function HarnessSwitch({
  owner,
  revision,
  shell,
  writes,
  changed,
  syncing,
  onSaved,
  onChoosing,
  children,
  ...defaults
}: SwitchProps) {
  const { catalog, draft, disabled, access, onRead } = defaults
  const current = catalog.harnesses.find(h => h.id === draft.harnessId)
  const targets = switchTargets(catalog, draft)
  // Only the preview expires on a new revision. Keep the live model picker mounted across its ordinary auto-saves.
  const [staged, setStaged] = useState<{ revision: number; draft: AgentDraft }>()
  const selection = staged?.revision === revision ? staged.draft : undefined
  const setSelection = (next: AgentDraft | undefined) => setStaged(next ? { revision, draft: next } : undefined)
  const choosing = selection !== undefined
  useEffect(() => {
    if (!choosing) return
    onChoosing?.(true)
    return () => onChoosing?.(false)
  }, [choosing, onChoosing])
  const [retain, setRetain] = useState(false)
  const root = useRef<HTMLDListElement>(null)
  const target = targets.find(h => h.id === selection?.harnessId)
  const shown = target ?? current
  const name = target && escapeSecurityText(harnessName(target))
  const chat = personalChat(shell.snapshot, owner)
  const task = chat?.state === 'ready' ? shell.snapshot.tasks.find(t => t.id === chat.sessionId) : undefined
  const queued = task && shell.current?.summary.id === task.id && shell.current.queue?.length
  const unknown =
    task
    && (shell.configFeedback.get(task.id)?.kind === 'unknown'
      || ((task.runEnd?.unknownResultCount ?? task.runEnd?.unknownResults?.length ?? 0) > 0 && !unknownChecked(task)))
  const busy =
    chat?.state === 'starting'
    || shell.delegation.isBusy(owner)
    || (task && (isActive(task.status) || shell.configBusy?.has(task.id) || shell.submission.isTargetBusy(`session:${task.id}`)))
  const reason = busy ? COPY.busy : queued || unknown ? COPY.blocked : changed ? COPY.saveFirst : undefined
  const enabled = shell.snapshot.automations?.filter(item => item.customAgentId === owner && item.enabled) ?? []
  const scheduleNames = enabled
    .slice(0, 2)
    .map(item => escapeSecurityText(item.name))
    .join(COPY.join)
  const pauses = target && catalog.unattendedMaxLevel && target.level > catalog.unattendedMaxLevel
  const noDelegation = target && selection && !supportsDelegation(selection.mode, target.id, target.skills)
  const unsupported = [
    noDelegation && draft.canDispatchCode && COPY.dispatch,
    noDelegation && draft.consultation && draft.consultation !== 'off' && COPY.consult,
    !target?.skills && (draft.skills.length || draft.ownSkills?.length) && COPY.skills,
  ].filter(Boolean)
  const resetReceive = draft.useOwnPermissionsForConsultations && target && target.id !== 'standard' && !target.textOnlyConsultations
  const locked = disabled || syncing || writes.storageBlocked
  const choose = (id: string) => {
    const next = targets.find(h => h.id === id)
    setSelection(next ? switchDraft(draft, next) : undefined)
    setRetain(false)
    writes.clear()
    if (next) prefetchOnDraft(shell.api, next, access, onRead)
  }
  const cancel = () => {
    choose(draft.harnessId)
    root.current?.querySelector<HTMLButtonElement>('dd button')?.focus()
  }
  const confirm = async () => {
    if (!selection || !target || reason || locked) return
    const saved = await writes.submit({
      baseRevision: revision,
      switchHarness: true,
      harnessId: target.id,
      mode: selection.mode,
      model: selection.model ?? null,
      engineOptions: selection.engineOptions ?? null,
      ...(resetReceive && retain ? { useOwnPermissionsForConsultations: true } : {}),
    })
    if (saved) onSaved(saved)
  }
  return (
    <>
      <dl ref={root} className="agent-facts is-controls">
        <dt>{COPY.harness}</dt>
        <dd>
          <ValuePicker
            label={COPY.runner}
            value={selection?.harnessId ?? draft.harnessId}
            placeholder={selection?.harnessId ?? draft.harnessId}
            leading={shown && <HarnessTile harness={shown} size={16} />}
            options={[...(current ? [current] : []), ...targets].map(h => ({
              value: h.id,
              label: escapeSecurityText(harnessName(h)),
              media: <HarnessTile harness={h} size={20} />,
            }))}
            disabled={locked || changed}
            disabledReason={changed ? COPY.saveFirst : undefined}
            searchable={targets.length > 6}
            onValueChange={choose}
          />
          {!selection && children}
        </dd>
        {selection ? (
          target && (
            <AgentDefaults {...defaults} key={selection.harnessId} staging draft={selection} disabled={locked} onDraft={setSelection} />
          )
        ) : (
          <AgentDefaults {...defaults} part="model" />
        )}
      </dl>
      {selection && (
        <section className="agent-harness-switch" aria-label={name ? COPY.title(name) : COPY.unavailable} data-secure="">
          <strong>{name ? COPY.title(name) : COPY.unavailable}</strong>
          {target && (
            <>
              <ul>
                <li>{COPY.identity}</li>
                {(chat?.state === 'ready' || !!chat?.history?.length) && (
                  <li>{chat?.state === 'empty' && !chat.carryContextFrom ? COPY.kept : COPY.context}</li>
                )}
                {enabled.length > 0 && (
                  <li className={pauses ? 'collab-warn' : undefined}>
                    {pauses ? COPY.paused(enabled.length, scheduleNames) : COPY.schedules(enabled.length, scheduleNames)}
                  </li>
                )}
                {unsupported.length > 0 && <li>{COPY.unavailableActions(unsupported.join(COPY.join))}</li>}
                {target.level === 'L3' && draft.tools && <li>{COPY.restrict}</li>}
                {target.level === 'L3' && <li>{COPY.external}</li>}
                {target.permission?.approvals === 'none' && <li className="collab-warn">{COPY.unasked}</li>}
                {resetReceive && <li>{COPY.noTextOnly}</li>}
              </ul>
              {resetReceive && (
                <Checkbox checked={retain} disabled={locked} label={COPY.retain} onChange={e => setRetain(e.target.checked)} />
              )}
              {reason && (
                <p role="status" className="collab-warn">
                  {reason}
                </p>
              )}
            </>
          )}
          <div className="agent-form-actions">
            <Button size="sm" disabled={writes.saving || writes.held} onClick={cancel}>
              {COPY.cancel}
            </Button>
            <Button size="sm" variant="primary" disabled={locked || !target || !!reason} onClick={() => void confirm()}>
              {writes.saving ? COPY.waiting : COPY.confirm}
            </Button>
          </div>
        </section>
      )}
      <InlineConfirm active={writes.saving} rank={2} reveal />
    </>
  )
}
