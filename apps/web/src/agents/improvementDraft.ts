import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    draft: (name: string, v: number) =>
      `请先查阅专属技能「${name}」V${v} 在本次对话中的最新纠正意见，根据实际问题提议改进步骤。若版本不符或证据不足，请先向我核实。`,
  },
  {
    draft: (name: string, v: number) =>
      `Review the latest feedback in this chat for personal skill “${name}” V${v} and propose a concrete change. If the version differs or evidence is missing, check with me first.`,
  },
)

/** Only send a reference to the version. The user can review the draft before the Agent looks up the evidence. */
export function improvementDraft(name: string, version: number) {
  return COPY.draft(name, version)
}
