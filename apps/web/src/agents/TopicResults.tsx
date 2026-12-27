import { useMemo, useState, type ReactNode } from 'react'
import { GENERAL_AGENT_ID, type ScheduleResult, type TaskDetail } from '@latch-code/protocol'
import { failureAction, FAILURE_ACTION_LABEL } from '../conversation/failureAction.ts'
import { placeByTime } from '../handoffs/model.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { Button } from '@latch-code/ui'
import { snapshotAuthority } from '../core/useHarness.ts'
import { ResultCard } from './ResultCard.tsx'
import { RetryableResult } from './RetryableResult.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { reachesHost } from './connection.ts'

const COPY = defineCopy(
  {
    scheduledResults: '定时结果',
    moreResults: (count: number) => `还有 ${formatNumber(count)} 条结果`,
    quietSummary: (count: number) => `最近 ${formatNumber(count)} 次巡检正常，未打扰`,
    hideQuiet: '收起正常记录',
  },
  {
    scheduledResults: 'Scheduled results',
    moreResults: (count: number) => plural(count, { one: '{n} more result', other: '{n} more results' }),
    quietSummary: (count: number) =>
      plural(count, { one: '{n} routine check all clear · quiet', other: '{n} routine checks all clear · quiet' }),
    hideQuiet: 'Hide routine checks',
  },
)

type ResultShell = Pick<
  ShellState,
  | 'snapshot'
  | 'catalog'
  | 'connection'
  | 'access'
  | 'refresh'
  | 'choose'
  | 'openFile'
  | 'openSettings'
  | 'owner'
  | 'profileShown'
  | 'closeProfile'
  | 'openProfile'
>

/** Cards shown together in one place; the rest are in the profile's 动态. */
export const SHOWN_RESULTS = 3

/**
 * Cards in one place of the timeline, oldest first: the newest few, and 「还有 N 条结果」 that opens 动态, where every result
 * is listed, so a backlog of runs does not bury the conversation.
 */
export function ResultStack({
  shell,
  owner,
  results,
  className,
}: {
  shell: ResultShell
  owner: string
  results: readonly ScheduleResult[]
  className?: string
}) {
  const [quietOpen, setQuietOpen] = useState(false)
  const notable = results.filter(item => !item.quiet)
  const quiet = results.filter(item => item.quiet === true)
  const shownList = quietOpen ? results : notable
  const hidden = Math.max(0, shownList.length - SHOWN_RESULTS)
  return (
    <div className={className ? `schedule-results ${className}` : 'schedule-results'} aria-label={COPY.scheduledResults}>
      {hidden > 0 && (
        <Button size="xs" variant="ghost" className="schedule-results-more" onClick={() => shell.openProfile(owner)}>
          {COPY.moreResults(hidden)}
        </Button>
      )}
      {shownList.slice(hidden).map(result => (
        <ResultCardFor key={result.id} shell={shell} result={result} />
      ))}
      {quiet.length > 0 && (
        <div className="schedule-results-quiet">
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={quietOpen}
            onClick={() => {
              setQuietOpen(prev => !prev)
            }}>
            {quietOpen ? COPY.hideQuiet : COPY.quietSummary(quiet.length)}
          </Button>
        </div>
      )}
    </div>
  )
}

/** A previous run stays readable if the current schedule moved to someone else. Never run its new owner's task here. */
export function ResultCardFor({ shell, result }: { shell: ResultShell; result: ScheduleResult }) {
  const run = result.sessionId && shell.snapshot.tasks.some(task => task.id === result.sessionId) ? result.sessionId : undefined
  const files = run && shell.catalog?.features?.filePreview === true && shell.snapshot.device.dataScope === 'all'
  const card = {
    result,
    onOpenRun: run ? () => shell.choose(run) : undefined,
    onOpenFile: files
      ? (file: { root: string; path: string }) => {
          if (shell.profileShown) shell.closeProfile()
          shell.openFile({ sessionId: run, reference: file.path, rootId: file.root })
        }
      : undefined,
  }
  const action = result.outcome === 'failed' || result.outcome === 'interrupted' ? failureAction(result.failure?.code) : undefined
  const { snapshot, access } = shell
  if (
    action === 'retry'
    && access.scopes.has('view')
    && access.scopes.has('run')
    && snapshot.device.dataScope === 'all'
    && reachesHost(shell.connection)
  ) {
    const schedule = snapshot.automations?.find(item => item.id === result.automationId)
    if (schedule && (schedule.customAgentId ?? GENERAL_AGENT_ID) === result.owner)
      return (
        <RetryableResult
          key={JSON.stringify([snapshotAuthority(snapshot), result.id, schedule.revision])}
          {...card}
          schedule={schedule}
          guarded={shell.catalog?.features?.automationResultRetry === true}
          deviceId={snapshot.device.id}
          refresh={shell.refresh}
        />
      )
  }
  const nextStep =
    (action === 'harness' || action === 'providers') && shell.owner
      ? { label: FAILURE_ACTION_LABEL[action], run: () => shell.openSettings(action === 'harness' ? 'engines' : 'providers') }
      : undefined
  return <ResultCard {...card} nextStep={nextStep} />
}

/** The result cards of an open topic of 我的 Agent, each where its run settled: what the Transcript's `placed` takes. */
export function useTopicResults(
  shell: ResultShell,
  detail: TaskDetail | null,
): ((turns: ReadonlyArray<{ key: string; at: number | undefined }>) => ReadonlyMap<string, ReactNode>) | undefined {
  const results = detail?.results
  const owner = results?.[0]?.owner
  return useMemo(() => {
    if (!results?.length || owner === undefined) return undefined
    return (turns: ReadonlyArray<{ key: string; at: number | undefined }>) =>
      new Map(
        [...placeByTime(turns, results)].map(([key, items]) => [
          key,
          <ResultStack key={`results:${key}`} shell={shell} owner={owner} results={items} />,
        ]),
      )
  }, [results, owner, shell])
}
