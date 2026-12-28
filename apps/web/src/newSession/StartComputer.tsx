import { useState } from 'react'
import { LaptopGlyph, LiveDot, MenuFooterLink, StatusWord, Tooltip, ValuePicker } from '@latch-code/ui'
import { needsOwnWindow, type ComputerSummary } from '@latch-code/protocol'
import { computerState, startComputers, useComputers } from '../core/computers.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { defineCopy } from '../core/i18n.ts'
import { computerLabel, describeFailure } from '../core/securityCopy.ts'
import { currentShell, shellComputers } from '../core/shell.ts'

const COPY = defineCopy(
  {
    computer: '电脑',
    failed: '未切换',
    addComputer: '添加电脑…',
    draftKept: '草稿留在这里',
    draftKeptDetail: '这段草稿太长，没有带到那台电脑，完整的还在这个窗口里。',
  },
  {
    computer: 'Computer',
    failed: 'Not switched',
    addComputer: 'Add computer…',
    draftKept: 'Draft stayed here',
    draftKeptDetail: 'This draft is too long to carry to that computer. All of it is still in this window.',
  },
)

/** The most draft text another computer's window takes (`START_DRAFT_LIMIT` in apps/desktop/src/computers.cjs). */
export const START_DRAFT_LIMIT = 64_000

/** The draft to carry on a switch: all of it or none, since a cut draft would lose its end once this window clears it. */
export function carriedStartDraft(draftText: string | undefined): { carried?: string; kept: boolean } {
  if (draftText === undefined || draftText.trim().length === 0) return { kept: false }
  return draftText.length <= START_DRAFT_LIMIT ? { carried: draftText, kept: false } : { kept: true }
}

/** Main names this Mac 「这台 Mac」 until its Host reports a name (apps/desktop/src/computers.cjs). */
const UNNAMED_LOCAL = '这台 Mac'

/** One computer as a choice: the dot of a live connection, words only where it has none; 这台 Mac has its real name on hover. */
export function startComputerOption(computer: ComputerSummary) {
  const state = computerState(computer).text
  const online = computer.state === 'online'
  const media = <LiveDot live={online} {...(online ? { label: state } : {})} />
  if (computer.local)
    return {
      value: computer.hostId,
      label: computerLabel(true),
      media,
      ...(online ? {} : { description: state }),
      ...(computer.name && computer.name !== UNNAMED_LOCAL && computer.name !== computerLabel(true) ? { hint: computer.name } : {}),
    }
  // A computer that does not answer is disabled, and its reason line already says how it stands.
  return { value: computer.hostId, label: computer.name, media, ...(online ? {} : { disabledReason: state }) }
}

/**
 * 电脑 on the start screen, before 项目, where there is a choice: in this Mac's window with a second computer (and
 * 添加电脑… at the foot of the list), and in another computer's own window while this Mac can be chosen. With one computer
 * the way to add another is the computer menu's and settings'. Choosing another goes to that computer's start screen,
 * carrying plain-text `draftText` across (attachments live on this Host and stay behind).
 */
export function StartComputer({
  hostId,
  disabled = false,
  draftText,
  onSelectInline,
  onTransferredDraft,
  onAddComputer,
}: {
  hostId: string | undefined
  disabled?: boolean
  draftText?: string | undefined
  /** Switches the active computer purely as a data change inside Mac's single shell, preserving the entire draft. */
  onSelectInline?: ((nextHostId: string) => void) | undefined
  onTransferredDraft?: (() => void) | undefined
  onAddComputer?: (() => void) | undefined
}) {
  const view = useComputers()
  const registry = useHostRegistry()
  const api = shellComputers()
  const [failed, setFailed] = useState('')
  const [draftKept, setDraftKept] = useState(false)
  const [switching, setSwitching] = useState(false)
  const canAdd = Boolean(api?.add && onAddComputer)
  const computers = startComputers(view, { current: hostId, canAdd, ownWindow: currentShell()?.remote === true })
  if ((!api?.start && !onSelectInline) || !hostId || computers.length < 2) return null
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
        disabled={disabled || switching}
        valueText={computers.find(computer => computer.hostId === hostId)?.local ? computerLabel(true) : undefined}
        options={computers.map(startComputerOption)}
        footer={
          canAdd && onAddComputer ? (
            <MenuFooterLink closes onClick={onAddComputer}>
              {COPY.addComputer}
            </MenuFooterLink>
          ) : undefined
        }
        onOpenChange={open => {
          if (!open) return
          setFailed('')
          setDraftKept(false)
        }}
        onValueChange={next => {
          if (next === hostId || switching) return
          setFailed('')
          setDraftKept(false)
          const target = computers.find(item => item.hostId === next)
          const canInline =
            !currentShell()?.remote && onSelectInline !== undefined && registry !== null && target !== undefined && !needsOwnWindow(target)
          if (canInline) {
            onSelectInline(next)
            return
          }
          setSwitching(true)
          const { carried, kept } = carriedStartDraft(draftText)
          const request = carried !== undefined ? api?.start?.(next, carried) : api?.start?.(next)
          void request
            ?.then(
              result => {
                if (!result.ok) {
                  // The person chose another place meanwhile: nothing to tell, and the words stay here.
                  if (result.error !== 'superseded') fail(result.error)
                } else if (carried !== undefined) onTransferredDraft?.()
                else if (kept) setDraftKept(true)
              },
              () => {
                fail('computer-switch-failed')
              },
            )
            .finally(() => {
              setSwitching(false)
            })
        }}
      />
      {draftKept && !failed && (
        <Tooltip content={COPY.draftKeptDetail}>
          <StatusWord tone="warn" role="status" tabIndex={0} data-start-computer-draft-kept="">
            {COPY.draftKept}
          </StatusWord>
        </Tooltip>
      )}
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
