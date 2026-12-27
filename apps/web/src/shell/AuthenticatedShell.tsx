import type { AppSnapshot } from '@latch-code/protocol'
import { RemoteFolderDialog } from '../components/RemoteFolderDialog.tsx'
import { pageApi } from '../core/api.ts'
import { HostScope } from '../core/hostScope.tsx'
import { HostRegistryProvider, useHostRegistry, type HostLiveEntry } from '../core/hostRegistry.tsx'
import { computerName } from '../core/securityCopy.ts'
import { shellComputers } from '../core/shell.ts'
import type { useHarness } from '../core/useHarness.ts'
import { HistoryWritesProvider } from '../history/useImport.tsx'
import { ModelSpendWritesProvider } from '../settings/modelSpendWrites.tsx'
import { GitWritesProvider } from '../panel/gitWrites.tsx'
import { AppShell } from './AppShell.tsx'

// Load all workbench stylesheets upfront inside their declared `@layer app.*` sub-layers so opening Settings, panels,
// My Agents, Board, Marketplace, or dialogs never triggers late stylesheet fetches, FOUC, or layout shifts.
import '../styles/lazy/changes.css'
import '../styles/lazy/outputs.css'
import '../styles/lazy/delivery.css'
import '../styles/lazy/teams.css'
import '../styles/lazy/team-rounds.css'
import '../styles/lazy/settings.css'
import '../styles/lazy/appearance-choice.css'
import '../styles/lazy/customization.css'
import '../styles/lazy/plugin-marketplace.css'
import '../styles/lazy/agents.css'
import '../styles/lazy/agent-first-day.css'
import '../styles/lazy/agent-today.css'
import '../styles/lazy/agent-learning.css'
import '../styles/lazy/agent-evidence.css'
import '../styles/lazy/agent-rooms.css'
import '../styles/lazy/collaboration.css'
import '../styles/lazy/external-messages.css'
import '../styles/lazy/apps.css'
import '../styles/lazy/documents.css'
import '../styles/lazy/terminal.css'
import '../styles/lazy/browser.css'
import '../styles/lazy/device.css'
import '../styles/lazy/usage.css'
import '../styles/lazy/work-board.css'
import '../styles/lazy/item-page.css'
import '../styles/lazy/item-thread.css'
import '../styles/lazy/phone-review.css'

/**
 * Shell-wide in-place remote folder picker portal. Allows adding or cloning a project on any SSH-managed
 * Linux Host from the sidebar, Settings › Projects, or Settings › Computers without switching shells.
 */
function ShellRemoteProjectPortal() {
  const registry = useHostRegistry()
  const request = registry?.remoteProjectDialog
  if (!registry || !request) return null
  const remote = registry.remoteControlFor(request.hostId)
  if (!remote) return null
  const computer = registry.computers.find(item => item.hostId === request.hostId)
  return (
    <RemoteFolderDialog
      hostId={request.hostId}
      remote={remote}
      computerName={computerName(computer?.name)}
      initialTab={request.tab}
      onClose={registry.closeRemoteProjectDialog}
      onAdded={async workspaceId => {
        const entry = registry.entries.get(request.hostId)
        await Promise.allSettled([entry?.harness.refresh(), shellComputers()?.list()])
        request.onAdded?.(workspaceId)
      }}
    />
  )
}

/**
 * Another computer's workbench, standing on this Mac's stage. It is a shell of its own, bound to that computer for as
 * long as it is mounted: its requests, storage and caches never meet this Mac's. Off stage it is not drawn (`OnStage`).
 */
function StageLayer({ entry }: { entry: HostLiveEntry }) {
  if (!entry.snapshot) return null
  return (
    <HostScope api={entry.api}>
      <HistoryWritesProvider snapshot={entry.snapshot}>
        <GitWritesProvider snapshot={entry.snapshot}>
          <AppShell layer harness={entry.harness} snapshot={entry.snapshot} />
        </GitWritesProvider>
      </HistoryWritesProvider>
    </HostScope>
  )
}

function StageLayers() {
  const registry = useHostRegistry()
  if (!registry) return null
  // Keyed by computer: a layer is never handed another computer's connection.
  return registry.layers.map(entry => <StageLayer key={entry.hostId} entry={entry} />)
}

/**
 * The signed-in page. This Mac's shell is always mounted and owns the window's frame (sidebar, Settings, search, the
 * pages that belong to no one computer); the workbench of another computer is drawn over its stage.
 */
export function AuthenticatedShell({ harness, snapshot }: { harness: ReturnType<typeof useHarness>; snapshot: AppSnapshot }) {
  return (
    <HostRegistryProvider localHarness={harness} localSnapshot={snapshot}>
      <ModelSpendWritesProvider>
        <HostScope api={pageApi}>
          <HistoryWritesProvider snapshot={snapshot}>
            <GitWritesProvider snapshot={snapshot}>
              <AppShell harness={harness} snapshot={snapshot} stage={<StageLayers />} />
            </GitWritesProvider>
            <ShellRemoteProjectPortal />
          </HistoryWritesProvider>
        </HostScope>
      </ModelSpendWritesProvider>
    </HostRegistryProvider>
  )
}
