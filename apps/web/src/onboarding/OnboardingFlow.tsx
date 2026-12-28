import '../styles/lazy/onboarding.css'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, ChevronLeftGlyph, GlobeGlyph, Menu, Modal, SelectButton, Tooltip } from '@latch-code/ui'
import { defineCopy, useLocale, type LocalePreference } from '../core/i18n.ts'
import { setPreference, usePreferences } from '../preferences.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import type { AgentTemplate } from '../agents/templates.ts'
import { offersFirstAgent, primaryShortcut } from './gate.ts'
import { HarnessStep } from './HarnessStep.tsx'
import { AppearanceStep } from './AppearanceStep.tsx'
import { NotificationStep, type StepCommit } from './NotificationStep.tsx'
import { PhoneStep } from './PhoneStep.tsx'
import { AgentStep, agentStepBlock } from './AgentStep.tsx'

const COPY = defineCopy(
  {
    label: '开始使用 Latch',
    steps: ['Harness', '外观', '通知', '手机'],
    agent: '第一位 Agent',
    step: (name: string) => `第 ${name} 步`,
    later: '稍后设置',
    notNow: '稍后',
    back: '返回',
    next: '继续',
    firstAgent: '创建第一位 Agent',
    firstProject: '选择第一个项目',
    start: '直接开始',
    language: '界面语言',
    system: '跟随系统',
  },
  {
    label: 'Get started with Latch',
    steps: ['Harness', 'Appearance', 'Notifications', 'Phone'],
    agent: 'First Agent',
    step: (name: string) => `Step ${name}`,
    later: 'Set up later',
    notNow: 'Not now',
    back: 'Back',
    next: 'Continue',
    firstAgent: 'Create your first Agent',
    firstProject: 'Choose a first project',
    start: 'Start now',
    language: 'Display language',
    system: 'System',
  },
)

const LANGUAGES: ReadonlyArray<{ value: LocalePreference; label: () => string }> = [
  { value: 'system', label: () => COPY.system },
  { value: 'zh-CN', label: () => '简体中文' },
  { value: 'en', label: () => 'English' },
]
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export interface OnboardingFlowProps {
  shell: ShellState
  onFinish: () => Promise<void>
}

export function OnboardingFlow({ shell, onFinish }: OnboardingFlowProps) {
  useLocale()
  const preferences = usePreferences()
  const [at, setStep] = useState(0)
  const busy = useRef(false)
  const [working, setWorking] = useState(false)
  const commit = useRef<StepCommit | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const createProject = shell.createProject
  const firstAgent = offersFirstAgent(shell)
  const names = firstAgent ? [...COPY.steps, COPY.agent] : COPY.steps
  const end = names.length - 1
  // The Agent step goes when another device creates one meanwhile; the flow then stands on the step before it.
  const step = Math.min(at, end)
  const last = step === end
  const creates = last && firstAgent
  const agentBlock = creates ? agentStepBlock(shell) : undefined
  /** The starter that has the keyboard: what the primary button would create from. */
  const starter = useRef<AgentTemplate['id'] | undefined>(undefined)

  const go = (next: number) => {
    starter.current = undefined
    setStep(Math.max(0, Math.min(end, next)))
    body.current?.scrollTo?.({ top: 0 })
  }
  /** Ends the flow, then goes on. The record comes first, so cancelling what follows leaves the workbench, not this flow. */
  const leave = async (then: () => void) => {
    if (busy.current) return
    busy.current = true
    setWorking(true)
    try {
      await onFinish()
      then()
    } finally {
      busy.current = false
      setWorking(false)
    }
  }
  /** A starter, 「从空白开始」 or the primary button: the creation page opens for this Host as the empty state opens it. */
  const createAgent = (template?: AgentTemplate['id']) => leave(() => shell.openMyAgent({ id: 'new', ...(template && { template }) }, true))
  const chooseProject = () => leave(() => createProject?.())
  const primary = async () => {
    if (creates) return agentBlock === undefined ? createAgent(starter.current) : undefined
    if (last) return chooseProject()
    if (busy.current) return
    busy.current = true
    setWorking(true)
    try {
      if (step === 2 && commit.current) {
        const saved = await commit.current()
        if (!saved) return
      }
      go(step + 1)
    } finally {
      busy.current = false
      setWorking(false)
    }
  }
  const primaryRef = useRef(primary)
  primaryRef.current = primary

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const verdict = primaryShortcut(event, MAC)
      if (verdict === 'pass') return
      const own = body.current?.closest('dialog')
      // A dialog over the flow (the pairing sheet) keeps its own keys.
      if (own && event.target instanceof Node && !own.contains(event.target)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (verdict === 'act') void primaryRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const primaryLabel = creates ? COPY.firstAgent : last ? COPY.firstProject : COPY.next
  const language = LANGUAGES.find(item => item.value === preferences.locale) ?? LANGUAGES[0]!
  let content: ReactNode
  if (step === 0) content = <HarnessStep shell={shell} />
  else if (step === 1) content = <AppearanceStep />
  else if (step === 2) content = <NotificationStep deviceId={shell.snapshot.device.id} commit={commit} />
  else if (step === 3) content = <PhoneStep shell={shell} onLeave={onFinish} />
  else
    content = (
      <AgentStep
        shell={shell}
        onPick={template => void createAgent(template)}
        onHighlight={template => (starter.current = template)}
        onHarness={() => go(0)}
      />
    )
  return (
    <Modal label={COPY.label} variant="page" className="onboarding" dismissible={false} onClose={() => {}}>
      <div ref={body} className="onboarding-frame" data-step={step}>
        <header className="onboarding-head">
          <span className="onboarding-brand">Latch</span>
          <Menu
            label={COPY.language}
            align="end"
            selection
            sections={[
              {
                id: 'language',
                items: LANGUAGES.map(item => ({
                  id: item.value,
                  label: item.label(),
                  checked: item.value === preferences.locale,
                  onSelect: () => setPreference('locale', item.value),
                })),
              },
            ]}
            trigger={menu => (
              <SelectButton {...menu} icon={GlobeGlyph} aria-label={COPY.language}>
                {language.label()}
              </SelectButton>
            )}
          />
        </header>
        <main className="onboarding-main">
          <nav className="onboarding-progress" aria-label={COPY.label}>
            {names.map((name, index) => (
              <Tooltip key={name} content={name} side="bottom">
                <button
                  type="button"
                  className="onboarding-segment"
                  data-state={index < step ? 'done' : index === step ? 'now' : 'next'}
                  aria-label={`${COPY.step(String(index + 1))} · ${name}`}
                  aria-current={index === step ? 'step' : undefined}
                  onClick={() => go(index)}
                />
              </Tooltip>
            ))}
            <span className="onboarding-count">{`${step + 1} / ${names.length}`}</span>
          </nav>
          <section className="onboarding-step" key={step} aria-label={names[step]}>
            {content}
          </section>
        </main>
        <footer className="onboarding-foot">
          <Button variant="ghost" onClick={() => void onFinish()}>
            {!last ? COPY.later : firstAgent ? COPY.notNow : COPY.start}
          </Button>
          <span className="onboarding-foot-end">
            {step > 0 && (
              <Button icon={ChevronLeftGlyph} onClick={() => go(step - 1)}>
                {COPY.back}
              </Button>
            )}
            {creates && createProject && <Button onClick={() => void chooseProject()}>{COPY.firstProject}</Button>}
            {(!last || creates || createProject) && (
              <Button
                variant="primary"
                loading={working}
                disabled={agentBlock !== undefined}
                tooltip={agentBlock}
                aria-keyshortcuts={MAC ? 'Meta+Enter' : 'Control+Enter'}
                onClick={() => void primary()}>
                {primaryLabel}
                <kbd className="onboarding-kbd" aria-hidden="true">
                  {MAC ? '⌘ ↵' : 'Ctrl ↵'}
                </kbd>
              </Button>
            )}
          </span>
        </footer>
      </div>
    </Modal>
  )
}
