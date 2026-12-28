import { lazy, Suspense, useEffect, useRef, useState, type FunctionComponent } from 'react'
import { currentShell } from '../core/shell.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import type { OnboardingFlowProps } from './OnboardingFlow.tsx'
import { onboardingGate, useOnboardingRequests } from './gate.ts'

// Its own chunk: the steps pull in settings pages the workbench loads only when opened. A chunk that fails to load
// leaves the workbench as it is; no record is written, so the flow is offered again on the next start.
const OnboardingFlow = lazy<FunctionComponent<OnboardingFlowProps>>(() =>
  import('./OnboardingFlow.tsx').then(
    module => ({ default: module.OnboardingFlow }),
    () => ({ default: () => null }),
  ),
)

/**
 * The first-run flow, over the whole workbench. It shows by itself once, in this Mac's own desktop window while the Host
 * has no session (`onboardingGate`); 设置 › 通用 › 重新查看引导 opens it on any device that manages the Host. Every
 * choice in it is an existing setting applied where it is made; only 「继续」 on the notification step saves those
 * switches. 「稍后设置」, the last step's buttons and a starter there (「第一位 Agent」, which opens the creation page) close it
 * and write main's record. Esc does not close it.
 */
export function OnboardingLayer({ shell }: { shell: ShellState }) {
  const { snapshot, access, catalog } = shell
  const requests = useOnboardingRequests()
  const seenRequests = useRef(requests)
  const [open, setOpen] = useState(false)
  const [done, setDone] = useState<boolean | undefined>(undefined)
  const decided = useRef(false)
  const recorder = currentShell()?.onboarding
  useEffect(() => {
    if (!recorder) return undefined
    let active = true
    void recorder
      .get()
      .then(value => {
        if (active) setDone(value?.done)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [recorder])
  const gate = onboardingGate({
    shell: currentShell(),
    access,
    catalogLoaded: catalog !== undefined,
    sessions: snapshot.tasks.length,
    complete: snapshot.tasksComplete === true,
    done,
  })
  useEffect(() => {
    if (decided.current || gate === 'none') return
    decided.current = true
    if (gate === 'show') setOpen(true)
    else void recorder?.finish().catch(() => {})
  }, [gate, recorder])
  const { closeSettings } = shell
  useEffect(() => {
    if (requests === seenRequests.current) return
    seenRequests.current = requests
    closeSettings()
    setOpen(true)
  }, [requests, closeSettings])
  if (!open) return null
  return (
    <Suspense fallback={null}>
      <OnboardingFlow
        shell={shell}
        onFinish={async () => {
          decided.current = true
          setOpen(false)
          setDone(true)
          await recorder?.finish().catch(() => undefined)
        }}
      />
    </Suspense>
  )
}
