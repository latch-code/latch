import { useEffect, useState } from 'react'
import type { GitPrFollow, PrFollowRestriction } from '@latch-code/protocol'
import { Button, SegmentedControl, WaitingGlyph } from '@latch-code/ui'
import { prNoticeCache } from '../../core/sessionCache.ts'
import { errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy, formatNumber } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    harness: '此 Harness 的工具权限无法限制到无人值守等级，只能提醒。',
    scope: '此设备的权限或授权有效期只允许提醒。',
    session: '只有普通代码会话可自动续办。',
    configuration: '模型、项目或插件配置目前不能用于自动续办。',
    mode: '跟进方式',
    remind: '只提醒',
    auto: '自动续办',
    remindDetail: '关面板后也会继续跟进。有新评审、评论或检查失败时，在这条会话里提醒你。',
    autoDetail: '新反馈会发回这条会话。权限允许且会话空闲时，自动开始一轮。',
    start: '开始跟进',
    following: (mode: string) => `正在跟进 · ${mode}`,
    sent: '已发到原会话',
    busy: '会话有待处理的工作，由你继续',
    policy: '当前权限或 Harness 需要你继续',
    changed: '分支、提交或授权已变化，由你继续',
    unknown: '自动发送结果未知，已暂停自动续办',
    stop: '停止跟进',
    retry: '重试同一请求',
    open: '查看反馈',
    notice: 'PR 有新反馈',
    comments: (comments: number) => `${formatNumber(comments)} 条评审或评论`,
    failures: (failures: number) => `${formatNumber(failures)} 项检查失败`,
  },
  {
    harness: 'This harness cannot enforce the unattended tool policy. Notifications are available.',
    scope: 'The device permissions or authorization lifetime only allow notifications.',
    session: 'Automatic follow-up is available in ordinary Code sessions.',
    configuration: 'The current model, project or plugin configuration does not allow automatic follow-up.',
    mode: 'How to follow',
    remind: 'Notify',
    auto: 'Continue',
    remindDetail: 'Keeps following after you close the panel. New reviews, comments and failed checks appear in this conversation.',
    autoDetail: 'New feedback is sent to this conversation. A turn starts by itself when its permissions allow it and it is idle.',
    start: 'Start following',
    following: (mode: string) => `Following · ${mode}`,
    sent: 'Sent to this conversation',
    busy: 'Session has pending work. Continue manually.',
    policy: 'The current permissions or harness require a manual follow-up.',
    changed: 'Branch, commit, or authorization changed. Continue manually.',
    unknown: 'Delivery is unconfirmed. Automatic follow-up paused.',
    stop: 'Stop following',
    retry: 'Retry same request',
    open: 'Review feedback',
    notice: 'PR update',
    comments: (comments: number) => `${formatNumber(comments)} reviews or comments`,
    failures: (failures: number) => `${formatNumber(failures)} failed checks`,
  },
)

type FollowMode = 'remind' | 'auto'

type Change = { requestId: string; revision: string | null; enabled: boolean; number: number; automatic?: boolean }

export function PrFollowControl({
  sessionId,
  number,
  value,
  restriction,
  disabled,
  reload,
}: {
  sessionId: string
  number: number
  value?: GitPrFollow | undefined
  restriction?: PrFollowRestriction | undefined
  disabled: boolean
  reload: () => void
}) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState<Change>()
  const [mode, setMode] = useState<FollowMode>('remind')
  const chosen: FollowMode = restriction ? 'remind' : mode
  const post = async (automatic = false) => {
    if (busy || disabled) return
    const change = pending ?? { requestId: newRequestId(), revision: value?.revision ?? null, enabled: !value?.enabled, number, automatic }
    setBusy(true)
    setProblem('')
    try {
      await api(`tasks/${encodeURIComponent(sessionId)}/git/pr/follow`, { method: 'POST', body: change, timeoutMs: 90_000 })
      setPending(undefined)
    } catch (cause) {
      setPending(isUncertain(cause) ? change : undefined)
      setProblem(errorMessage(cause))
    } finally {
      setBusy(false)
      reload()
    }
  }
  const following = value?.enabled ? (value.automatic ? 'auto' : 'remind') : undefined
  // One line under the control says what the shown mode does; nothing hides it behind a hover.
  const shown: FollowMode = following ?? chosen
  return (
    <div className="delivery-follow">
      <div className="delivery-section-head">
        {following ? (
          <span className="delivery-follow-state">{COPY.following(COPY[following])}</span>
        ) : (
          !pending && (
            <SegmentedControl<FollowMode>
              size="xs"
              label={COPY.mode}
              value={chosen}
              disabled={disabled || busy}
              options={[
                { value: 'remind', label: COPY.remind },
                {
                  value: 'auto',
                  label: COPY.auto,
                  disabled: restriction !== undefined,
                  ...(restriction ? { title: COPY[restriction] } : {}),
                },
              ]}
              onValueChange={setMode}
            />
          )
        )}
        <Button size="xs" variant="ghost" disabled={disabled || busy} onClick={() => void post(!following && chosen === 'auto')}>
          {pending ? COPY.retry : following ? COPY.stop : COPY.start}
        </Button>
      </div>
      {!pending && <p className="delivery-follow-detail">{shown === 'auto' ? COPY.autoDetail : COPY.remindDetail}</p>}
      {restriction && (!value?.enabled || value.automatic) && <p className="delivery-follow-detail">{COPY[restriction]}</p>}
      {problem && (
        <p className="delivery-follow-detail" role="alert">
          {problem}
        </p>
      )}
    </div>
  )
}

/** The reminder's words, each count only when there is one to tell. */
export function noticeWords(notice: { comments: number; failures: number }): { comments?: string; failures?: string } {
  return {
    ...(notice.comments > 0 ? { comments: COPY.comments(notice.comments) } : {}),
    ...(notice.failures > 0 ? { failures: COPY.failures(notice.failures) } : {}),
  }
}

type Notice = NonNullable<GitPrFollow['notice']>

/** What the followed PR of the session in view has to tell, and the press that puts it away for this visit. */
export function usePrFollowNotice(sessionId: string | null, enabled: boolean): { notice?: Notice; dismiss: () => void } {
  const api = useApi()
  const key = `${sessionId}\0${api.scope}`
  const [held, setHeld] = useState(() => ({ key, notice: prNoticeCache.get(key), dismissed: '' }))
  if (held.key !== key) setHeld({ key, notice: prNoticeCache.get(key), dismissed: '' })
  useEffect(() => {
    if (!enabled || sessionId === null) return undefined
    let controller: AbortController | undefined
    const tell = (notice: Notice | undefined) => {
      if (notice) prNoticeCache.set(key, notice)
      else prNoticeCache.delete(key)
      setHeld(before => (before.key === key ? { ...before, notice } : before))
    }
    const load = async () => {
      if (document.visibilityState !== 'visible' || controller) return
      const request = new AbortController()
      controller = request
      try {
        const { follow } = await api<{ follow: GitPrFollow | null }>(`tasks/${encodeURIComponent(sessionId)}/git/pr/follow`, {
          signal: request.signal,
        })
        if (!request.signal.aborted) tell(follow?.notice)
      } catch (cause) {
        // A read that did not get through says nothing new; one the Host refused takes back what it told.
        if (!request.signal.aborted && !isUncertain(cause)) tell(undefined)
      } finally {
        if (controller === request) controller = undefined
      }
    }
    void load()
    const timer = setInterval(() => void load(), 30_000)
    const visible = () => void load()
    document.addEventListener('visibilitychange', visible)
    return () => {
      clearInterval(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', visible)
    }
  }, [api, enabled, sessionId, key])
  const dismiss = () => setHeld(before => ({ ...before, dismissed: before.notice?.at ?? '' }))
  const notice = enabled && held.key === key && held.notice?.at !== held.dismissed ? held.notice : undefined
  return { ...(notice ? { notice } : {}), dismiss }
}

/**
 * Over the end of the conversation, above the input: it is read after the session is drawn, and moves nothing. The
 * conversation takes `data-pr-notice` with it and scrolls that much further (layout.css).
 */
export function PrFollowNotice({ notice, onOpen }: { notice: Notice; onOpen: () => void }) {
  const words = noticeWords(notice)
  return (
    <div className="composer-stop pr-follow-notice" data-tone="warn" role="status">
      <WaitingGlyph size={14} aria-hidden="true" />
      <span>
        {COPY.notice}
        {words.comments && ` · ${words.comments}`}
        {words.failures && (
          <>
            {' · '}
            <span data-tone="err">{words.failures}</span>
          </>
        )}
        {notice.outcome && ` · ${COPY[notice.outcome]}`}
      </span>
      <Button size="xs" onClick={onOpen}>
        {COPY.open}
      </Button>
    </div>
  )
}
