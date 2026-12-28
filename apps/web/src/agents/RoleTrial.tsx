import { useId, useState } from 'react'
import { ArrowRight, RotateCw, ScanText, SlidersHorizontal } from 'lucide-react'
import { Button, Dialog, Icon, SegmentedControl, TextAreaField, TextField } from '@latch-code/ui'
import {
  AGENT_PERSONA_LIMITS,
  agentRoleInstructions,
  normalizedPersona,
  type AgentPersona,
  type AgentResponseStyle,
  type CustomAgent,
} from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { AgentAvatar } from './AgentAvatar.tsx'
import { RoleAccess, type TrialAccess } from './RoleAccess.tsx'
import { RoleSuggestions } from './RoleSuggestions.tsx'

const COPY = defineCopy(
  {
    title: '回复方式与工作边界',
    pane: '试用角色',
    preferences: '回复偏好',
    compare: '示例与协作',
    ruleHint: '写入角色指令，不改变工具权限或派活设置。',
    open: '试用角色',
    edit: '编辑角色',
    order: '先说什么',
    answer: '先给判断',
    evidence: '先列依据',
    question: '先提问',
    voice: '表达偏好',
    voiceHint: '例如，直接、简短，举一个用户会遇到的例子。',
    boundaries: '工作边界',
    boundaryHint: '例如，缺少测试记录时说清楚，未经我确认不要对外发布。',
    sample: '回答示例',
    another: '换个问题',
    plan: '这周能把跨设备接力交付吗？',
    planAnswer: '可以先交付同一项目内的接力。断线恢复还缺验证，周五前要留一天做回归。',
    planEvidence: '同一项目的接力通过了，断线恢复还没测。留出一天做回归后，再确认本周的交付范围。',
    planQuestion: '本周必须包含断线恢复吗？同一项目内的接力已通过，断线恢复还需要一天验证。',
    ship: '评审结束了，可以合并吗？',
    shipAnswer: '先等等，手机回归还没跑完。我会列出剩余检查，由你决定是否合并。',
    shipEvidence: '桌面检查通过，手机回归还没结束。当前证据不足，等结果齐了再由你确认。',
    shipQuestion: '手机回归是这次合并的必要条件吗？桌面检查已经通过，手机还在跑。',
    trial: '本地预览',
    prompt: '切换会话后，能恢复上次的阅读位置了吗？',
    preview: '本地示例，仅预览回答顺序。实际答复取决于所选模型和可用信息。',
    answerSample: '能恢复到上次读到的消息。还有一种情况没有验证，如果那条消息被删除，应该回到哪里？',
    evidenceSample: '已验证切换后能回到原消息。记录里没有覆盖原消息被删除的情况，暂时无法确认这个边界。',
    questionSample: '如果上次读到的消息被删除，你希望回到前一条，还是回到项目？原消息仍在时已验证可以恢复。',
    view: '查看实际角色指令',
    scope: '预览可带入项目的职责、表达偏好、工作边界和指令，不含个人记忆。',
    empty: '还没有填写工作方法。',
    unchanged: '预览回答顺序',
    emptyName: '新 Agent',
    cancel: '取消',
    apply: '应用到表单',
    reset: '清空下方偏好',
    detail: '设置会影响回答方式。工具、项目和派活权限仍由各自的设置控制。',
    saved: '已填写工作边界',
    savedVoice: '已填写表达偏好',
    repeated: '本机已有同名 Agent。请换个名字，以免点名时混淆。',
  },
  {
    title: 'Response style and boundaries',
    pane: 'Role preview',
    preferences: 'Preferences',
    compare: 'Preview & access',
    ruleHint: 'These instructions leave tool access and dispatch settings unchanged.',
    open: 'Try a role',
    edit: 'Edit role',
    order: 'Start with',
    answer: 'Judgment',
    evidence: 'Evidence',
    question: 'Question',
    voice: 'Voice',
    savedVoice: 'Voice set',
    voiceHint: 'For example, be direct and give one realistic user example.',
    boundaries: 'Working boundaries',
    boundaryHint: 'For example, flag missing test records and ask before publishing.',
    sample: 'Example response',
    another: 'Another example',
    plan: 'Can we ship cross-device handoff this week?',
    planAnswer: 'We can ship same-project handoff first. Reserve one day to test recovery after a disconnect.',
    planEvidence: 'Same-project handoff passed. Recovery still needs a day of testing before we commit to this week’s scope.',
    planQuestion: 'Does this week’s release need recovery? Same-project handoff passed. Recovery needs another day of testing.',
    ship: 'Review is complete. Can we merge?',
    shipAnswer: 'Wait for the mobile tests. I can list the remaining checks so you can decide.',
    shipEvidence: 'Desktop passed. Mobile is still running. Wait for both results before approving a merge.',
    shipQuestion: 'Are mobile tests required for this merge? Desktop passed and mobile is still running.',
    trial: 'Local preview',
    prompt: 'Does switching sessions restore my reading position?',
    preview: 'Local example of response order. Actual replies depend on the model and evidence available.',
    answerSample: 'Yes, if the message is still there. One case is unverified. Where should we return if the message was deleted?',
    evidenceSample: 'Restoring an existing message passed. The test record does not cover deleted messages, so that case is still open.',
    questionSample:
      'If the message was deleted, should we return to the previous one or to the project? Restoring existing messages passed.',
    view: 'Preview role instructions',
    scope: 'Preview the role that can be shared with a project. Personal memories are excluded.',
    empty: 'No working instructions yet.',
    unchanged: 'Preview response order',
    emptyName: 'New Agent',
    cancel: 'Cancel',
    apply: 'Apply to form',
    reset: 'Clear preferences below',
    detail: 'These preferences shape replies. Tool, project and dispatch permissions have separate settings.',
    saved: 'Working boundaries set',
    repeated: 'A local Agent already uses this name. Choose another to avoid ambiguous mentions.',
  },
)

export function conflictingAgentName(name: string, agents: readonly { id: string; name: string; workComputer?: unknown }[], id?: string) {
  const clean = name.trim().normalize('NFKC').toLowerCase()
  return clean && agents.some(a => !a.workComputer && a.id !== id && a.name.trim().normalize('NFKC').toLowerCase() === clean)
    ? COPY.repeated
    : undefined
}
type Props = {
  name: string
  description: string
  instructions: string
  avatar: CustomAgent['avatar'] | 'unknown'
  access?: TrialAccess | undefined
  value: AgentPersona | undefined
  change: (value: AgentPersona | undefined) => void
  disabled: boolean
}

function Editor({ name, description, instructions, avatar, value, change, close, disabled, access }: Props & { close: () => void }) {
  const [pane, view] = useState<'edit' | 'preview'>('edit')
  const [example, cycle] = useState(0)
  const [style, select] = useState<AgentResponseStyle | undefined>(value?.response)
  const [voice, write] = useState(value?.voice ?? '')
  const [boundaries, set] = useState(value?.boundaries ?? '')
  const persona = normalizedPersona({
    ...(value?.style ? { style: value.style } : {}),
    ...(style ? { response: style } : {}),
    voice,
    boundaries,
  })
  const preview = agentRoleInstructions({ description, instructions, ...(persona ? { persona } : {}) })
  const sample = [
    { title: COPY.prompt, answer: COPY.answerSample, question: COPY.questionSample, evidence: COPY.evidenceSample },
    { title: COPY.plan, answer: COPY.planAnswer, question: COPY.planQuestion, evidence: COPY.planEvidence },
    { title: COPY.ship, answer: COPY.shipAnswer, question: COPY.shipQuestion, evidence: COPY.shipEvidence },
  ][example]
  return (
    <Dialog
      open
      title={COPY.title}
      size="xl"
      onClose={close}
      className="collab-dialog persona-studio"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {COPY.cancel}
          </Button>
          <Button
            variant="primary"
            disabled={disabled}
            onClick={() => {
              change(persona)
              close()
            }}>
            {COPY.apply}
          </Button>
        </>
      }>
      <div className="collab-stack persona-body">
        <div className="collab-scope persona-profile">
          <AgentAvatar avatar={avatar} size={36} />
          <div>
            <strong>
              <VisibleText text={name.trim() || COPY.emptyName} />
            </strong>
            {description && (
              <p>
                <VisibleText text={description} />
              </p>
            )}
          </div>
        </div>
        <SegmentedControl<'edit' | 'preview'>
          className="persona-panes"
          label={COPY.pane}
          size="md"
          value={pane}
          onValueChange={view}
          options={[
            { value: 'edit', label: COPY.preferences },
            { value: 'preview', label: access ? COPY.compare : COPY.sample },
          ]}
        />
        <div className="persona-layout" data-pane={pane}>
          <section className="collab-stack persona-edit">
            <div className="persona-suggestions">
              <RoleSuggestions
                disabled={disabled}
                apply={suggestion => {
                  select(suggestion.response)
                  write(suggestion.voice)
                  set(suggestion.boundaries)
                }}
              />
            </div>
            <div className="collab-block persona-order">
              <div className="collab-line">
                <strong>{COPY.order}</strong>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={disabled}
                  onClick={() => {
                    select(undefined)
                    write('')
                    set('')
                  }}>
                  {COPY.reset}
                </Button>
              </div>
              <SegmentedControl<AgentResponseStyle>
                label={COPY.order}
                disabled={disabled}
                value={style ?? 'answer'}
                onValueChange={select}
                options={[
                  { value: 'answer', label: COPY.answer },
                  { value: 'evidence', label: COPY.evidence },
                  { value: 'question', label: COPY.question },
                ]}
                size="md"
              />
            </div>
            <div className="collab-stack persona-fields">
              <TextField
                label={COPY.voice}
                disabled={disabled}
                maxLength={AGENT_PERSONA_LIMITS.voice}
                value={voice}
                placeholder={COPY.voiceHint}
                onChange={e => write(e.target.value)}
              />
              <TextAreaField
                label={COPY.boundaries}
                hint={COPY.ruleHint}
                disabled={disabled}
                maxLength={AGENT_PERSONA_LIMITS.boundaries}
                value={boundaries}
                placeholder={COPY.boundaryHint}
                rows={3}
                onChange={e => set(e.target.value)}
              />
              <details
                className="persona-instructions"
                onToggle={event => {
                  const details = event.currentTarget
                  if (details.open) details.scrollIntoView({ block: 'nearest' })
                }}>
                <summary>
                  <Icon icon={ScanText} size={16} />
                  {COPY.view}
                </summary>
                <p className="collab-detail">{COPY.scope}</p>
                <blockquote className="collab-quote">
                  <VisibleText text={preview || COPY.empty} />
                </blockquote>
              </details>
            </div>
          </section>
          <aside className="collab-stack persona-preview" aria-label={COPY.trial}>
            <div className="collab-block persona-example">
              <div className="collab-line">
                <strong>{COPY.sample}</strong>
                <Button variant="ghost" size="xs" icon={RotateCw} onClick={() => cycle(n => (n + 1) % 3)}>
                  {COPY.another}
                </Button>
              </div>
              <div className="collab-block persona-example-text" aria-live="polite" aria-atomic="true">
                <p>{sample.title}</p>
                <div className="collab-person">
                  <AgentAvatar avatar={avatar} size={22} still />
                  <strong>
                    <VisibleText text={name.trim() || COPY.emptyName} />
                  </strong>
                </div>
                <p>{sample[style ?? 'answer']}</p>
              </div>
              <small className="collab-detail">{COPY.preview}</small>
            </div>
            {access ? <RoleAccess access={access} /> : <p className="collab-detail">{COPY.detail}</p>}
          </aside>
        </div>
      </div>
    </Dialog>
  )
}

export function RoleTrial(props: Props) {
  const [open, show] = useState(false)
  const value = props.value
  const hint = useId()
  const label = value?.response ? COPY.edit : COPY.open
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="persona-entry"
        block
        icon={SlidersHorizontal}
        aria-label={label}
        aria-describedby={hint}
        aria-haspopup="dialog"
        onClick={() => show(true)}
        disabled={props.disabled}>
        {label}
        <span id={hint} className="collab-scope">
          {value?.response ? COPY[value.response] : value?.boundaries ? COPY.saved : value?.voice ? COPY.savedVoice : COPY.unchanged}
          <Icon icon={ArrowRight} size={14} />
        </span>
      </Button>
      {open && <Editor {...props} close={() => show(false)} />}
    </>
  )
}
