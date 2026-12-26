import { useRef, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import { PERSONAL_SKILL_LIMITS as limits, type PersonalAgentSkill, type Message } from '@latch-code/protocol'
import { Button, ChevronDownGlyph, Icon, TextAreaField, TextField } from '@latch-code/ui'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    title: '这个 Agent 的专属技能',
    add: '添加专属技能',
    importText: '导入 Markdown',
    chooseReply: '从当前聊天选答复',
    fromChat: '从聊天选取',
    replySource: '工作步骤来自 Agent 在当前聊天中的答复。',
    pick: '选择一条答复作为工作步骤',
    bodySize: '每个技能的工作步骤最多 8,000 个字符。',
    name: '技能名称',
    when: '适用时机',
    steps: '工作步骤',
    whenSaved: '保存后，新会话可以使用这些工作步骤。',
    remove: '移除技能',
    removalHint: '移除并保存后，技能的历史版本和评价也会删除。',
    untitled: '未命名技能',
    incomplete: '请填写每个专属技能的名称、适用时机和工作步骤。',
    duplicates: '请为专属技能使用不同的名称。',
    size: '全部专属技能的正文合计最多 24,000 个字符。',
    fileFailed: '无法读取文件，可以直接粘贴工作步骤。',
    fileSize: '请选择正文不超过 8,000 个字符的 Markdown 文件。',
  },
  {
    title: 'Skills owned by this Agent',
    add: 'Add a personal skill',
    importText: 'Import Markdown',
    chooseReply: 'Use a reply from this chat',
    fromChat: 'From chat',
    replySource: 'These steps come from an Agent reply in this chat.',
    pick: 'Select a reply to use as the steps',
    bodySize: 'Each skill can contain up to 8,000 characters of steps.',
    name: 'Skill name',
    when: 'When to use it',
    steps: 'Steps',
    whenSaved: 'New sessions can use these steps after you save.',
    remove: 'Remove skill',
    removalHint: 'Saving a removal also deletes its version history and ratings.',
    untitled: 'Untitled skill',
    incomplete: 'Fill in the name, when to use it, and the steps for each skill.',
    duplicates: 'Give each skill a different name.',
    size: 'Personal skills can contain up to 24,000 characters in total.',
    fileFailed: 'The file could not be read. Paste the steps instead.',
    fileSize: 'Choose a Markdown file with up to 8,000 characters of text.',
  },
)

export function personalSkillProblem(skills: readonly PersonalAgentSkill[]): string | undefined {
  if (skills.some(skill => !skill.name.trim() || !skill.description.trim() || !skill.content.trim())) return COPY.incomplete
  if (new Set(skills.map(skill => skill.name.trim().toLowerCase())).size !== skills.length) return COPY.duplicates
  if (skills.some(skill => skill.content.length > limits.content)) return COPY.bodySize
  if (skills.reduce((n, skill) => n + skill.content.length, 0) > limits.total) return COPY.size
  return undefined
}

export interface SkillChatSource {
  key: string
  messages: Message[]
}

export function PersonalSkills({
  skills,
  disabled,
  onChange,
  chatSource,
  copiedReplies,
  onCopyReply,
}: {
  skills: PersonalAgentSkill[]
  disabled: boolean
  onChange(skills: PersonalAgentSkill[]): void
  chatSource?: SkillChatSource | undefined
  copiedReplies?: string[] | undefined
  onCopyReply?(id: string): void
}) {
  const [opened, setOpened] = useState<string>()
  const [pickingReply, setPickingReply] = useState(false)
  const [error, setError] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const current = useRef({ skills, disabled, onChange })
  current.current = { skills, disabled, onChange }
  const mounted = useMounted()
  const add = (content = '', name = '') => {
    const latest = current.current
    if (!mounted.current || latest.disabled || latest.skills.length >= limits.count) return
    const skill = { id: crypto.randomUUID(), name, description: '', content }
    latest.onChange([...latest.skills, skill])
    setOpened(skill.id)
    setError('')
    return skill.id
  }
  const change = (id: string, patch: Partial<PersonalAgentSkill>) =>
    onChange(skills.map(skill => (skill.id === id ? { ...skill, ...patch } : skill)))
  const importFile = async (selected: File) => {
    if (selected.size > limits.content * 4) {
      setError(COPY.fileSize)
      return
    }
    try {
      const content = await selected.text()
      if (content.length > limits.content) {
        setError(COPY.fileSize)
        return
      }
      add(content, selected.name.replace(/\.md$/iu, '').slice(0, limits.name))
    } catch {
      setError(COPY.fileFailed)
    }
  }
  const replies = chatSource?.messages.filter(
    message =>
      message.role === 'assistant'
      && message.state === 'completed'
      && !message.interrupted
      && !message.clipped?.includes('text')
      && message.text.trim()
      && message.codexPhase !== 'commentary'
      && message.codexPhase !== 'partial_answer'
      && message.codexPhase !== 'unconfirmed',
  )
  const canPickReply = Boolean(replies?.length && onCopyReply)
  const showReplyPicker = canPickReply && pickingReply
  return (
    <div className="agent-personal-skills" role="group" aria-label={COPY.title}>
      <div className="agent-personal-skills-head">
        <h4>{COPY.title}</h4>
        {skills.length > 0 && <span className="agent-form-empty">{COPY.whenSaved}</span>}
      </div>
      {skills.length > 0 && (
        <div className="agent-personal-skills-list">
          {skills.map(skill => (
            <details key={skill.id} className="agent-personal-skill-card" open={opened === skill.id}>
              <summary
                onClick={event => {
                  event.preventDefault()
                  setOpened(opened === skill.id ? undefined : skill.id)
                }}>
                {skill.name || COPY.untitled}
              </summary>
              <div className="agent-personal-skill-fields">
                <TextField
                  label={COPY.name}
                  autoFocus={copiedReplies?.includes(skill.id) && opened === skill.id}
                  value={skill.name}
                  maxLength={limits.name}
                  disabled={disabled}
                  onChange={event => change(skill.id, { name: event.target.value })}
                />
                <TextField
                  label={COPY.when}
                  value={skill.description}
                  maxLength={limits.description}
                  disabled={disabled}
                  onChange={event => change(skill.id, { description: event.target.value })}
                />
                <TextAreaField
                  label={COPY.steps}
                  hint={copiedReplies?.includes(skill.id) ? COPY.replySource : undefined}
                  value={skill.content}
                  rows={5}
                  maxLength={limits.content}
                  disabled={disabled}
                  onChange={event => change(skill.id, { content: event.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onChange(skills.filter(item => item.id !== skill.id))}>
                  {COPY.remove}
                </Button>
                <span className="agent-form-empty">{COPY.removalHint}</span>
              </div>
            </details>
          ))}
        </div>
      )}
      {showReplyPicker && replies && onCopyReply && (
        <label className="ui-field agent-personal-skill-picker">
          <span className="ui-field-label">{COPY.chooseReply}</span>
          <span className="agent-select-wrap">
            <select
              className="ui-input"
              aria-label={COPY.chooseReply}
              value=""
              disabled={disabled || skills.length >= limits.count}
              onChange={event => {
                const reply = replies.find(message => message.id === event.currentTarget.value)
                if (!reply) return
                const id = add(reply.text)
                if (id) onCopyReply(id)
                setPickingReply(false)
              }}>
              <option value="">{COPY.pick}</option>
              {replies.toReversed().map(message => (
                <option key={message.id} value={message.id}>
                  {escapeHiddenCharacters(message.text.slice(0, 100))}
                </option>
              ))}
            </select>
            <Icon icon={ChevronDownGlyph} size={12} className="agent-select-chevron" />
          </span>
        </label>
      )}
      <div className="agent-personal-skill-actions">
        <Button type="button" variant="outline" size="sm" disabled={disabled || skills.length >= limits.count} onClick={() => add()}>
          {COPY.add}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled || skills.length >= limits.count}
          onClick={() => file.current?.click()}>
          {COPY.importText}
        </Button>
        {canPickReply && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={showReplyPicker}
            disabled={disabled || skills.length >= limits.count}
            onClick={() => setPickingReply(open => !open)}>
            {COPY.fromChat}
          </Button>
        )}
        <input
          ref={file}
          type="file"
          accept=".md,text/markdown"
          hidden
          onChange={event => {
            const selected = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (selected) void importFile(selected)
          }}
        />
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
