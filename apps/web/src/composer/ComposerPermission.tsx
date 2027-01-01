import type { ReactNode } from 'react'
import { ICON_STROKE, Popover, Spinner, Tooltip } from '@latch-code/ui'
import { permissionNote } from '../agents/personWords.ts'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { MODE_COPY } from '../core/securityCopy.ts'
import { MODE_ICONS, PermissionPanel } from './PermissionList.tsx'
import { permissionTip, type PermissionView } from './permission.ts'

const COPY = defineCopy(
  {
    permissions: '权限',
    current: (value1: string) => `权限：${value1}`,
  },
  {
    permissions: 'Permissions',
    current: (value1: string) => `Permissions: ${value1}`,
  },
)

/** The session's permission as the input's line shows and sets it. */
export interface ComposerPermissionState {
  view: PermissionView
  /** A mode chosen in the popover; the strip keeps showing the mode the Host confirmed. */
  onChoose: (value: string) => void
  /** A write of the mode is under way. */
  pending?: boolean
  /** What the last write of the mode came to when it did not settle: under the strip. */
  feedback?: ReactNode
  /** The popover opened: a draft reads its modes then, when they are first needed. */
  onOpen?: () => void
  /** The popover closed: settled in-place errors clear so reopening starts clean. */
  onClose?: () => void
}

/** 「权限：先问你。」 then what it means and whose setting it is: the control's hover. */
export function permissionControlTip(view: PermissionView): string {
  const tip = permissionTip(view)
  return [COPY.current(escapeHiddenCharacters(view.label)), tip].filter(Boolean).join('。')
}

/**
 * 权限 on the input's line, right after the Harness: the mode's glyph alone, at the line's glyph size, where something
 * asks: its name is the control's hover and its accessible name, and the panel's. Words stand beside the glyph only for
 * what the person did not choose or has to know: on a draft, that the modes are not read yet (`unread`), and, with the amber glyph,
 * the short name of a mode in which nothing asks or that Latch cannot confirm, under the
 * product's own tokens whatever the customisation (`data-lock`). It always opens, to the modes as segments
 * (`PermissionPanel`): a row this device may not choose stays, with its reason; a Harness that reports no modes shows the
 * one that is true now. Choosing keeps the popover open, so a write under way and what it came to show where it was made.
 */
export function ComposerPermission({
  permission,
  externalAgent,
  submitted,
  lazy = false,
  draft = false,
  awaited = false,
}: {
  permission: ComposerPermissionState | undefined
  externalAgent?: string | undefined
  submitted?: { view: PermissionView; hint: string } | undefined
  /** A session not started yet, whose modes may not be read: words beside the glyph say when they will be. */
  draft?: boolean
  lazy?: boolean
  /** The session's detail, which tells its mode, is still being read: the control keeps its place, empty. */
  awaited?: boolean
}) {
  if (awaited) return <span className="chip composer-permission" data-awaited="" aria-hidden="true" />
  const view = submitted?.view ?? permission?.view
  if (!view)
    return (
      <button type="button" className="chip composer-permission" aria-label={COPY.permissions} disabled>
        <span className="chip-text">{COPY.permissions}</span>
      </button>
    )
  const pending = !submitted && permission?.pending === true
  const Glyph = MODE_ICONS[view.icon]
  const label = escapeHiddenCharacters(view.label)
  return (
    <Popover
      lazy={lazy || (draft && !submitted)}
      label={COPY.permissions}
      size="sm"
      side="auto"
      onOpenChange={open => {
        if (open) permission?.onOpen?.()
        else permission?.onClose?.()
      }}
      trigger={props => (
        <Tooltip side="bottom" content={submitted?.hint ?? permissionControlTip(view)}>
          <button
            {...(permission ? props : { 'aria-disabled': true })}
            type="button"
            className="chip composer-permission"
            data-amber={view.amber ? '' : undefined}
            data-lock={view.amber ? '' : undefined}
            data-agent-boundary={externalAgent ? '' : undefined}
            data-unread={draft && view.unread ? '' : undefined}
            aria-label={COPY.current(label)}
            aria-busy={pending || undefined}>
            {pending ? <Spinner size={16} /> : <Glyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />}
            {(view.amber || (draft && view.unread)) && <span className="chip-text composer-permission-name">{label}</span>}
          </button>
        </Tooltip>
      )}>
      {permission && (
        <PermissionPanel view={permission.view} onChoose={permission.onChoose} keepOpen pending={pending} feedback={permission.feedback} />
      )}
      {externalAgent && <AgentPermissionDetail name={externalAgent} view={view} />}
    </Popover>
  )
}

function AgentPermissionDetail({ name, view }: { name: string; view: PermissionView }) {
  const boundary = MODE_COPY.firstStart(escapeHiddenCharacters(name))
  const note = permissionNote(view)
  return (
    <p className="permission-in-effect" data-lock="">
      <strong>{boundary.label}</strong>
      {note?.tone === 'neutral' && <span>{note.detail}</span>}
      <span>{boundary.detail}</span>
    </p>
  )
}
