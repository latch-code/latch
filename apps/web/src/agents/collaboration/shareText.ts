import { escapeSecurityText, looksSecret, type WorkspaceInfo } from '@latch-code/protocol'
import { defineCopy } from '../../core/i18n.ts'

export const SHARE_TEXT = defineCopy(
  {
    hidden: '（已隐藏标题）',
    secret: '文字中可能有密钥或登录信息。请先移除，再继续。',
    next: '下一步中可能有密钥或登录信息，请先移除。',
    path: '文字中有本机路径，请先核对是否适合分享。',
  },
  {
    hidden: '(Title withheld)',
    secret: 'Possible key or sign-in details. Remove them before continuing.',
    next: 'Remove possible credentials from the next steps before continuing.',
    path: 'This includes a local path. Check it before sharing.',
  },
)

// Avoid mistaking routes such as /api/tasks for a local file. This is a cue, not a guarantee of confidentiality.
const localPath = /(?:file:\/\/|(?<![A-Za-z])[A-Za-z]:[\\/]|~\/|\/(?:Users|home|Volumes|private\/var|var\/folders)\/)/iu
const internalId =
  /(?:^|[^A-Za-z0-9])(?:(?:task|ses|itm|run|agt|rmsg|dev)[_-][A-Za-z0-9_-]{16,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?![A-Za-z0-9_-])/iu

export function hasLocalPath(text: string, workspace?: WorkspaceInfo) {
  if (localPath.test(text)) return true
  return (
    !!workspace
    && [workspace.path, ...(workspace.folders ?? []).map(folder => folder.path)].some(
      path => !!path && path.length > 1 && text.includes(path),
    )
  )
}

/** A title can be derived from the first request. A generated checklist needs only its human-readable label. */
export function sharedLabel(text: string, workspace?: WorkspaceInfo) {
  if (looksSecret(text) || hasLocalPath(text, workspace) || internalId.test(text)) return SHARE_TEXT.hidden
  return escapeSecurityText(text)
    .replace(/[\r\n]+/gu, ' ')
    .trim()
}
