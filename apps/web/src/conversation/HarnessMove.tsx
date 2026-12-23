import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import type { AppSnapshot, HarnessInfo, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { ArrowRight, ArrowRightLeft } from 'lucide-react'
import { Button, Icon, SegmentedControl, Spinner } from '@latch-code/ui'
import { errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { isMissingTask, snapshotAuthority } from '../core/useHarness.ts'
import { defineCopy } from '../core/i18n.ts'
import { HarnessTile } from '../components/BrandTile.tsx'
import { Transcript } from '../components/Transcript.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { harnessName } from '../core/harnessName.ts'

const COPY = defineCopy(
  {
    moved: '换了 Harness',
    pending: '下一条消息起换过去',
    carried: (turns: number) => `带着前 ${turns} 轮的记录`,
    briefed: (from: string) => `带着 ${from} 写的交接说明`,
    resumed: (to: string) => `${to} 接上它之前的会话`,
    carry: '带过去',
    record: '全文记录',
    brief: '交接说明',
    recordSize: (turns: number, size: string) => `${turns} 轮 · 约 ${size}`,
    writeBrief: (from: string) => `让 ${from} 写交接说明`,
    writing: (from: string) => `${from} 正在写…`,
    written: '已写好，就是上面最后一条回复',
    rewrite: '重写',
    briefCost: '会在原会话里多跑一轮',
    notWritten: '没写成',
    briefFailed: (reason: string) => `没写成：${reason}`,
    /** What the Harness being left is asked for when the person wants a note instead of the record. */
    briefPrompt: [
      '请为接手这件事的另一个 Agent 写一份交接说明。对方看不到这场对话，只能读到这份说明和项目里的文件。按下面的顺序写，没有内容的项省略：',
      '1. 目标：人要做成什么；人的要求和限制照原话引用。',
      '2. 现状：已经做完的，各附证据（文件、命令和结果）；分清已验证的和推测的。',
      '3. 决定：关键决定和原因；试过又放弃的做法和原因。',
      '4. 位置：相关的文件、函数和命令，写成能直接打开或运行的路径。',
      '5. 未决：还没解决的问题，需要人回答的问题。',
      '6. 下一步：接手后先做的一件具体的事。',
      '不超过 1500 字。不贴大段代码、日志或差异，写路径和命令；不写密钥、令牌、密码等凭据。用这场对话的语言写。只写说明本身，不要调用工具，不要改动任何文件。',
    ].join('\n'),
    noFiles: '附件与图片不会跟过去',
    thousand: (value: string) => `${value} 千字`,
    chars: (value: number) => `${value} 字`,
    said: (from: string, to: string) => `从 ${from} 换到 ${to}`,
    earlier: '读取更早的记录',
    loading: '正在读取之前的记录…',
    gone: '当前无法查看之前的记录',
    readFailed: '读取之前的记录失败',
    retry: '重新读取',
    repeated: '更早的记录重复指向已显示的会话',
    cancel: '取消',
  },
  {
    moved: 'Harness changed',
    pending: 'Moves with the next message',
    carried: (turns: number) => (turns === 1 ? 'With the record of 1 turn' : `With the record of ${turns} turns`),
    briefed: (from: string) => `With the handoff note ${from} wrote`,
    resumed: (to: string) => `${to} goes on from its earlier session`,
    carry: 'Goes across',
    record: 'Full record',
    brief: 'Handoff note',
    recordSize: (turns: number, size: string) => `${turns} ${turns === 1 ? 'turn' : 'turns'} · about ${size}`,
    writeBrief: (from: string) => `Have ${from} write a handoff note`,
    writing: (from: string) => `${from} is writing…`,
    written: 'Written: it is the last reply above',
    rewrite: 'Rewrite',
    briefCost: 'Runs one more turn in the session being left',
    notWritten: 'Not written',
    briefFailed: (reason: string) => `Not written: ${reason}`,
    briefPrompt: [
      'Write a handoff note for another agent taking over this work. It cannot see this conversation: it reads only this note and the project’s files. Use this order and leave out empty items:',
      '1. Goal: what the person wants done; quote their requirements and constraints word for word.',
      '2. State: what is done, each with its evidence (files, commands and their results); keep what is verified apart from what is assumed.',
      '3. Decisions: the key decisions and why; approaches tried and dropped, and why.',
      '4. Where: the relevant files, functions and commands, as paths that can be opened or run.',
      '5. Open: unresolved problems, and questions only the person can answer.',
      '6. Next: the one concrete thing to do first.',
      'At most 800 words. No long code, logs or diffs: give the path or the command. No keys, tokens, passwords or other credentials. Write in the language of this conversation. Write only the note: call no tools and change no files.',
    ].join('\n'),
    noFiles: 'Attachments and pictures do not go across',
    thousand: (value: string) => `${value}k characters`,
    chars: (value: number) => `${value} characters`,
    said: (from: string, to: string) => `From ${from} to ${to}`,
    earlier: 'Load earlier conversation',
    loading: 'Loading earlier conversation…',
    gone: 'The earlier conversation is unavailable',
    readFailed: 'Could not load the earlier conversation',
    retry: 'Try again',
    repeated: 'The earlier record points back to a conversation already shown',
    cancel: 'Cancel',
  },
)

interface Side {
  name: string
  harness?: HarnessInfo | undefined
}

/** The Harness a conversation left, as this computer lists it now; one no longer listed is said by its ID. */
function movedSide(harnesses: readonly HarnessInfo[] | undefined, id: string): Side {
  const harness = harnesses?.find(item => item.id === id)
  return harness ? { name: harnessName(harness), harness } : { name: id }
}

/**
 * Where a conversation went on with another Harness, as a passing from one to the other: the Harness it left on the
 * left, the one that took over on the right, and a short track between them along which three marks travel left to
 * right (the record going across). The marks travel while the move is `pending` (chosen, not sent yet) and once when
 * the line first appears; after that, and with reduced motion, they stand still along the track.
 */
export function MoveLine({
  from,
  to,
  turns,
  brief,
  resumed,
  pending,
  onCancel,
}: {
  from: Side
  to: Side
  /** It came back to a Harness it had left, which went on from its own record of its earlier session. */
  resumed?: boolean | undefined
  /** Only the note the one it left wrote went across. */
  brief?: boolean | undefined
  /** How many turns of the conversation went across. */
  turns?: number | undefined
  pending?: boolean
  onCancel?: () => void
}) {
  return (
    <div className="move-line" role="separator" data-pending={pending ? '' : undefined} aria-label={COPY.said(from.name, to.name)}>
      <div className="move-card">
        <span className="move-side">
          {from.harness ? <HarnessTile harness={from.harness} size={20} /> : <Icon icon={ArrowRightLeft} size={14} />}
          <span className="move-name">
            <VisibleText text={from.name} />
          </span>
        </span>
        <span className="move-track" aria-hidden="true">
          <span className="move-dot" />
          <span className="move-dot" />
          <span className="move-dot" />
          <Icon icon={ArrowRight} size={12} className="move-arrow" />
        </span>
        <span className="move-side is-next">
          {to.harness && <HarnessTile harness={to.harness} size={20} />}
          <span className="move-name">
            <VisibleText text={to.name} />
          </span>
        </span>
      </div>
      <p className="move-note">
        {pending
          ? COPY.pending
          : resumed
            ? COPY.resumed(to.name)
            : brief
              ? COPY.briefed(from.name)
              : turns
                ? COPY.carried(turns)
                : COPY.moved}
        {pending && onCancel && (
          <button type="button" className="move-cancel" onClick={onCancel}>
            {COPY.cancel}
          </button>
        )}
      </p>
    </div>
  )
}

interface CarryOptions {
  brief: boolean
  canWrite: boolean
  onRecord: (upToMessageId: string) => void
  onBrief: (messageId: string) => void
}

interface MoveHistoryProps {
  carry?: CarryOptions
  fork: Pick<NonNullable<TaskSummary['forkOf']>, 'taskId' | 'moved' | 'brief'> & { turn?: number }
  harnesses: readonly HarnessInfo[] | undefined
  to: Side
  resumed?: boolean | undefined
  pending?: boolean
  onCancel?: () => void
}

export function MoveHistory({ snapshot, currentId, ...props }: MoveHistoryProps & { snapshot: AppSnapshot; currentId?: string }) {
  const listed = useMemo(() => new Map(snapshot.tasks.map(task => [task.id, task])), [snapshot.tasks])
  const visited = useMemo(() => (currentId ? { id: currentId, parent: undefined } : undefined), [currentId])
  return (
    <MoveRecord
      key={JSON.stringify([snapshotAuthority(snapshot), currentId, props.fork.taskId])}
      {...props}
      listed={listed}
      complete={snapshot.tasksComplete === true}
      instanceId={snapshot.instanceId}
      visited={visited}
    />
  )
}

/** A segment is read only when mounted. Keeping the next link lets a person reach any depth, one request at a time. */
interface MoveAncestor {
  id: string
  parent: MoveAncestor | undefined
}

type HistoryAccess = {
  listed: ReadonlyMap<string, TaskSummary>
  complete: boolean
  instanceId: string
  visited: MoveAncestor | undefined
}

function MoveRecord({ fork, harnesses, to, resumed, pending, onCancel, carry, ...access }: MoveHistoryProps & HistoryAccess) {
  const from = movedSide(harnesses, fork.moved?.from ?? '')
  const line = (
    <MoveLine
      from={from}
      to={to}
      turns={fork.turn}
      brief={fork.brief}
      resumed={resumed}
      {...(pending ? { pending } : {})}
      {...(onCancel ? { onCancel } : {})}
    />
  )
  const repeated = access.visited?.id === fork.taskId
  if (repeated || (access.complete && !access.listed.has(fork.taskId)))
    return (
      <>
        <p className="move-gone">{repeated ? COPY.repeated : COPY.gone}</p>
        {line}
      </>
    )
  return <MoveSource {...access} id={fork.taskId} from={from} harnesses={harnesses} line={line} carry={carry} />
}

function MoveSource({
  id,
  from,
  harnesses,
  line,
  carry,
  ...access
}: {
  id: string
  from: Side
  harnesses: readonly HarnessInfo[] | undefined
  line: ReactNode
  carry: CarryOptions | undefined
} & HistoryAccess) {
  const api = useApi()
  const [source, setSource] = useState<TaskDetail | 'missing' | 'failed'>()
  const [attempt, setAttempt] = useState(0)
  const [opened, setOpened] = useState(false)
  const { instanceId, visited } = access
  const current = useMemo(() => ({ id, parent: visited }), [id, visited])
  const earlier = typeof source === 'object' ? source.summary.forkOf : undefined
  const repeated = useMemo(() => {
    if (!earlier?.moved) return false
    for (let link: MoveAncestor | undefined = current; link; link = link.parent) {
      if (link.id === earlier.taskId) return true
    }
    return false
  }, [current, earlier])
  useEffect(() => {
    const controller = new AbortController()
    api<TaskDetail>(`tasks/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(detail => {
        if (!controller.signal.aborted)
          setSource(detail.summary.id === id && (!detail.sync || detail.sync.instanceId === instanceId) ? detail : 'failed')
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setSource(isMissingTask(error) ? 'missing' : 'failed')
      })
    return () => controller.abort()
  }, [id, instanceId, attempt, api])

  const transcript = useMemo(
    () =>
      typeof source === 'object' && (
        <Transcript detail={source} approvals={[]} harnessName={from.name} harness={from.harness} observeStream={false} />
      ),
    [source, from.name, from.harness],
  )
  if (typeof source !== 'object') {
    return (
      <>
        <p className="move-gone" role="status">
          {source === 'failed' ? (
            <>
              {COPY.readFailed}{' '}
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setSource(undefined)
                  setAttempt(value => value + 1)
                }}>
                {COPY.retry}
              </Button>
            </>
          ) : source === 'missing' ? (
            COPY.gone
          ) : (
            COPY.loading
          )}
        </p>
        {line}
      </>
    )
  }
  return (
    <>
      {earlier?.moved
        && (repeated ? (
          <p className="move-gone">{COPY.repeated}</p>
        ) : opened ? (
          <MoveRecord
            key={earlier.taskId}
            fork={earlier}
            harnesses={harnesses}
            to={from}
            {...access}
            visited={current}
            resumed={source.messages.find(message => message.role === 'user')?.nativeFork === true}
          />
        ) : (
          <div className="move-gone">
            <Button size="xs" variant="ghost" onClick={() => setOpened(true)}>
              {COPY.earlier}
            </Button>
          </div>
        ))}
      <div className="move-history">{transcript}</div>
      {line}
      {carry && (
        <MoveCarry
          {...carry}
          from={from.name}
          detail={source}
          setDetail={setSource}
          latest={access.listed.get(id)}
          instanceId={instanceId}
        />
      )}
    </>
  )
}

/**
 * The page a conversation is in while it waits to go on with another Harness: what was said so far, scrolling, kept at
 * its end as the record loads, so the line that says where the next message goes stands right over the input.
 */
export function MovingThread({ children }: { children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const box = scroller.current
    const inner = content.current
    if (!box || !inner) return
    let following = true
    const track = () => {
      following = box.scrollHeight - box.clientHeight - box.scrollTop <= 4
    }
    const toEnd = () => {
      if (following) box.scrollTop = box.scrollHeight
    }
    toEnd()
    const observer = new ResizeObserver(toEnd)
    observer.observe(inner)
    box.addEventListener('scroll', track)
    return () => {
      observer.disconnect()
      box.removeEventListener('scroll', track)
    }
  }, [])
  return (
    <div className="code-home-thread" data-backdrop-clear="" ref={scroller}>
      <div className="code-home-thread-content" ref={content}>
        {children}
      </div>
    </div>
  )
}

const sizeText = (chars: number) => (chars < 1000 ? COPY.chars(chars) : COPY.thousand((chars / 1000).toFixed(chars < 10_000 ? 1 : 0)))

/** The Host's limits for the record (`FORK_LIMITS` in its `forks.ts`), for the size shown here, which is an estimate. */
const RECORD_LIMITS = { record: 200_000, toolOutput: 2_000, plan: 8_000 } as const

/**
 * What the record up to `upTo` holds, as the Host writes it: from the last new context, each tool's result and plan cut
 * to their limits, the whole to its own; the line labels it adds are not counted.
 */
function recordOf(detail: TaskDetail, upTo: string | undefined) {
  let turns = 0
  let chars = 0
  let files = false
  for (const message of detail.messages) {
    if (message.role === 'user') {
      if (!message.steered) turns++
      if (message.freshContext) {
        chars = 0
        files = false
      }
    }
    chars +=
      message.role === 'tool'
        ? Math.min((message.tool ? (message.tool.output ?? '') : message.text).length, RECORD_LIMITS.toolOutput)
          + Math.min(message.tool?.plan?.length ?? 0, RECORD_LIMITS.plan)
        : message.text.length
    if (message.attachments?.length) files = true
    if (message.id === upTo) break
  }
  return { turns, chars: Math.min(chars, RECORD_LIMITS.record), files }
}

/**
 * Under the waiting line: what goes across with the next message. The whole record (how many turns, about how long), or
 * a note the Harness being left writes now, in its own session, where the person reads it before sending. Writing it is
 * one more turn there, said plainly; the note is then the session's last reply and the only thing that goes across.
 */
function MoveCarry({
  detail,
  setDetail,
  latest,
  instanceId,
  from,
  brief,
  canWrite,
  onRecord,
  onBrief,
}: CarryOptions & {
  from: string
  detail: TaskDetail
  setDetail: (next: TaskDetail) => void
  latest: TaskSummary | undefined
  instanceId: string
}) {
  const api = useApi()
  const sourceId = detail.summary.id
  const listed = useRef(latest)
  useEffect(() => {
    listed.current = latest
  }, [latest])
  const [mode, setMode] = useState<'record' | 'brief'>(brief ? 'brief' : 'record')
  const [writing, setWriting] = useState(false)
  const [failed, setFailed] = useState<string>()
  const alive = useMounted()
  /** Where the record ends: the last message before a note was first asked for, so the asking is not part of it. */
  const recordAt = useRef<string>(undefined)
  const at = recordAt.current
  const record = useMemo(() => recordOf(detail, at), [detail, at])
  const toRecord = () => {
    const at = recordAt.current ?? detail.messages.at(-1)?.id
    setMode('record')
    if (at) onRecord(at)
  }
  async function write() {
    setWriting(true)
    setFailed(undefined)
    recordAt.current ??= detail.messages.at(-1)?.id
    /** Why no note came: the Host's own words, or none. Set only when the attempt is over without one. */
    let failure: string | undefined
    try {
      const before = detail.messages.length
      await api(`tasks/${encodeURIComponent(sourceId)}/prompt`, {
        method: 'POST',
        body: { prompt: COPY.briefPrompt, requestId: newRequestId() },
      })
      // The Host is the authority on when the turn ended: its record is read until it rests with a new reply.
      for (let tries = 0; ; tries++) {
        if (!alive.current) return
        if (tries >= 600) {
          failure = ''
          break
        }
        await new Promise(done => setTimeout(done, 1000))
        if (!alive.current) return
        // A fresh list can tell us the note is still being written without downloading the whole record.
        // Recheck occasionally in case the subscription missed its settlement.
        const status = listed.current?.status
        if ((status === 'running' || status === 'waiting-approval') && tries % 15 !== 14) continue
        const next = await api<TaskDetail>(`tasks/${encodeURIComponent(sourceId)}`)
        if (next.summary.id !== sourceId || (next.sync && next.sync.instanceId !== instanceId)) {
          failure = ''
          break
        }
        if (next.summary.status === 'running' || next.summary.status === 'waiting-approval') continue
        if (!alive.current) return
        setDetail(next)
        const said = next.messages.slice(before)
        const reply = next.messages.at(-1)
        // Only a turn that finished: half a note, from a turn that failed or was stopped, is not one.
        const finished =
          (next.summary.runOutcome === undefined || next.summary.runOutcome === 'completed')
          && reply?.state !== 'failed'
          && reply?.state !== 'cancelled'
          && !reply?.interrupted
        if (said.length && reply?.role === 'assistant' && reply.text.trim() && finished) {
          onBrief(reply.id)
          return
        }
        // The turn ended without a note (out of quota, the Harness failed…): the note that says why, when there is one.
        failure = said.findLast(message => message.role === 'system')?.text.trim() ?? ''
        break
      }
    } catch (error) {
      failure = errorMessage(error)
    } finally {
      if (alive.current) setWriting(false)
    }
    // Without a note the record goes across, and the control says so.
    if (failure !== undefined && alive.current) {
      const reason = failure.replace(/\s+/gu, ' ').slice(0, 160)
      setFailed(reason ? COPY.briefFailed(reason) : COPY.notWritten)
      toRecord()
    }
  }
  return (
    <div className="move-carry">
      <span className="move-carry-label">{COPY.carry}</span>
      <SegmentedControl
        label={COPY.carry}
        size="xs"
        value={mode}
        disabled={writing}
        options={[
          { value: 'record', label: COPY.record },
          { value: 'brief', label: COPY.brief },
        ]}
        onValueChange={next => {
          if (next === 'record') toRecord()
          else setMode(next)
        }}
      />
      {mode === 'record' ? (
        <span className="move-carry-note">{COPY.recordSize(record.turns, sizeText(record.chars))}</span>
      ) : writing ? (
        <span className="move-carry-note">
          <Spinner size={12} />
          {COPY.writing(from)}
        </span>
      ) : brief ? (
        <span className="move-carry-note">
          {COPY.written}
          {canWrite && (
            <Button size="xs" variant="ghost" onClick={() => void write()}>
              {COPY.rewrite}
            </Button>
          )}
        </span>
      ) : (
        <span className="move-carry-note">
          <Button size="xs" variant="outline" disabled={!canWrite} onClick={() => void write()}>
            {COPY.writeBrief(from)}
          </Button>
          {COPY.briefCost}
        </span>
      )}
      {failed && <span className="move-carry-note is-failed">{failed}</span>}
      {record.files && <span className="move-carry-note is-aside">{COPY.noFiles}</span>}
    </div>
  )
}
