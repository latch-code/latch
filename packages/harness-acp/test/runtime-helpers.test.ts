import { expect, onTestFinished, test, vi } from 'vitest'
import { abortable } from '../src/runtime/helpers.ts'

test('work nobody waits for any more may fail without being an error nobody handled', async () => {
  const unhandled = vi.fn()
  process.on('unhandledRejection', unhandled)
  onTestFinished(() => void process.off('unhandledRejection', unhandled))
  const stopped = new Error('stopped')
  await expect(abortable(Promise.reject(new Error('late')), AbortSignal.abort(stopped))).rejects.toBe(stopped)
  const controller = new AbortController()
  const waiting = abortable(new Promise((_, reject) => setTimeout(() => reject(new Error('later')), 5)), controller.signal)
  controller.abort(stopped)
  await expect(waiting).rejects.toBe(stopped)
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(unhandled).not.toHaveBeenCalled()
})
