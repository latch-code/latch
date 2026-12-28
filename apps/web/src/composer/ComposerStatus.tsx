import { Fragment, type ReactNode } from 'react'
import { ICON_STROKE, Tooltip, BranchGlyph } from '@latch-code/ui'
import { BranchName } from '../components/MiddleEllipsis.tsx'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    newWorktree: '新工作树 · ',
    branch: '分支 ',
  },
  {
    newWorktree: 'New worktree · ',
    branch: 'Branch ',
  },
)

/** One part of the line that says where a session starts. */
export function StatusSegment({ kind, children }: { kind: 'folder' | 'branch'; children: ReactNode }) {
  return (
    <span className="composer-status-seg" data-seg={kind}>
      {children}
    </span>
  )
}

/**
 * The branch as the Host read it, or where a new worktree starts (`base`), cut with an ellipsis when the line is full;
 * the tooltip has the whole name, the only place a draft shows it.
 */
export function BranchSegment({ branch, base = false }: { branch: string; base?: boolean }) {
  return (
    <StatusSegment kind="branch">
      <Tooltip
        content={
          <>
            {base ? COPY.newWorktree : COPY.branch}
            {breakable(escapeHiddenCharacters(branch))}
          </>
        }>
        <span className="composer-status-cut composer-branch" tabIndex={0}>
          <BranchGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          <span className="composer-status-value composer-branch-name">
            <BranchName branch={branch} />
          </span>
        </span>
      </Tooltip>
    </StatusSegment>
  )
}

/** A long name in a tooltip may break after a slash, a dash, an underscore or a dot, and nowhere it would not. */
function breakable(text: string): ReactNode {
  return text.split(/(?<=[/\-_.])/u).map((part, index) => (
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ))
}
