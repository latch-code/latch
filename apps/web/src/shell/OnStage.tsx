import { Activity, type ReactNode } from 'react'

/**
 * What a workbench draws while its computer is on stage. Off stage it is kept as it was and runs no effects, while the
 * shell around it stays mounted: a message on its way, a draft and an open panel settle and stay there. What a component
 * in it must keep going meanwhile uses `useLasting` and `useMounted`.
 */
export function OnStage({ away, children }: { away: boolean; children: ReactNode }) {
  return <Activity mode={away ? 'hidden' : 'visible'}>{children}</Activity>
}
