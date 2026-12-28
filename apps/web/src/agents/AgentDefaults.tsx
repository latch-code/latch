import { agentSwitchMode, LADDER_MODE, type HostCatalog } from '@latch-code/protocol'
import { Button } from '@latch-code/ui'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { PermissionChip } from '../composer/PermissionChip.tsx'
import { draftPermission, draftRead } from '../composer/permission.ts'
import { readOnSelect, readsOnPermission, useReading } from '../composer/harnessCatalogue.tsx'
import { draftConfig, withLadderMode, type ComposerChoice } from '../composerChoice.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { agentDefaultChoice, usesHostModels, withAgentDefaultChoice, type AgentDraft } from './model.ts'
import { defineCopy } from '../core/i18n.ts'
import { useApi } from '../core/hostScope.tsx'

const COPY = defineCopy(
  {
    model: '模型',
    beforeActing: '对话权限',
    confirmingWrite: '正在确认修改结果',
    resetDefaults: '恢复默认模型和权限',
    defaultHarness: '用 Harness 默认',
  },
  {
    model: 'Model',
    beforeActing: 'Chat permission',
    confirmingWrite: 'Confirming the change',
    resetDefaults: 'Restore default model and permissions',
    defaultHarness: 'Use Harness default',
  },
)

/**
 * The same controls as a new Code session, saved as defaults and synced to an idle active chat on save. 设置 draws the two
 * halves in the groups they belong to (`part`): the model with 运行方式, the chat permission with 权限. A Harness being
 * chosen shows both together, since they are confirmed together.
 */
export function AgentDefaults({
  catalog,
  draft,
  access,
  disabled,
  onDraft,
  onRead,
  onManage,
  staging = false,
  part,
}: {
  catalog: HostCatalog
  draft: AgentDraft
  access: DeviceAccess
  disabled: boolean
  staging?: boolean
  part?: 'model' | 'permission'
  onDraft(draft: AgentDraft): void
  onRead?: () => void | Promise<void>
  onManage?: (providerId?: string) => void
}) {
  const api = useApi()
  const harness = catalog.harnesses.find(item => item.id === draft.harnessId)
  const choice = agentDefaultChoice(catalog, draft)
  const reading = useReading(harness)
  // Display the Host's safe default without adding a synthetic choice to the PATCH or exposing a spurious reset.
  const fallback = staging && harness ? agentSwitchMode(harness) : undefined
  const modeId = harness?.catalogue?.options.find(item => item.category === 'mode')?.id ?? LADDER_MODE
  const picks =
    fallback && !choice.config?.[modeId] && !choice.config?.[LADDER_MODE] ? { ...choice.config, [modeId]: fallback } : choice.config
  const permission = draftPermission(
    harness,
    draft.mode,
    withLadderMode(harness, draftConfig(harness, picks)?.config, picks),
    draftRead(harness, access, reading),
    access.scopes,
  )
  const update = (patch: Partial<ComposerChoice>) => {
    if (!disabled) onDraft(withAgentDefaultChoice(catalog, draft, patch))
  }
  return (
    <>
      {part !== 'permission' && (
        <>
          <dt>{COPY.model}</dt>
          <dd>
            <DraftModelControl
              withLevel
              chooseAccount={staging ? false : 'shared'}
              catalog={catalog}
              choice={choice}
              onChoice={update}
              access={access}
              disabled={disabled}
              onRead={onRead}
              onManageModels={onManage}
            />
          </dd>
        </>
      )}
      {part !== 'model' && (
        <>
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
                  if (open && !disabled && readsOnPermission(api, harness, access)) readOnSelect(api, harness, onRead)
                }}
              />
            )}
          </dd>
        </>
      )}
      {part !== 'permission' && (draft.model || draft.engineOptions) && (
        <>
          <dt aria-hidden="true" />
          <dd>
            <Button
              variant="ghost"
              size="xs"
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
