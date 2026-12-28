import { useEffect, useMemo, useRef, useState } from 'react'
import { CalendarClock, Check, ChevronRight, GitBranch, Gauge, History, RotateCcw, ShieldCheck } from 'lucide-react'
import type {
  LatchWorktree,
  ProjectGovernanceChange,
  ProjectGovernanceDetail,
  ProjectPractice,
  WorktreeBatchRemovalResult,
} from '@latch-code/protocol'
import { Button, Dialog, Meter } from '@latch-code/ui'
import { listedAgents } from '../agents/model.ts'
import { projectTimeStamp } from '../agents/projectWork.ts'
import { batchRemovalWords, worktreeTierBadge } from '../components/RemoveWorktreeDialog.tsx'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { projectRequestStorage } from '../core/projectRequestStorage.ts'
import { useGovernance } from './projectGovernanceWrites.ts'
import { ProjectRoutineManager, type RoutineTarget } from './ProjectRoutines.tsx'
import type { ShellState } from './useShellLayout.tsx'
import '../styles/lazy/project-governance.css'

const COPY = defineCopy(
  {
    restricted: '只有具备全部数据权限的设备可以查看项目治理。',
    unavailable: '当前电脑暂不支持项目治理。',
    offline: '电脑已断开连接，重新连接后可核对设置。',
    reading: '正在核对项目治理设置…',
    reload: '重新读取',
    review: '请先核对上一次操作的结果。',
    reviewOp: (label: string) => '上次「' + label + '」结果未知，请先用原请求核对。',
    retry: '原号重试',
    drop: '放弃重试',
    keep: '保留请求',
    dropDetail: '放弃后不再保留这个请求。已经保存的更改仍会生效。',
    limits: '并发与预算',
    members: '并行成员上限',
    limit: '月度预算（美元）',
    noLimit: '不限',
    save: '保存限制',
    month: '本月已用',
    estimated: '仅统计已记录的美元用量。',
    unpriced: (n: number) => '另有 ' + formatNumber(n) + ' 次请求没有美元报价。',
    spent: '预算已达上限，暂停项目的定时运行和由 GitHub 事件触发的自动开始。统筹每次派活都需要你确认。',
    scope: '同项目的团队共用并行名额，超出时排队。不限制你主动开启的会话。',
    invalid: '请填写 0.01 至 1,000,000 之间的预算，或留空取消上限。',
    worktrees: '项目工作树',
    inspect: '核对工作树',
    active: '使用中',
    archived: '已归档',
    leftover: '未关联',
    none: '未发现 Latch 管理的工作树。',
    clean: '回收空白与已合并工作树',
    cleanHelp: '只回收未关联或已归档的干净工作树，并删除可安全删除的分支。保留会话记录、未提交的改动和未合并的提交。',
    unknown: '回收结果还没确认。可核对原回执或重新读取工作树列表。核对不会再次回收。',
    lookup: '核对原回执',
    inspectOnly: '回收结果还没确认。这台电脑暂不支持核对原回执，请重新读取工作树列表。',
    discardCleanup: '放弃后将不再核对本次回收。已经移除的工作树不会恢复，仍在处理的回收也不会停止。',
    cancel: '取消',
    confirm: '确认回收',
    script: '默认停用仓库脚本。可在单仓根目录提交 latch-worktree-setup.sh，再到这里核对指纹。',
    setupInfo:
      '启用后，仅此本机设备在团队新建的干净工作树中自动执行已核对脚本。脚本由 /bin/sh 以你的系统身份运行，可读写本机文件、使用网络。请先审阅脚本和依赖。',
    approve: '在本机确认并启用',
    disable: '停用自动执行',
    enabled: '已核准当前版本',
    expired: '授权与当前设备、脚本或提交不匹配，已停止自动执行。',
    base: '基线提交',
    local: '需使用本机管理员设备确认。',

    blocked: '无法安全核对初始化脚本，已禁用执行。',
    fingerprint: '初始化脚本指纹',
    patrol: '项目值守',
    quiet: '无异常时不打扰',
    paused: '已暂停',
    on: '已启用',
    off: '已停用',
    empty: '尚未开启静默巡检。可在项目定时任务中设置。',
    manage: '查看定时任务',
    failed: '巡检未完成',
    result: '巡检需核对',
    propose: '提议核查',
    wake: 'GitHub 事件已触发值守',
    handover: '提议仅分享巡检时间和状态，或 GitHub 事件的触发时间。个人回复、代码和文件名不会共享，接纳前不会派活。',
    skill: '项目技能',
    who: '执行同事',
    candidate: '候选规则',
    original: '沿用原技能',
    activeRule: '当前生效',
    rehearse: '回放五组样例',
    adopt: '仅本项目采用',
    revert: '回退到原技能',
    revertHelp: '下一次派活将沿用原技能。本次回放记录和已派出的任务不变。',
    verification: '交付复核',
    recovery: '重试安全',
    recoveryRule: '写入结果未知时先查原回执。确认未送达才沿用原请求号重试，回执过期时保留草稿。',
    verificationRule: '交回前记录补丁、决议和测试输出。版本不同、自己复核或缺证据时，保持待复核。',
    recoveryCases: '已送达、状态未知、未送达、回执过期、请求号已变化',
    verificationCases: '完整证据、旧补丁、旧决议、本人复核、缺少证据',
    samples: '本地规则样例，不调用模型，不读取主对话。',
    passed: '样例通过',
    noAgent: '添加本地同事后可评估项目技能。',
    future: '仅用于后续本项目的回合、派活与核查。已开始的回合沿用原版本。',
    rework: '最近退回的补丁',
    reworkHint: '只参考返工批次，返工原文不会写入技能。',
  },
  {
    restricted: 'Full data access is required to view project safeguards.',
    unavailable: 'This computer does not support project safeguards.',
    offline: 'Reconnect to review these settings.',
    reading: 'Checking project safeguards…',
    reload: 'Refresh',
    review: 'Check the previous operation before continuing.',
    reviewOp: (label: string) => 'Outcome unknown for “' + label + '”. Check with the original request.',
    retry: 'Retry original',
    drop: 'Stop retrying',
    keep: 'Keep request',
    dropDetail: 'The original request will be forgotten. Previously saved changes will remain in effect.',
    limits: 'Concurrency and budget',
    members: 'Parallel members',
    limit: 'Monthly budget (USD)',
    noLimit: 'No limit',
    save: 'Save limits',
    month: 'Spent this month',
    estimated: 'Only recorded costs in USD are counted.',
    unpriced: (n: number) => formatNumber(n) + ' more requests have no USD price.',
    spent: 'Budget reached. Project schedules and starts on GitHub events are on hold. Each lead dispatch requires confirmation.',
    scope: 'Teams share project slots. Excess work waits in the queue. Your own sessions are unaffected.',
    invalid: 'Enter a budget from 0.01 to 1,000,000, or leave blank for no limit.',
    worktrees: 'Project worktrees',
    inspect: 'Inspect worktrees',
    active: 'In use',
    archived: 'Archived',
    leftover: 'Unlinked',
    none: 'No Latch worktrees found.',
    clean: 'Reclaim pristine and merged worktrees',
    cleanHelp:
      'Only clean unlinked or archived worktrees and branches safe to delete are removed. History, dirty trees and unmerged commits are kept.',
    unknown: 'Cleanup is unconfirmed. Check the original receipt or refresh the list. Checking will not remove worktrees.',
    lookup: 'Check original receipt',
    inspectOnly: 'Cleanup is unconfirmed. This computer cannot check the receipt. Refresh the worktree list.',
    discardCleanup: 'Stop checking this request? This will neither restore removed worktrees nor cancel cleanup in progress.',
    cancel: 'Cancel',
    confirm: 'Confirm cleanup',
    script:
      'Setup scripts are off by default. Commit latch-worktree-setup.sh at the root of a single repository, then review its fingerprint here.',
    setupInfo:
      'Only this local device will run the approved script in fresh, clean team worktrees. It runs via /bin/sh with your user account and can access files and the network. Review the script and its dependencies first.',
    approve: 'Confirm locally and enable',
    disable: 'Disable automatic execution',
    enabled: 'Current version approved',
    expired: 'Setup is suspended. The device, script or commit no longer matches.',
    base: 'Base commit',
    local: 'Approval requires a local admin device.',

    blocked: 'Setup script could not be verified safely. Execution is disabled.',
    fingerprint: 'Setup script fingerprint',
    patrol: 'Project watches',
    quiet: 'Quiet when idle',
    paused: 'Paused',
    on: 'Enabled',
    off: 'Off',
    empty: 'No quiet patrols yet. Configure one in project schedules.',
    manage: 'View schedules',
    failed: 'Incomplete patrol',
    result: 'Review patrol',
    propose: 'Propose review',
    wake: 'GitHub watch triggered',
    handover:
      'Only the patrol time and outcome or the time of the GitHub event will be shared. Private replies, code and filenames stay private. No automatic assignment.',
    skill: 'Project skills',
    who: 'Agent',
    candidate: 'Candidate rule',
    original: 'Original skills',
    activeRule: 'Active',
    rehearse: 'Replay five examples',
    adopt: 'Use for this project',
    revert: 'Restore original skills',
    revertHelp: 'Future dispatches will use the original skills. Previous replays and active sessions are unchanged.',
    verification: 'Delivery checks',
    recovery: 'Safe retries',
    recoveryRule: 'Check the original receipt. Retry with the same ID only after confirming no delivery. Keep drafts on expired receipts.',
    verificationRule:
      'Record the patch, decision and test output. Different versions, self-reviews or missing evidence require further review.',
    recoveryCases: 'Delivered, unknown, not delivered, expired receipt, replaced request ID',
    verificationCases: 'Complete evidence, old patch, old decision, self-review, missing evidence',
    samples: 'Local rule examples only. No model or private messages.',
    passed: 'Examples passed',
    noAgent: 'Add a local agent to evaluate project skills.',
    future: 'Applies to subsequent project turns, dispatches and checks. Active turns keep their version.',
    rework: 'Most recent returned patch',
    reworkHint: 'Only the revision is shown. Return comments are never copied into skills.',
  },
)

interface Props {
  shell: ShellState
  projectId: string
}
interface Controls extends Props {
  info: ProjectGovernanceDetail
  disabled: boolean
  save: (change: ProjectGovernanceChange) => void
}
const dollars = (n: number) => '$' + formatNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 6 })

function Limits({ info, disabled, save }: Controls) {
  const [max, setMax] = useState(info.maxRunning)
  const [amount, setAmount] = useState(info.limitUsd?.toString() ?? '')
  const limit = amount.trim() ? Number(amount) : undefined
  const valid = limit === undefined || (/^\d+(?:\.\d{1,6})?$/u.test(amount.trim()) && limit >= 0.01 && limit <= 1_000_000)
  return (
    <section>
      <h3>
        <Gauge size={16} aria-hidden="true" />
        {COPY.limits}
      </h3>
      <div className="pj-gov-meter">
        <span>
          {COPY.month} · {info.month}
        </span>
        {info.limitUsd !== undefined && (
          <Meter max={info.limitUsd} value={info.usedUsd} label={COPY.month} valueText={dollars(info.usedUsd)} cells={22} />
        )}
        <strong>
          {dollars(info.usedUsd)}
          {info.limitUsd !== undefined ? ' / ' + dollars(info.limitUsd) : ''}
        </strong>
      </div>
      <p>
        {COPY.estimated} {info.unpriced > 0 && COPY.unpriced(info.unpriced)}
      </p>
      {info.exhausted && (
        <p className="pj-warning" role="status">
          {COPY.spent}
        </p>
      )}
      <div className="pj-gov-grid">
        <label className="pj-field">
          {COPY.members}
          <select value={max} disabled={disabled} onChange={e => setMax(Number(e.currentTarget.value))}>
            {Array.from({ length: 8 }, (_, i) => (
              <option key={i} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
        </label>
        <label className="pj-field">
          {COPY.limit}
          <input
            inputMode="decimal"
            value={amount}
            disabled={disabled}
            placeholder={COPY.noLimit}
            aria-invalid={!valid}
            maxLength={14}
            onChange={e => setAmount(e.currentTarget.value)}
          />
        </label>
      </div>
      <p>{COPY.scope}</p>
      {!valid && (
        <p className="pj-warning" role="alert">
          {COPY.invalid}
        </p>
      )}
      <div>
        <Button
          size="sm"
          variant="outline"
          disabled={!valid || disabled || (max === info.maxRunning && limit === info.limitUsd)}
          onClick={() => save({ operation: 'limits', maxRunning: max, ...(limit !== undefined ? { limitUsd: limit } : {}) })}>
          {COPY.save}
        </Button>
      </div>
    </section>
  )
}

function Worktrees({ shell, projectId, info, disabled, save }: Controls) {
  const canApprove = shell.access.local && shell.access.scopes.has('admin') && shell.access.scopes.has('approve:elevated')
  const setup = info.setup
  const [trees, setTrees] = useState<LatchWorktree[]>()
  const [check, setCheck] = useState(false)
  const [dropClean, setDropClean] = useState(false)
  const receipts = shell.catalog?.features?.worktreeCleanupReceipts === true
  const lookup = useMemo(
    () => projectRequestStorage(storageScope(shell.api), shell.snapshot.device, 'worktree-cleanup:' + projectId),
    [shell.api, shell.snapshot.device.id, shell.snapshot.device.dataScope, projectId],
  )
  const [cleanRequest, setCleanRequest] = useState<string | undefined>(() => {
    try {
      const value = lookup.read()
      return value && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value) ? value : undefined
    } catch {
      return undefined
    }
  })
  const cleaning = useRef(false)
  const forget = (requestId: string) => {
    try {
      if (lookup.read() === requestId) lookup.save(null)
    } catch {
      // This tab can still discard a reference held in memory.
    }
    setCleanRequest(undefined)
  }
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [note, setNote] = useState('')
  const path = 'workspaces/' + encodeURIComponent(projectId) + '/worktrees'
  const api = shell.api
  useEffect(() => {
    if (!reload) return
    const controller = new AbortController()
    setBusy(true)
    void api<{ worktrees: LatchWorktree[] }>(path + '?inspect=1', { signal: controller.signal })
      .then(answer => {
        if (!controller.signal.aborted) setTrees(answer.worktrees)
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setNote(errorMessage(err))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [api, path, reload])
  const clean = async () => {
    if (busy || disabled || cleaning.current || (cleanRequest && !receipts)) return
    const requestId = cleanRequest ?? newRequestId()
    cleaning.current = true
    setCheck(false)
    if (!cleanRequest) {
      // Keep only a reference, before sending. Browser storage can never supply an executable cleanup.
      try {
        lookup.save(requestId)
      } catch {
        // A blocked store still permits manual verification while this pane remains open.
      }
    }
    setBusy(true)
    setNote('')
    try {
      const result = await api<WorktreeBatchRemovalResult>(path + '/cleanup', {
        method: 'POST',
        body: { requestId, mode: 'clean', includeArchived: true, ...(cleanRequest ? { receiptOnly: true } : {}) },
      })
      forget(requestId)
      setNote(batchRemovalWords(result))
      setReload(n => n + 1)
      void shell.refresh()
    } catch (error) {
      if (cleanRequest || isUncertain(error)) {
        setCleanRequest(requestId)
        setNote(receipts ? COPY.unknown : COPY.inspectOnly)
      } else {
        forget(requestId)
        setNote(errorMessage(error))
      }
    } finally {
      cleaning.current = false
      setBusy(false)
    }
  }
  const reclaimable = trees?.some(t => t.state !== 'session' && t.reusable && (t.tier === 'pristine' || t.tier === 'merged-clean'))
  return (
    <section>
      <div className="pj-gov-row">
        <h3>
          <GitBranch size={16} aria-hidden="true" />
          {COPY.worktrees}
        </h3>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || !shell.access.scopes.has('run')}
          loading={busy}
          onClick={() => {
            setNote('')
            setReload(n => n + 1)
          }}>
          {COPY.inspect}
        </Button>
      </div>
      {!info.setupState && <p>{COPY.script}</p>}
      {info.setupState === 'changed' && (
        <p className="pj-warning" role="status">
          {COPY.expired}
        </p>
      )}
      {info.setupState === 'enabled' && <p role="status">{COPY.enabled}</p>}
      {info.setup
        && ('sha256' in info.setup ? (
          <div className="pj-gov-hash">
            <b>{COPY.fingerprint} · latch-worktree-setup.sh</b>
            <code>{info.setup.sha256}</code>
          </div>
        ) : (
          <p className="pj-warning">{COPY.blocked}</p>
        ))}
      {setup && 'sha256' in setup && (
        <div className="pj-gov-rule" data-lock="">
          <small>
            {COPY.base} · <code>{setup.commit}</code>
          </small>
          <p>{COPY.setupInfo}</p>
          {info.setupState !== 'enabled'
            && (canApprove ? (
              <div>
                <Button
                  size="sm"
                  disabled={disabled}
                  onClick={() => save({ operation: 'approve-hook', sha256: setup.sha256, commit: setup.commit })}>
                  {COPY.approve}
                </Button>
              </div>
            ) : (
              <p>{COPY.local}</p>
            ))}
        </div>
      )}
      {info.setupState && (
        <div>
          <Button size="sm" disabled={disabled} onClick={() => save({ operation: 'disable-hook' })}>
            {COPY.disable}
          </Button>
        </div>
      )}
      {trees?.length === 0 && <p>{COPY.none}</p>}
      {trees?.map((tree, i) => (
        <div key={tree.name + '-' + i} className="pj-gov-row">
          <span>
            <VisibleText text={[tree.folderName, tree.branch ?? tree.name].filter(Boolean).join(' / ')} />
            <small>{tree.state === 'session' ? COPY.active : tree.state === 'archived' ? COPY.archived : COPY.leftover}</small>
          </span>
          {tree.tier && <small>{worktreeTierBadge(tree.tier).label}</small>}
        </div>
      ))}
      {reclaimable && !cleanRequest && (
        <div>
          <Button size="sm" variant="outline" disabled={busy || disabled} onClick={() => setCheck(true)}>
            {COPY.clean}
          </Button>
        </div>
      )}
      {cleanRequest ? (
        <div className="pj-notice" role="alert">
          {note || (receipts ? COPY.unknown : COPY.inspectOnly)}
          {receipts && (
            <Button size="xs" disabled={busy || disabled} onClick={() => void clean()}>
              {COPY.lookup}
            </Button>
          )}
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setDropClean(true)}>
            {COPY.drop}
          </Button>
        </div>
      ) : (
        note && <p role="status">{note}</p>
      )}
      {dropClean && (
        <Dialog
          open
          title={COPY.drop}
          onClose={() => setDropClean(false)}
          footer={
            <>
              <Button onClick={() => setDropClean(false)}>{COPY.keep}</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setDropClean(false)
                  if (cleanRequest) forget(cleanRequest)
                  setTrees(undefined)
                  setReload(n => n + 1)
                  setNote('')
                }}>
                {COPY.drop}
              </Button>
            </>
          }>
          {COPY.discardCleanup}
        </Dialog>
      )}
      {check && (
        <Dialog
          open
          title={COPY.clean}
          onClose={() => setCheck(false)}
          footer={
            <>
              <Button onClick={() => setCheck(false)}>{COPY.cancel}</Button>
              <Button variant="danger" disabled={busy || disabled} onClick={() => void clean()}>
                {COPY.confirm}
              </Button>
            </>
          }>
          {COPY.cleanHelp}
        </Dialog>
      )}
    </section>
  )
}

function Patrols({ info, shell, projectId, disabled, save }: Controls) {
  const [target, setTarget] = useState<RoutineTarget>()
  const patrols = shell.snapshot.automations?.filter(t => t.projectId === projectId && t.quietWhenIdle) ?? []
  return (
    <section>
      <div className="pj-gov-row">
        <h3>
          <CalendarClock size={16} aria-hidden="true" />
          {COPY.patrol}
        </h3>
        <Button size="xs" variant="ghost" onClick={shell.openAgentSchedules}>
          {COPY.manage}
        </Button>
      </div>
      {!patrols.length && <p>{COPY.empty}</p>}
      {patrols.map(patrol => (
        <div key={patrol.id}>
          <button
            type="button"
            className="pj-person"
            disabled={disabled}
            onClick={() => setTarget({ automation: patrol.id, owner: patrol.customAgentId ?? 'general' })}>
            <span>
              <strong>
                <VisibleText text={patrol.name} />
              </strong>
              <small>
                {COPY.quiet} · {info.exhausted || patrol.state === 'paused' ? COPY.paused : patrol.enabled ? COPY.on : COPY.off}
              </small>
            </span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
          {info.patrols
            .filter(r => r.automationId === patrol.id)
            .map(run => (
              <div key={run.id} className="pj-gov-row">
                <span>
                  {run.failed ? COPY.failed : COPY.result}
                  <small>{projectTimeStamp(Date.parse(run.at))}</small>
                </span>
                <Button size="xs" disabled={disabled} onClick={() => save({ operation: 'propose', resultId: run.id })}>
                  {COPY.propose}
                </Button>
              </div>
            ))}
        </div>
      ))}
      {info.patrols
        .filter(r => r.github)
        .map(run => (
          <div key={run.id} className="pj-gov-row">
            <span>
              {COPY.wake}
              <small>{projectTimeStamp(Date.parse(run.at))}</small>
            </span>
            <Button size="xs" disabled={disabled} onClick={() => save({ operation: 'propose', resultId: run.id })}>
              {COPY.propose}
            </Button>
          </div>
        ))}
      {!!info.patrols.length && <p>{COPY.handover}</p>}
      {target && <ProjectRoutineManager shell={shell} target={target} projectId={projectId} close={() => setTarget(undefined)} />}
    </section>
  )
}

function Practices({ info, shell, disabled, save }: Controls) {
  const agents = (listedAgents(shell.snapshot) ?? []).filter(a => !a.workComputer)
  const target = shell.route.projectId === info.projectId ? shell.route.projectSkillAgentId : undefined
  const [owner, setOwner] = useState<string | undefined>(target)
  const [kind, setKind] = useState<ProjectPractice>()
  const [revert, setRevert] = useState(false)
  const lead = shell.snapshot.projectCoordinators?.find(item => item.projectId === info.projectId)?.coordinator
  const agentId = owner ? agents.find(a => a.id === owner)?.id : (agents.find(a => a.id === lead?.agentId)?.id ?? agents[0]?.id)
  const entry = info.practices.find(r => r.agentId === agentId)
  const current = entry?.active
  const selected = current ?? kind ?? entry?.rehearsal?.practice ?? 'verification'
  const replay = entry?.rehearsal?.practice === selected ? entry.rehearsal : undefined
  const passed = replay?.passed.filter(Boolean).length
  return (
    <section>
      <div className="pj-gov-row">
        <h3>
          <ShieldCheck size={16} aria-hidden="true" />
          {COPY.skill}
        </h3>
        {agentId && <small>{current ? COPY.activeRule + ' · v' + entry!.version : COPY.original}</small>}
      </div>
      {info.rework && (
        <div>
          <strong>
            {COPY.rework} · R{info.rework.version}
          </strong>
          <p>{COPY.reworkHint}</p>
        </div>
      )}
      {agentId ? (
        <>
          <div className="pj-gov-grid">
            <label className="pj-field">
              {COPY.who}
              <select
                disabled={disabled}
                value={agentId}
                onChange={e => {
                  setOwner(e.currentTarget.value)
                  setKind(undefined)
                }}>
                {agents.map(a => (
                  <option value={a.id} key={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="pj-field">
              {COPY.candidate}
              <select
                disabled={disabled || !!current}
                value={selected}
                onChange={e => setKind(e.currentTarget.value === 'recovery' ? 'recovery' : 'verification')}>
                <option value="verification">{COPY.verification}</option>
                <option value="recovery">{COPY.recovery}</option>
              </select>
            </label>
          </div>
          <div className="pj-gov-rule">
            <p>{selected === 'verification' ? COPY.verificationRule : COPY.recoveryRule}</p>
            {replay && (
              <div className="pj-gov-passed" data-partial={passed !== replay.passed.length ? '' : undefined} role="status">
                <Check size={14} aria-hidden="true" />
                {COPY.passed} · {passed} / {replay.passed.length}
              </div>
            )}
            <small>{selected === 'verification' ? COPY.verificationCases : COPY.recoveryCases}</small>
          </div>
          <p>{current ? COPY.future : COPY.samples}</p>
          <div className="pj-actions">
            {current ? (
              <Button size="sm" icon={RotateCcw} disabled={disabled} onClick={() => setRevert(true)}>
                {COPY.revert}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  icon={History}
                  disabled={disabled}
                  onClick={() => save({ operation: 'rehearse', agentId, practice: selected })}>
                  {COPY.rehearse}
                </Button>
                {passed === 5 && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={disabled}
                    onClick={() => save({ operation: 'adopt', agentId, practice: selected })}>
                    {COPY.adopt} · v{(entry?.version ?? 0) + 1}
                  </Button>
                )}
              </>
            )}
          </div>
          {!current && passed === 5 && <p>{COPY.future}</p>}
          {revert && (
            <Dialog
              open
              title={COPY.revert}
              onClose={() => setRevert(false)}
              footer={
                <>
                  <Button onClick={() => setRevert(false)}>{COPY.cancel}</Button>
                  <Button
                    disabled={disabled}
                    variant="primary"
                    onClick={() => {
                      setRevert(false)
                      save({ operation: 'rollback', agentId })
                    }}>
                    {COPY.revert}
                  </Button>
                </>
              }>
              {COPY.revertHelp}
            </Dialog>
          )}
        </>
      ) : (
        <p>{COPY.noAgent}</p>
      )}
    </section>
  )
}

export function ProjectGovernance({ shell, projectId }: Props) {
  if (shell.snapshot.device.dataScope !== 'all' || !shell.access.scopes.has('view')) return <p>{COPY.restricted}</p>
  if (!shell.catalog?.features?.projectGovernance) return <p>{COPY.unavailable}</p>
  if (!shell.onStage || shell.connection !== 'connected') return <p>{COPY.offline}</p>
  return (
    <Panel
      key={JSON.stringify([
        storageScope(shell.api),
        shell.snapshot.instanceId,
        shell.snapshot.device.id,
        projectId,
        shell.access.scopes.has('run'),
      ])}
      shell={shell}
      projectId={projectId}
    />
  )
}

function pendingLabel(operation: ProjectGovernanceChange['operation']): string {
  switch (operation) {
    case 'approve-hook':
      return COPY.approve
    case 'disable-hook':
      return COPY.disable
    case 'limits':
      return COPY.save
    case 'propose':
      return COPY.propose
    case 'rehearse':
      return COPY.rehearse
    case 'adopt':
      return COPY.adopt
    case 'rollback':
      return COPY.revert
  }
}

function Panel({ shell, projectId }: Props) {
  const { info, busy, pending, error, message, reload, send, drop } = useGovernance(shell, projectId)
  const [confirm, setConfirm] = useState(false)
  const skillTarget = shell.route.projectId === projectId ? shell.route.projectSkillAgentId : undefined
  const disabled = busy || !!pending || !shell.access.scopes.has('run')
  const controls = info ? { info, shell, projectId, disabled, save: (input: ProjectGovernanceChange) => void send(input) } : undefined
  return (
    <div className="pj-governance">
      <InlineConfirm active={busy && pending?.operation === 'approve-hook'} rank={3} reveal />
      {pending && !busy ? (
        <div className="pj-notice" role="alert">
          {error || COPY.reviewOp(pendingLabel(pending.operation))}
          <Button size="xs" disabled={!info} onClick={() => void send(pending)}>
            {COPY.retry}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setConfirm(true)}>
            {COPY.drop}
          </Button>
        </div>
      ) : error ? (
        <div className="pj-notice" role="alert">
          {error}
        </div>
      ) : message ? (
        <p role="status">{message}</p>
      ) : null}
      {!info && !error && <p role="status">{COPY.reading}</p>}
      {controls && (
        <>
          {skillTarget && <Practices key={skillTarget} {...controls} />}
          <Limits key={controls.info.revision} {...controls} />
          <Worktrees {...controls} />
          <Patrols {...controls} />
          {!skillTarget && <Practices {...controls} />}
        </>
      )}
      <div>
        <Button size="xs" variant="ghost" onClick={reload} disabled={busy}>
          {COPY.reload}
        </Button>
      </div>
      {confirm && (
        <Dialog
          open
          title={COPY.drop}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>{COPY.keep}</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setConfirm(false)
                  drop()
                }}>
                {COPY.drop}
              </Button>
            </>
          }>
          {COPY.dropDetail}
        </Dialog>
      )}
    </div>
  )
}
