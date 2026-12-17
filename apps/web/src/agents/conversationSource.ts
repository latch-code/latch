import type { AppSnapshot, LarkConversationPreview, PluginReplyView } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    lark: '飞书',
    larkNamed: (name: string) => `飞书 · ${name}`,
    larkPrivate: '飞书私聊',
    larkGroup: '飞书群',
    outside: '外部消息',
    decidedInLark: (choice: string) => `在飞书里选了「${choice}」`,
    decidedInLarkBy: (name: string, choice: string) => `${name} 在飞书里选了「${choice}」`,
    decidedThere: (choice: string) => `在原对话里选了「${choice}」`,
    decidedThereBy: (name: string, choice: string) => `${name} 在原对话里选了「${choice}」`,
  },
  {
    lark: 'Lark',
    larkNamed: (name: string) => `Lark · ${name}`,
    larkPrivate: 'Lark direct message',
    larkGroup: 'Lark group',
    outside: 'External message',
    decidedInLark: (choice: string) => `Chose “${choice}” in Lark`,
    decidedInLarkBy: (name: string, choice: string) => `${name} chose “${choice}” in Lark`,
    decidedThere: (choice: string) => `Chose “${choice}” in the original conversation`,
    decidedThereBy: (name: string, choice: string) => `${name} chose “${choice}” in the original conversation`,
  },
)

/** Where a topic an outside conversation opened came from. `plugin`: a connector the inbox has no preview for. */
export interface SourceChip {
  service: 'lark' | 'plugin'
  name?: string
  kind?: LarkConversationPreview['kind']
}

/** Undefined for a topic no outside conversation opened. Only what the snapshot and the inbox previews already say. */
export function sourceChip(
  sessionId: string,
  topics: AppSnapshot['pluginTopics'],
  previews: readonly LarkConversationPreview[],
): SourceChip | undefined {
  if (!topics?.some(row => row.sessionId === sessionId)) return undefined
  const preview = previews.find(row => row.sessionId === sessionId)
  if (!preview) return { service: 'plugin' }
  const name = (preview.title ?? (preview.kind === 'private' ? preview.sender : undefined))?.trim()
  return { service: 'lark', ...(name ? { name } : {}), ...(preview.kind ? { kind: preview.kind } : {}) }
}

export function sourceChipLabel(chip: SourceChip): string {
  if (chip.service === 'plugin') return COPY.outside
  if (chip.name) return COPY.larkNamed(chip.name)
  return chip.kind === 'private' ? COPY.larkPrivate : chip.kind === 'group' ? COPY.larkGroup : COPY.lark
}

/** One line for a choice made in the original conversation: who made it, where and what. */
export function decidedLine(pluginId: string, item: NonNullable<PluginReplyView['decided']>[number]): string {
  const lark = pluginId === 'lark'
  if (item.by) return lark ? COPY.decidedInLarkBy(item.by, item.choice) : COPY.decidedThereBy(item.by, item.choice)
  return lark ? COPY.decidedInLark(item.choice) : COPY.decidedThere(item.choice)
}

interface DeciderAccess {
  admin: boolean
  local: boolean
  /** The device may approve elevated actions and start runs: both are needed to give the permission. */
  elevated: boolean
}

export type DeciderControl =
  | { show: false }
  | {
      show: true
      granted: boolean
      revision: number
      name?: string
      /** What this device can do now. Absent: it can only read the state, and `hint` may say why. */
      action?: 'grant' | 'revoke'
      hint?: 'needs-direct' | 'local'
    }

/**
 * The control that lets one verified sender answer an Agent's questions in their conversation. Shown only on a Host
 * that has the feature, for a conversation whose connector can show a question and whose event named its sender.
 * Giving it needs an administrator on the computer itself with the conversation already replying directly; taking it
 * back needs only an administrator.
 */
export function deciderControl(input: {
  feature: boolean
  reply: Pick<PluginReplyView, 'decider' | 'policy'> | undefined
  access: DeciderAccess
}): DeciderControl {
  const decider = input.reply?.decider
  if (!input.feature || !decider) return { show: false }
  const { admin, local, elevated } = input.access
  const base = {
    show: true as const,
    granted: decider.granted,
    revision: decider.revision,
    ...(decider.name ? { name: decider.name } : {}),
  }
  if (decider.granted) return admin ? { ...base, action: 'revoke' } : base
  if (!admin) return base
  if (input.reply?.policy?.mode !== 'direct') return { ...base, hint: 'needs-direct' }
  if (!local) return { ...base, hint: 'local' }
  return elevated ? { ...base, action: 'grant' } : base
}
