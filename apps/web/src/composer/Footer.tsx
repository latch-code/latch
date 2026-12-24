import type { SessionConfigOption } from '@latch-code/protocol'
import { IconButton, Popover, SwitchRow, ValuePicker, MoreGlyph } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { agentConfigValues } from './modelReasoning.ts'

const COPY = defineCopy(
  {
    more: '更多选项',
    collaboration: '协作模式',
    plan: '规划',
    normal: '默认',
    planHelp: '先澄清需求并制定计划。文件和命令权限保持不变。',
  },
  {
    more: 'More options',
    collaboration: 'Collaboration mode',
    plan: 'Plan',
    normal: 'Default',
    planHelp: 'Clarify the request and propose a plan. File and command permissions stay the same.',
  },
)

/** What the engine lets a session change besides its model, thinking and mode. */
function OptionRows({
  options,
  disabled,
  onChoose,
}: {
  options: readonly SessionConfigOption[]
  disabled: boolean
  onChoose: (option: SessionConfigOption, value: string) => void
}) {
  return (
    <>
      {options.map(option =>
        option.kind === 'boolean' ? (
          <SwitchRow
            key={option.id}
            className="composer-more-line"
            title={escapeHiddenCharacters(option.name)}
            description={option.description ? escapeHiddenCharacters(option.description) : undefined}
            checked={option.currentValue === 'true'}
            disabled={disabled}
            onCheckedChange={next => {
              onChoose(option, next ? 'true' : 'false')
            }}
          />
        ) : (
          <ValuePicker
            key={option.id}
            variant="row"
            label={escapeHiddenCharacters(option.name)}
            hint={option.description ? escapeHiddenCharacters(option.description) : undefined}
            value={option.currentValue}
            options={agentConfigValues(option).map(item => ({
              value: item.value,
              label: escapeHiddenCharacters(item.name),
              ...(item.description ? { description: escapeHiddenCharacters(item.description) } : {}),
              ...(item.unavailable ? { disabledReason: escapeHiddenCharacters(item.unavailable) } : {}),
            }))}
            disabled={disabled}
            onValueChange={value => {
              onChoose(option, value)
            }}
          />
        ),
      )}
    </>
  )
}

/** 「⋯」: only when there is something in it. */
export function MoreMenu({
  options = [],
  disabled = false,
  onOption,
}: {
  options?: readonly SessionConfigOption[]
  disabled?: boolean
  onOption: (option: SessionConfigOption, value: string) => void
}) {
  if (options.length === 0) return null
  const option = options[0]
  if (options.length === 1 && option.category === 'collaboration')
    return (
      <ValuePicker
        size="xs"
        menuChevron
        label={COPY.collaboration}
        value={option.currentValue}
        hint={COPY.planHelp}
        disabled={disabled}
        options={agentConfigValues(option).map(item => ({
          value: item.value,
          label: item.value === 'plan' ? COPY.plan : item.value === 'default' ? COPY.normal : escapeHiddenCharacters(item.name),
          ...(item.value === 'plan' ? { description: COPY.planHelp } : {}),
        }))}
        onValueChange={value => onOption(option, value)}
      />
    )
  return (
    <span className="composer-more">
      <Popover
        label={COPY.more}
        size="sm"
        side="top"
        align="end"
        trigger={props => <IconButton {...props} size="sm" icon={MoreGlyph} label={COPY.more} />}>
        <div className="composer-more-body">
          <OptionRows options={options} disabled={disabled} onChoose={onOption} />
        </div>
      </Popover>
    </span>
  )
}
