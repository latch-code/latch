import { describe, expect, it } from 'vitest'
import { FAILURE_REASON_CHARS, failureReasonOf, runFailureReason } from '../src/run-failure.ts'

describe('why a run failed', () => {
  it('is one line without secrets, control characters or half a character', () => {
    const key = `sk-${'1'.repeat(24)}`
    const token = `lmg1.${'a'.repeat(43)}`
    const reason = failureReasonOf(`调用失败：Bearer ${key} 与 ${token}\n\u200b第二行\u2028第三行`)!
    expect(reason).toMatch(/^调用失败：/u)
    expect(reason).not.toContain(key)
    expect(reason).not.toContain(token)
    expect(reason).toMatch(/第二行 第三行$/u)
    for (const lead of ['', 'x']) {
      const long = failureReasonOf(`${lead}${'😀'.repeat(400)}`)!
      expect(long.length).toBeLessThanOrEqual(FAILURE_REASON_CHARS)
      expect(long).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
      expect(long.endsWith('…')).toBe(true)
    }
    expect(failureReasonOf('x'.repeat(FAILURE_REASON_CHARS))).toHaveLength(FAILURE_REASON_CHARS)
    expect(failureReasonOf(' \n ')).toBeUndefined()
    expect(failureReasonOf(undefined)).toBeUndefined()
  })

  it('reads the failure written last, then how the run ended', () => {
    const line = (text: string, over: object = {}) => ({ role: 'system' as const, text, ...over })
    expect(
      runFailureReason([line('先前的失败', { state: 'failed' }), line('模型返回 529', { errorCode: 'overloaded' }), line('一条提示')], {
        reason: 'process-exited',
      }),
    ).toBe('模型返回 529')
    expect(runFailureReason([line('一条提示')], { reason: 'process-exited' })).toBe('Agent 进程异常退出。')
    expect(runFailureReason([], { reason: 'login-required' })).toBe('需要登录认证后才能继续运行。')
    expect(runFailureReason([], { reason: 'host-stopped' })).toBeUndefined()
    expect(runFailureReason([])).toBeUndefined()
  })
})
