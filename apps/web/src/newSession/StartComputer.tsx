import { useState } from 'react'
import { LaptopGlyph, StatusWord, Tooltip, ValuePicker } from '@latch-code/ui'
import type { ComputerSummary } from '@latch-code/protocol'
import { computerState, startComputers, useComputers } from '../core/computers.ts'
import { defineCopy } from '../core/i18n.ts'
import { computerLabel, describeFailure } from '../core/securityCopy.ts'
import { shellComputers } from '../core/shell.ts'

const COPY = defineCopy({ computer: '电脑', failed: '未切换' }, { computer: 'Computer', failed: 'Not switched' })

/** Main names this Mac 「这台 Mac」 until its Host reports a name (apps/desktop/src/computers.cjs). */
const UNNAMED_LOCAL = '这台 Mac'

/** One computer as a choice with how it stands; 这台 Mac has its real name on hover. */
export function startComputerOption(computer: ComputerSummary) {
  const state = computerState(computer).text
  if (computer.local)
    return {
      value: computer.hostId,
      label: computerLabel(true),
      description: state,
      ...(computer.name && computer.name !== UNNAMED_LOCAL && computer.name !== computerLabel(true) ? { hint: computer.name } : {}),
    }
  // A computer that does not answer is disabled, and its reason line already says how it stands.
  return {
    value: computer.hostId,
    label: computer.name,
    ...(computer.state === 'online' ? { description: state } : { disabledReason: state }),
  }
}

/**
 * 电脑 on the start screen, before 项目, once the desktop app holds more than one computer. This window's own computer is
 * the value; choosing another brings that computer's window forward on its own start screen, where its projects,
 * Harnesses and models are read from it. Nothing typed here goes along: each window keeps its own draft. A switch
 * that fails says so beside the control, its reason on hover, until the list is opened again.
 */
export function StartComputer({ hostId, disabled = false }: { hostId: string | undefined; disabled?: boolean }) {
  const view = useComputers()
  const api = shellComputers()
  const [failed, setFailed] = useState('')
  const computers = startComputers(view)
  if (!api?.start || !hostId || computers.length === 0) return null
  const fail = (code: string) => {
    setFailed(code || 'computer-switch-failed')
  }
  return (
    <span className="start-computer" data-start-computer="">
      <ValuePicker<string>
        label={COPY.computer}
        size="xs"
        width="md"
        align="start"
        leading={LaptopGlyph}
        value={hostId}
        disabled={disabled}
        valueText={computers.find(computer => computer.hostId === hostId)?.local ? computerLabel(true) : undefined}
        options={computers.map(startComputerOption)}
        onOpenChange={open => {
          if (open) setFailed('')
        }}
        onValueChange={next => {
          if (next === hostId) return
          setFailed('')
          void api.start?.(next).then(
            result => {
              if (!result.ok) fail(result.error)
            },
            () => {
              fail('computer-switch-failed')
            },
          )
        }}
      />
      {failed && (
        <Tooltip content={describeFailure(0, failed, { fallback: describeFailure(0, 'computer-switch-failed') })}>
          <StatusWord tone="failed" role="alert" tabIndex={0} data-start-computer-failed="">
            {COPY.failed}
          </StatusWord>
        </Tooltip>
      )}
    </span>
  )
}
