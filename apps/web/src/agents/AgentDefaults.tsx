import type { HostCatalog } from '@latch-code/protocol'
import { Button } from '@latch-code/ui'
import { DraftModelControl, SessionModelControl } from '../composer/ModelPanel.tsx'
import { ConfigFeedback } from '../composer/ThinkingControl.tsx'
import { PermissionChip } from '../composer/PermissionChip.tsx'
import { draftPermission, draftRead, permissionView } from '../composer/permission.ts'
import { readOnSelect, readsOnPermission, useReading } from '../composer/harnessCatalogue.tsx'
import { draftConfig, sessionAccounts, withLadderMode, type ComposerChoice } from '../composerChoice.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { isPersonalChat, topicOwner } from './chat.ts'
import { agentDefaultChoice, usesHostModels, withAgentDefaultChoice, type AgentDraft } from './model.ts'
import { defineCopy } from '../core/i18n.ts'
import { reachesHost, unreachableWords } from './connection.ts'

const COPY = defineCopy(
  {
    model: '模型',
    beforeActing: '新聊天的权限',
    confirmingWrite: '正在确认修改结果',
    resetDefaults: '恢复默认模型和权限',
    defaultHarness: '用 Harness 默认',
    viewOnly: '这台设备只能查看',
    afterTurn: '这一轮结束后可用',
    accountIdle: '会话空闲后才能换账号',
    confirmingOptions: '正在确认会话选项',
    currentChat: '当前聊天',
  },
  {
    model: 'Model',
    beforeActing: 'Permission for new chats',
    confirmingWrite: 'Confirming the change',
    resetDefaults: 'Restore default model and permissions',
    defaultHarness: 'Use Harness default',
    viewOnly: 'This device is read only',
    afterTurn: 'Available after this turn',
    accountIdle: 'Change accounts once the session is idle',
    confirmingOptions: 'Confirming session options',
    currentChat: 'Current chat',
  },
)

/** The same controls as a new Code session, saved as defaults without writing to any existing topic. */
export function AgentDefaults({
  catalog,
  draft,
  access,
  disabled,
  onDraft,
  onRead,
  onManage,
}: {
  catalog: HostCatalog
  draft: AgentDraft
  access: DeviceAccess
  disabled: boolean
  onDraft(draft: AgentDraft): void
  onRead?: () => void | Promise<void>
  onManage?: () => void
}) {
  const harness = catalog.harnesses.find(item => item.id === draft.harnessId)
  const choice = agentDefaultChoice(catalog, draft)
  const reading = useReading(harness)
  const permission = draftPermission(
    harness,
    draft.mode,
    withLadderMode(harness, draftConfig(harness, choice.config)?.config, choice.config),
    draftRead(harness, access, reading),
    access.scopes,
  )
  const update = (patch: Partial<ComposerChoice>) => {
    if (!disabled) onDraft(withAgentDefaultChoice(catalog, draft, patch))
  }
  return (
    <>
      <dt>{COPY.model}</dt>
      <dd>
        <DraftModelControl
          withLevel
          catalog={catalog}
          choice={choice}
          onChoice={update}
          access={access}
          disabled={disabled}
          onRead={onRead}
          onManageModels={onManage}
        />
      </dd>
      <dt>{COPY.beforeActing}</dt>
      <dd>
        {permission && (
          <PermissionChip
            view={
              disabled
                ? { ...permission, rows: permission.rows?.map(row => ({ ...row, disabledReason: COPY.confirmingWrite })) }
                : permission
            }
            onChoose={(option, value) =>
              update({ config: usesHostModels(harness) ? { [option.id]: value } : { ...choice.config, [option.id]: value } })
            }
            onOpenChange={open => {
              if (open && !disabled && readsOnPermission(harness, access)) readOnSelect(harness, onRead)
            }}
          />
        )}
      </dd>
      {(draft.model || draft.engineOptions) && (
        <>
          <dt aria-hidden="true" />
          <dd>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => {
                const { model: _model, engineOptions: _options, ...rest } = draft
                onDraft(rest)
              }}>
              {usesHostModels(harness) ? COPY.resetDefaults : COPY.defaultHarness}
            </Button>
          </dd>
        </>
      )}
    </>
  )
}

/** Live options for the currently bound Harness, with the same receipts as Code. */
export function CurrentAgentOptions({ shell, owner }: { shell: ShellState; owner: string }) {
  const { current, catalog, harnessInfo, access } = shell
  if (!current || !catalog || !harnessInfo || topicOwner(current.summary) !== owner || !isPersonalChat(shell.snapshot, current.summary))
    return null
  const id = current.summary.id
  const busy = shell.configBusy.get(id) ?? null
  const feedback = shell.configFeedback.get(id)
  const config = current.config ?? []
  if (!config.length && !feedback) return null
  const locked = !access.scopes.has('run')
    ? COPY.viewOnly
    : !reachesHost(shell.connection)
      ? unreachableWords(shell.connection, shell.snapshot.hostName)
      : shell.active
        ? COPY.afterTurn
        : busy
          ? COPY.confirmingOptions
          : undefined
  const permission = permissionView({
    harness: harnessInfo,
    mode: current.summary.mode,
    permission: current.permission,
    config,
    access,
    ...(locked ? { locked } : {}),
  })
  const options = {
    catalog,
    harness: harnessInfo,
    model: shell.effectiveModel,
    current: shell.currentModel,
    config,
    busy,
    ...(feedback ? { feedback } : {}),
    ...(locked ? { locked } : {}),
    onModel: (model: ShellState['effectiveModel']) => shell.submission.setOverride(id, model),
    onConfig: shell.setConfig,
    onRefresh: shell.refreshConfig,
  }
  const hostModels = usesHostModels(harnessInfo)
  const running = shell.runningInfo ?? harnessInfo
  // One chat for good: only an account that keeps the same session records can take it over with nothing lost.
  const accounts = sessionAccounts(catalog, harnessInfo, running).filter(
    account => account.id === running.id || (account.sessionStore !== undefined && account.sessionStore === running.sessionStore),
  )
  return (
    <section className="agent-form-section" aria-label={COPY.currentChat}>
      <header>
        <h3>{COPY.currentChat}</h3>
      </header>
      {config.length > 0 && (
        <div className="agent-current-options">
          {!hostModels && (
            <SessionModelControl
              {...options}
              harness={running}
              withLevel
              reported={current.summary.model}
              route={current.summary.modelRoute}
              accounts={accounts.length > 1 ? accounts : []}
              onAccount={(account, configId, value) => shell.setConfig(configId, value, { account })}
              accountBlocked={shell.active ? COPY.accountIdle : undefined}
            />
          )}
          {permission?.option && (
            <PermissionChip
              view={permission}
              onChoose={(option, value) => {
                void shell.setConfig(option.id, value)
              }}
            />
          )}
        </div>
      )}
      {feedback && <ConfigFeedback feedback={feedback} onRefresh={shell.refreshConfig} />}
    </section>
  )
}
