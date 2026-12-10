import { useEffect, useRef } from 'react'
import type { HarnessInfo } from '@latch-code/protocol'
import { AlertGlyph, Button, CheckGlyph, Collapse, Icon, Swap, WarningGlyph } from '@latch-code/ui'
import { harnessName } from '../composerChoice.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import type { HarnessLimits } from './limits.ts'
import {
  abandonQuotaReset,
  armQuotaReset,
  cancelQuotaReset,
  clearUsageArmReset,
  submitQuotaReset,
  useQuotaResetState,
  type QuotaResetPhase,
} from './surface.ts'

const COPY = defineCopy(
  {
    available: (count: number) => plural(count, { other: '可用重置卡 {n} 张' }),
    exhausted: '无可用重置卡',
    usePass: '使用重置卡',
    unused: '无需重置',
    confirmPrompt: (name: string, remaining: number) =>
      remaining > 0
        ? `使用 1 张重置卡重置 ${name} 当前周期额度？确认后剩余 ${formatNumber(remaining)} 张。`
        : `使用最后 1 张重置卡重置 ${name} 当前周期额度？确认后剩余 0 张。`,
    cancel: '取消',
    confirm: '确认重置',
    resetting: '正在重置…',
    doneRemaining: (remaining: number) => (remaining > 0 ? `额度已重置 · 剩余 ${formatNumber(remaining)} 张` : '额度已重置 · 重置卡已用完'),
    donePlain: '额度已重置',
    nothingToReset: '当前没有需要重置的额度，未消耗重置卡',
    noCredit: '没有可用的重置卡',
    unknownLead: '结果尚未确认 · 核对将复用原请求，不会重复扣卡',
    check: '核对结果',
    abandon: '放弃',
    dismiss: '关闭',
    retry: '重试',
    region: (name: string) => `${name} 重置卡`,
  },
  {
    available: (count: number) => plural(count, { one: '{n} reset pass available', other: '{n} reset passes available' }),
    exhausted: 'No reset passes left',
    usePass: 'Use reset pass',
    unused: 'Nothing to reset',
    confirmPrompt: (name: string, remaining: number) =>
      remaining === 1
        ? `Use 1 reset pass to reset ${name}’s current limits? 1 pass will remain.`
        : remaining > 1
          ? `Use 1 reset pass to reset ${name}’s current limits? ${formatNumber(remaining)} passes will remain.`
          : `Use your last reset pass to reset ${name}’s current limits? 0 passes will remain.`,
    cancel: 'Cancel',
    confirm: 'Reset limits',
    resetting: 'Resetting…',
    doneRemaining: (remaining: number) =>
      remaining === 1
        ? 'Limits reset · 1 pass left'
        : remaining > 1
          ? `Limits reset · ${formatNumber(remaining)} passes left`
          : 'Limits reset · no passes left',
    donePlain: 'Limits reset',
    nothingToReset: 'Nothing to reset right now. No pass was used.',
    noCredit: 'No reset passes available',
    unknownLead: 'Outcome unconfirmed · Checking reuses the same request without spending another pass',
    check: 'Check outcome',
    abandon: 'Dismiss',
    dismiss: 'Close',
    retry: 'Try again',
    region: (name: string) => `${name} reset passes`,
  },
)

/** Up to three crisp ticket-stub pips representing remaining passes, morphing cleanly when one is redeemed. */
function PassPips({ count }: { count: number }) {
  const shown = Math.min(Math.max(count, 0), 3)
  const extra = count > 3 ? count - 3 : 0
  return (
    <Swap value={count} effect="scale" className="quota-pass-pips-swap">
      <span className="quota-pass-pips" data-empty={count === 0 ? '' : undefined} aria-hidden="true">
        {shown === 0 ? (
          <span className="quota-pass-pip" data-spent="" />
        ) : (
          Array.from({ length: shown }, (_, index) => <span key={index} className="quota-pass-pip" />)
        )}
        {extra > 0 && <span className="quota-pass-pip-more">{`+${formatNumber(extra)}`}</span>}
      </span>
    </Swap>
  )
}

/**
 * Perforated reset-pass tray inside a Harness's section in 额度与用量: shows remaining passes and their soonest expiry,
 * unfolds an inline confirmation drawer via grid-row disclosure, preserves unknown receipts by `requestId`, and settles
 * with a single sheen sweep as the limit bars above it drain back to zero.
 */
export function QuotaResetCard({
  harness,
  limits,
  asks,
  offline,
  supported,
  autoArm = false,
}: {
  harness: HarnessInfo
  limits: HarnessLimits
  asks: boolean
  offline: boolean
  supported: boolean
  autoArm?: boolean
}) {
  useLocale()
  const state = useQuotaResetState(harness.id)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const passes = limits.resetPasses
  const availableCount = passes?.availableCount ?? state.remaining ?? 0
  const activeFlow = state.phase !== 'idle'
  const showEmptyWhenBlocked = passes !== undefined && passes.availableCount === 0 && limits.state === 'limited'
  const visible = supported && (activeFlow || (passes !== undefined && passes.availableCount > 0) || showEmptyWhenBlocked)

  useEffect(() => {
    if (!autoArm || !visible) return
    clearUsageArmReset(harness.id)
    if (availableCount > 0 && asks && !offline && limits.hasUsage) {
      armQuotaReset(harness.id)
    }
  }, [autoArm, visible, harness.id, availableCount, asks, offline, limits.hasUsage])

  const prevPhase = useRef<QuotaResetPhase | undefined>(undefined)
  useEffect(() => {
    const was = prevPhase.current
    prevPhase.current = state.phase
    if (state.phase === 'confirm' && was !== 'confirm') {
      const frame = requestAnimationFrame(() => {
        confirmRef.current?.focus()
      })
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [state.phase])

  if (!visible) return null

  const name = harnessName(harness)
  const drawerOpen = state.phase === 'confirm' || state.phase === 'submitting' || state.phase === 'unknown' || state.phase === 'error'
  const resetSucceeded = state.phase === 'done' && (state.outcome === 'reset' || state.outcome === 'already-redeemed')
  const canRedeem = asks && !offline && availableCount > 0
  const remainingAfter = Math.max(0, availableCount - 1)

  const cancelAndRestoreFocus = () => {
    cancelQuotaReset(harness.id)
    requestAnimationFrame(() => {
      triggerRef.current?.focus()
    })
  }

  return (
    <div
      className="quota-pass"
      data-phase={state.phase}
      data-armed={drawerOpen ? '' : undefined}
      data-sheen={resetSucceeded ? '' : undefined}
      role="group"
      aria-label={COPY.region(name)}
      onKeyDown={event => {
        if (event.key === 'Escape' && state.phase === 'confirm') {
          event.preventDefault()
          event.stopPropagation()
          cancelAndRestoreFocus()
        }
      }}>
      <div className="quota-pass-bar">
        <div className="quota-pass-stub">
          <PassPips count={availableCount} />
          <div className="quota-pass-meta">
            {resetSucceeded ? (
              <span className="quota-pass-status" data-tone="done" role="status" aria-live="polite">
                <Icon icon={CheckGlyph} size={12} />
                <span>{state.remaining !== undefined ? COPY.doneRemaining(state.remaining) : COPY.donePlain}</span>
              </span>
            ) : state.phase === 'done' && state.outcome === 'nothing-to-reset' ? (
              <span className="quota-pass-status" role="status" aria-live="polite">
                {COPY.nothingToReset}
              </span>
            ) : state.phase === 'done' && state.outcome === 'no-credit' ? (
              <span className="quota-pass-status" data-tone="warn" role="status" aria-live="polite">
                {COPY.noCredit}
              </span>
            ) : (
              <>
                <Swap value={availableCount} effect="fade">
                  <span className="quota-pass-count" data-empty={availableCount === 0 ? '' : undefined}>
                    {availableCount > 0 ? COPY.available(availableCount) : COPY.exhausted}
                  </span>
                </Swap>
                {passes?.expires && availableCount > 0 && <span className="quota-pass-expiry">{passes.expires}</span>}
              </>
            )}
          </div>
        </div>
        {canRedeem && (state.phase === 'idle' || state.phase === 'done') && (
          <div className="quota-pass-side">
            {limits.hasUsage ? (
              <Button
                ref={triggerRef}
                size="xs"
                variant={limits.state === 'limited' ? 'primary' : 'outline'}
                onClick={() => {
                  armQuotaReset(harness.id)
                }}>
                {COPY.usePass}
              </Button>
            ) : (
              <span className="quota-pass-unused">{COPY.unused}</span>
            )}
          </div>
        )}
      </div>

      <Collapse open={drawerOpen}>
        <div className="quota-pass-drawer">
          {(state.phase === 'confirm' || state.phase === 'submitting') && (
            <div className="quota-pass-confirm">
              <p className="quota-pass-prompt">{COPY.confirmPrompt(name, remainingAfter)}</p>
              <div className="quota-pass-actions">
                <Button size="xs" variant="ghost" disabled={state.phase === 'submitting'} onClick={cancelAndRestoreFocus}>
                  {COPY.cancel}
                </Button>
                <Button
                  ref={confirmRef}
                  data-autofocus={state.phase === 'confirm' ? '' : undefined}
                  size="xs"
                  variant="primary"
                  loading={state.phase === 'submitting'}
                  loadingLabel={COPY.resetting}
                  onClick={() => {
                    void submitQuotaReset(harness.id)
                  }}>
                  {COPY.confirm}
                </Button>
              </div>
            </div>
          )}

          {state.phase === 'unknown' && (
            <div className="quota-pass-feedback" data-tone="warn" role="status" aria-live="polite">
              <div className="quota-pass-feedback-body">
                <Icon icon={WarningGlyph} size={14} />
                <div className="quota-pass-feedback-text">
                  <span>{COPY.unknownLead}</span>
                  {state.error && <span className="quota-pass-feedback-detail">{state.error}</span>}
                </div>
              </div>
              <div className="quota-pass-actions">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    abandonQuotaReset(harness.id)
                  }}>
                  {COPY.abandon}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={offline || !asks}
                  onClick={() => {
                    void submitQuotaReset(harness.id)
                  }}>
                  {COPY.check}
                </Button>
              </div>
            </div>
          )}

          {state.phase === 'error' && (
            <div className="quota-pass-feedback" data-tone="error" role="alert">
              <div className="quota-pass-feedback-body">
                <Icon icon={AlertGlyph} size={14} />
                <div className="quota-pass-feedback-text">
                  <span>{state.error}</span>
                </div>
              </div>
              <div className="quota-pass-actions">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    cancelQuotaReset(harness.id)
                  }}>
                  {COPY.dismiss}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={offline || !asks}
                  onClick={() => {
                    void submitQuotaReset(harness.id)
                  }}>
                  {COPY.retry}
                </Button>
              </div>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  )
}
