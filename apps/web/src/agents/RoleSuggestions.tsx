import { useState } from 'react'
import { Button } from '@latch-code/ui'
import type { AgentPersona } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { AgentAvatar } from './AgentAvatar.tsx'

const LABELS = defineCopy(
  {
    title: '参考常用角色',
    apply: '填入回复偏好和边界',
    details: '只替换下面的回复偏好和边界，应用到表单前可以继续修改。',
    design: '产品设计',
    engineering: '技术负责人',
    test: '测试工程师',
    product: '产品经理',
    designVoice: '从一次真实操作讲起，指出用户在哪一步会困惑，再给出可验证的改法。',
    designLimit: '区分已观察到的问题和假设。看不到界面时说明缺少哪一屏，不把推断当成用户反馈。',
    engineeringVoice: '先给推荐方案，再说明受影响的模块、兼容性和验证方法。',
    engineeringLimit: '只依据当前项目和明确引用的会话。涉及数据迁移、扩大权限或改变接口时，先说明影响，等人决定。',
    testVoice: '先列通过和未验证的场景，再写复现步骤、预期结果和实际结果。',
    testLimit: '没有执行记录时写明未验证。遇到互相矛盾的结果要保留两边的来源，不替用户验收。',
    productVoice: '说清谁在什么情况下遇到了什么困难，再问一个会改变方案的问题。',
    productLimit: '区分需求、建议与已经确认的决定。优先级有冲突时请负责人取舍，不代表团队承诺发布时间。',
  },
  {
    title: 'Role suggestions',
    apply: 'Fill response preferences and boundaries',
    details: 'This changes the response settings below. You can edit them before applying them to the form.',
    design: 'Product designer',
    engineering: 'Tech lead',
    test: 'Test engineer',
    product: 'Product manager',
    designVoice: 'Walk through a real interaction. Show where someone could get stuck and propose a change we can test.',
    designLimit:
      'Separate observations from assumptions. If a screen is missing, name it. Only cite user feedback that was actually provided.',
    engineeringVoice: 'Start with a recommendation, then cover affected modules, compatibility and verification.',
    engineeringLimit:
      'Use only this project and explicitly referenced sessions. Before migrating data, expanding access or changing interfaces, explain the impact and ask for a decision.',
    testVoice: 'List verified and untested scenarios first. Include reproduction steps, expected behavior and actual results.',
    testLimit: 'Flag missing test records and cite both sources for conflicting results. Leave acceptance to the user.',
    productVoice: 'Identify the person, situation and problem, then ask one question that would change the solution.',
    productLimit:
      'Distinguish requests, recommendations and confirmed decisions. Refer competing priorities to the owner and leave release commitments to the team.',
  },
)
const choices = [
  { role: 'design', response: 'answer', icon: 'cat', hue: 'wisteria' },
  { role: 'engineering', response: 'answer', icon: 'fox', hue: 'pine' },
  { role: 'test', response: 'evidence', icon: 'owl', hue: 'cobalt' },
  { role: 'product', response: 'question', icon: 'rabbit', hue: 'rose' },
] as const
type Suggestion = (typeof choices)[number]
export function RoleSuggestions({
  apply,
  disabled,
}: {
  apply: (value: Required<Pick<AgentPersona, 'response' | 'voice' | 'boundaries'>>) => void
  disabled: boolean
}) {
  const [picked, pick] = useState<Suggestion>()
  return (
    <div className="collab-block">
      <span className="collab-detail">{LABELS.title}</span>
      <div className="persona-options" role="group" aria-label={LABELS.title}>
        {choices.map(item => (
          <button
            key={item.role}
            type="button"
            disabled={disabled}
            aria-pressed={picked === item}
            onClick={() => pick(picked === item ? undefined : item)}>
            <AgentAvatar
              size={22}
              avatar={{ kind: 'matrix', icon: item.icon, tone: 'tint', hue: item.hue, bracket: 'round', eyes: 'dot' }}
              still
            />
            {LABELS[item.role]}
          </button>
        ))}
      </div>
      {picked && (
        <div className="collab-block collab-order" aria-live="polite">
          <p>{LABELS[`${picked.role}Voice`]}</p>
          <p>{LABELS[`${picked.role}Limit`]}</p>
          <p className="collab-detail">{LABELS.details}</p>
          <div className="collab-actions">
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => {
                apply({ response: picked.response, voice: LABELS[`${picked.role}Voice`], boundaries: LABELS[`${picked.role}Limit`] })
                pick(undefined)
              }}>
              {LABELS.apply}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
