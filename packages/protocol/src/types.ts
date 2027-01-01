// Type-only: outside projects type-check this entry without allowImportingTsExtensions (plugin-sdk.test.ts), which
// rejects a value re-export of a .ts path. index.ts exports these modules with their values.
export type { FileChange, FileObservationReason } from './files.ts'
export type { FileMention } from './file-refs.ts'
export type { AttachmentRef } from './attachments.ts'

export type {
  ContextPanelAnatomy,
  ContextPanelAnatomyCategory,
  ContextPanelAnatomyCategoryId,
  ContextPanelAnatomyItem,
  ContextPanelCommandProgram,
  ContextPanelCommandRun,
  ContextPanelCommands,
  ContextPanelDiagnostics,
  ContextPanelEvent,
  ContextPanelFileEntry,
  ContextPanelFiles,
  ContextPanelPhaseSlice,
  ContextPanelRepeatedFile,
  ContextPanelStep,
  ContextPanelStepAction,
  ContextPanelStepMilestone,
  ContextPanelSubagent,
  ContextPanelToolContribution,
  ContextPanelToolCount,
  ContextPanelToolDetail,
  ContextPanelTurn,
  ContextPanelVitals,
  ContextPanelWindowStep,
  SessionContext,
  SkillInfo,
  UiPanelInfo,
  UiPanelBlock,
  UiPanelDocument,
} from './ui.ts'
export type * from './generative-ui-types.ts'
export type * from './plugin-panels.ts'
export type { BundledWorkspacePage, HostFeatures, SearchHit, SearchResults, SessionBatchResult } from './features.ts'
export type * from './agent-dispatch.ts'
export type * from './browser-input.ts'
export type { AgentQuestion, QuestionAnswer, QuestionSubmission, QuestionReceipt, QuestionResult } from './questions.ts'

export type * from './sessions.ts'
export type * from './board.ts'
export type * from './project-sessions.ts'
export type * from './session-follows.ts'
export type * from './agent-persona.ts'
export type * from './collaboration-receipts.ts'
export type * from './work-items.ts'
export type * from './project-proofs.ts'
export type * from './snapshot.ts'
export type * from './task-delta.ts'
export type * from './devices.ts'
export type * from './harnesses.ts'
export type * from './quota.ts'
export type { HarnessMcpReport, HarnessMcpServer, HarnessMcpState, HarnessOwnMcp } from './mcp.ts'
export type * from './gateway-translations.ts'
export type * from './settings.ts'
export type * from './web-search.ts'
export type * from './github.ts'
export type * from './model-usage.ts'
export type * from './changes.ts'
export type * from './workbench.ts'
export type * from './review-notes.ts'
export type * from './session-reviews.ts'
export type * from './git.ts'
export type * from './git-delivery.ts'
export type * from './terminal.ts'
export type * from './custom-agents.ts'
export type * from './agent-rooms.ts'
export type * from './project-coordinators.ts'
export type * from './project-governance.ts'
export type * from './project-ledger.ts'
export type * from './automations.ts'
export type * from './teams.ts'
export type * from './team-presets.ts'
export type * from './handoffs.ts'
export type * from './agent-mentions.ts'
export type * from './side-questions.ts'
export type * from './history.ts'
export type * from './apps.ts'
export type * from './app-bridge.ts'
export type * from './native-approvals.ts'
export type * from './notifications-types.ts'
export type * from './computers.ts'
export type * from './remote-control.ts'
export type * from './extensions.ts'
export type * from './plugin-packages.ts'
export type * from './plugin-replies.ts'
