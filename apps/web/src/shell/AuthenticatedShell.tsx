import type { AppSnapshot } from '@latch-code/protocol'
import type { useHarness } from '../core/useHarness.ts'
import { HistoryWritesProvider } from '../history/useImport.tsx'
import { ModelSpendWritesProvider } from '../settings/modelSpendWrites.tsx'
import { AppShell } from './AppShell.tsx'

export function AuthenticatedShell({ harness, snapshot }: { harness: ReturnType<typeof useHarness>; snapshot: AppSnapshot }) {
  return (
    <ModelSpendWritesProvider>
      <HistoryWritesProvider snapshot={snapshot}>
        <AppShell harness={harness} snapshot={snapshot} />
      </HistoryWritesProvider>
    </ModelSpendWritesProvider>
  )
}
