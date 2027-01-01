import { useRef, useState } from 'react'
import { useProjectDecisionToast } from './useProjectDecisionToast.ts'
import { Button, Dialog, TextAreaField } from '@latch-code/ui'
import { ApprovalDrawer } from '../composer/ApprovalDrawer.tsx'
import { QuestionDrawer, useQuestionDrawer } from '../composer/QuestionDrawer.tsx'
import { limitHint } from '../composer/questionLimits.ts'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from './useShellLayout.tsx'
import type { ProjectController } from './useProjectController.ts'

const COPY = defineCopy(
  {
    readOnly: '这台设备没有回答权限',
    offline: '连接中断，请在重连后处理',
    other: '填写其他答案',
    sendAnswer: '提交答案',
    next: '下一步',
    cancel: '取消',
  },
  {
    readOnly: 'This device cannot answer',
    offline: 'Reconnect before answering',
    other: 'Write another answer',
    sendAnswer: 'Submit',
    next: 'Next',
    cancel: 'Cancel',
  },
)

export function CoordinatorDecision({
  shell,
  control,
  approvalId,
  visible = false,
}: {
  shell: ShellState
  control: ProjectController
  approvalId?: string | undefined
  visible?: boolean
}) {
  const { detail, coordinator } = control
  const [index, changeIndex] = useState<number>()
  const [draft, edit] = useState<{ id: string; step: number; text: string }>()
  const approvals = detail?.approvals ?? []
  const enabled = shell.connection === 'connected' && shell.onStage
  const canAnswer = control.canAnswer
  const asked = useQuestionDrawer(
    detail?.questions?.find(item => !item.asyncReply),
    coordinator?.sessionId ?? '',
    {
      deviceId: shell.snapshot.device.id,
      canAnswer,
      onChanged: control.refresh,
      onSettledElsewhere: text => shell.setToast({ text, tone: 'ok' }),
    },
  )
  const panel = useRef<HTMLDivElement>(null)
  const requested = approvalId ? approvals.findIndex(a => a.id === approvalId) : -1
  const position = Math.min(index ?? Math.max(0, requested), approvals.length - 1)
  useProjectDecisionToast(shell, panel, visible ? coordinator?.sessionId : undefined, approvals[position]?.id, asked?.question.id)
  if (!coordinator || (!approvals.length && !asked)) return null
  const other = draft && draft.id === asked?.question.id && draft.step === asked.draft.step ? draft : undefined
  return (
    <div ref={panel} className="work-decision" data-expanded="" data-secure="">
      {approvals.length ? (
        <ApprovalDrawer
          presentation="workbench"
          requester={coordinator.name}
          builtin={coordinator.harnessId === 'standard'}
          emphasis
          approvals={approvals}
          messages={[]}
          index={position}
          onIndex={changeIndex}
          gateFor={a => (enabled ? shell.gateFor(a) : { ...shell.gateFor(a), options: [], hint: COPY.offline })}
          busy={shell.approvalBusy}
          statuses={shell.statuses}
          onDecide={shell.onDecide}
          canRetry={shell.canRetryApproval}
          onCheck={shell.checkApproval}
          canTrustPluginTool={enabled && shell.canTrustPluginTool}
          onTrustPluginTool={shell.trustPluginTool}
          {...(shell.access.admin ? { onOpenDevices: () => shell.openSettings('devices') } : {})}
        />
      ) : asked ? (
        <QuestionDrawer
          presentation="workbench"
          actionSize={shell.phone ? 'lg' : 'sm'}
          state={asked}
          asker={coordinator.name}
          canAnswer={canAnswer}
          disabledReason={!enabled ? COPY.offline : COPY.readOnly}
          onOther={() => edit({ id: asked.question.id, step: asked.draft.step, text: asked.draft.answers[asked.draft.step]?.other ?? '' })}
        />
      ) : null}
      {asked && other && !asked.locked && canAnswer && (
        <Dialog
          secure
          open
          title={COPY.other}
          onClose={() => edit(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => edit(undefined)}>
                {COPY.cancel}
              </Button>
              <Button
                variant="primary"
                disabled={!other.text.trim() || !!asked.otherProblem(other.text) || asked.locked || !canAnswer}
                onClick={() => {
                  if (asked.answerOther(other.text.trim())) edit(undefined)
                }}>
                {asked.draft.step + 1 < asked.question.questions.length ? COPY.next : COPY.sendAnswer}
              </Button>
            </>
          }>
          <TextAreaField
            label={asked.question.questions[asked.draft.step].label}
            hint={limitHint(asked.question.questions[asked.draft.step]!)}
            error={asked.otherProblem(other.text)}
            value={other.text}
            onChange={e => edit({ ...other, text: e.target.value })}
            maxLength={2000}
            rows={3}
          />
        </Dialog>
      )}
    </div>
  )
}
