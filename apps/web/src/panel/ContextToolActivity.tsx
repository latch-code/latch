import type { ContextPanelToolCount, ContextPanelToolDetail, SessionContext } from '@latch-code/protocol'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { formatDuration } from '../format.ts'

const COPY = defineCopy(
  {
    title: '会话工具调用',
    unknown: '未命名工具',
    empty: '会话中还没有工具调用记录。',
    calls: (n: number) => `共 ${formatNumber(n)} 次`,
    failed: (n: number) => `${formatNumber(n)} 次失败`,
    longest: (time: string) => `单次最长实测 ${time}`,
    totalTime: (time: string) => `累计 ${time}`,
    jumpFailed: '定位失败',
    jumpSlowest: '定位最慢',
    more: (n: number) => `其余 ${formatNumber(n)} 种工具`,
  },
  {
    title: 'Tool calls in this chat',
    unknown: 'Unnamed tool',
    empty: 'No tool calls recorded in this chat yet.',
    calls: (n: number) => plural(n, { one: '{n} call', other: '{n} calls' }),
    failed: (n: number) => plural(n, { one: '{n} failure', other: '{n} failures' }),
    longest: (time: string) => `Longest measured call ${time}`,
    totalTime: (time: string) => `Total ${time}`,
    jumpFailed: 'View failure',
    jumpSlowest: 'View slowest',
    more: (n: number) => plural(n, { one: '{n} more tool', other: '{n} more tools' }),
  },
)

type ToolRowItem = ContextPanelToolCount | ContextPanelToolDetail
const isDetail = (item: ToolRowItem): item is ContextPanelToolDetail => 'totalMs' in item

function ToolRows({
  groups,
  total,
  revealTool,
}: {
  groups: readonly ToolRowItem[]
  total: number
  revealTool?: ((ref: string) => void) | undefined
}) {
  return (
    <ul className="context-tool-rows">
      {groups.map((group, index) => {
        const duration = formatDuration(group.longestMs)
        const detail = isDetail(group) ? group : undefined
        const totalDuration = detail && detail.calls > 1 && detail.totalMs > detail.longestMs ? formatDuration(detail.totalMs) : undefined
        const showFailedJump = Boolean(revealTool && detail?.failedRef && group.failed > 0)
        const showSlowestJump = Boolean(revealTool && detail?.longestRef && duration)
        return (
          <li key={`${group.name}-${index}`}>
            <bdi title={group.name || COPY.unknown}>{group.name || COPY.unknown}</bdi>
            <span className="context-tool-track" aria-hidden="true">
              <i style={{ width: `${(100 * (group.calls - group.failed)) / total}%` }} />
              {group.failed > 0 && <i className="context-tool-failure" style={{ width: `${(100 * group.failed) / total}%` }} />}
            </span>
            <span>{formatNumber(group.calls)}</span>
            {(group.failed > 0 || duration) && (
              <small>
                {group.failed > 0 && <span className="context-tool-failed-count">{COPY.failed(group.failed)}</span>}
                {group.failed > 0 && duration && ' · '}
                {duration && COPY.longest(duration)}
              </small>
            )}
            {(totalDuration || showFailedJump || showSlowestJump) && (
              <div className="context-tool-jumps">
                {totalDuration && <span className="context-tool-total-ms">{COPY.totalTime(totalDuration)}</span>}
                {showFailedJump && (
                  <button
                    type="button"
                    className="context-inline-jump context-inline-jump-err"
                    onClick={() => revealTool!(detail!.failedRef!)}>
                    {COPY.jumpFailed}
                  </button>
                )}
                {showSlowestJump && (
                  <button type="button" className="context-inline-jump" onClick={() => revealTool!(detail!.longestRef!)}>
                    {COPY.jumpSlowest}
                  </button>
                )}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

export function ContextToolActivity({
  tools: { groups, total, failures },
  toolDetails,
  revealTool,
}: {
  tools: SessionContext['tools']
  toolDetails?: SessionContext['toolDetails']
  revealTool?: ((ref: string) => void) | undefined
}) {
  useLocale()
  const rows: readonly ToolRowItem[] = toolDetails && toolDetails.length > 0 ? toolDetails : groups
  return (
    <section className="context-tool-activity">
      <header>
        <h3>{COPY.title}</h3>
        {total > 0 && (
          <span>
            {COPY.calls(total)}
            {failures > 0 && ` · ${COPY.failed(failures)}`}
          </span>
        )}
      </header>
      {total ? <ToolRows groups={rows.slice(0, 4)} total={total} revealTool={revealTool} /> : <p>{COPY.empty}</p>}
      {rows.length > 4 && (
        <details>
          <summary>{COPY.more(rows.length - 4)}</summary>
          <ToolRows groups={rows.slice(4)} total={total} revealTool={revealTool} />
        </details>
      )}
    </section>
  )
}
