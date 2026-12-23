import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ModelBudget, ModelPrices, ModelSpendReceipt, ModelSpendWrite } from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, MessageError, newRequestId, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    missingReceipt: '没有读到这次保存的回执。',
    expired: '这次请求无法再重放。可以读取当前设置，或放弃等待。',
  },
  {
    missingReceipt: "Couldn't read the receipt for this save.",
    expired: 'This request can no longer be retried. Load current settings or stop waiting.',
  },
)

type PriceTarget = { path: 'model-prices'; providerId: string; model: string }
type BudgetTarget = { path: 'model-budgets'; scope: ModelBudget['scope']; id: string }
type SpendTarget = PriceTarget | BudgetTarget

export type SpendChange =
  | (PriceTarget & { prices: ModelPrices | null })
  | (BudgetTarget & { budget: Omit<ModelBudget, 'scope' | 'id'> | null })

interface SpendRequest {
  path: SpendTarget['path']
  body: (Omit<Extract<SpendChange, { path: 'model-prices' }>, 'path'> | Omit<Extract<SpendChange, { path: 'model-budgets' }>, 'path'>)
    & ModelSpendWrite
}

type Pending = {
  request: SpendRequest
  sending: boolean
  clearing: boolean
  unknown?: { text: string; retryable: boolean }
}

type SpendResult = { kind: 'done' | 'unknown' | 'busy' } | { kind: 'conflict' | 'refused'; text: string }

const targetKey = (api: HostApi, target: SpendTarget) =>
  api.scope
  + JSON.stringify(target.path === 'model-prices' ? [target.path, target.providerId, target.model] : [target.path, target.scope, target.id])

const notAccepted = new Set(['model-spend-audit-unavailable', 'model-spend-write-pending'])
const conflicting = new Set(['model-spend-conflict', 'request-conflict'])

async function putSpend(api: HostApi, request: SpendRequest): Promise<void> {
  const reply = await api<ModelSpendReceipt>(request.path, { method: 'PUT', body: request.body })
  if (reply?.ok !== true) {
    const error = new MessageError('')
    Object.defineProperty(error, 'message', { configurable: true, get: () => COPY.missingReceipt })
    throw error
  }
}

/** One pending write per price or budget of each Host, for the lifetime of the signed-in device. */
export class ModelSpendWrites {
  private readonly pending = new Map<string, Pending>()
  private readonly listeners = new Set<() => void>()

  constructor(private readonly sendRequest = putSpend) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  read(api: HostApi, target: SpendTarget): Pending | undefined {
    return this.pending.get(targetKey(api, target))
  }

  write(api: HostApi, change: SpendChange, baseRevision: number): Promise<SpendResult> {
    const key = targetKey(api, change)
    if (this.pending.has(key)) return Promise.resolve({ kind: 'busy' })
    const { path, ...body } = change
    return this.send(api, key, {
      request: { path, body: structuredClone({ ...body, requestId: newRequestId(), baseRevision }) },
      sending: true,
      clearing: 'prices' in change ? change.prices === null : change.budget === null,
    })
  }

  retry(api: HostApi, target: SpendTarget): Promise<SpendResult> {
    const key = targetKey(api, target)
    const pending = this.pending.get(key)
    if (!pending?.unknown?.retryable || pending.sending) return Promise.resolve({ kind: 'busy' })
    return this.send(api, key, { ...pending, sending: true })
  }

  abandon(api: HostApi, target: SpendTarget): void {
    const pending = this.read(api, target)
    if (pending?.unknown && !pending.sending) this.update(targetKey(api, target))
  }

  private update(key: string, pending?: Pending): void {
    if (pending) this.pending.set(key, pending)
    else this.pending.delete(key)
    for (const listener of this.listeners) listener()
  }

  private async send(api: HostApi, key: string, pending: Pending): Promise<SpendResult> {
    this.update(key, pending)
    try {
      await this.sendRequest(api, pending.request)
      this.update(key)
      return { kind: 'done' }
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : ''
      const conflict = conflicting.has(code)
      if (pending.unknown || (!notAccepted.has(code) && (code === 'model-spend-write-unknown' || isUncertain(cause)))) {
        this.update(key, {
          ...pending,
          sending: false,
          unknown: {
            get text() {
              return conflict ? COPY.expired : errorMessage(cause)
            },
            retryable: !conflict,
          },
        })
        return { kind: 'unknown' }
      }
      this.update(key)
      return {
        kind: conflict ? 'conflict' : 'refused',
        get text() {
          return errorMessage(cause)
        },
      }
    }
  }
}

const SpendWrites = createContext<ModelSpendWrites | null>(null)

export function ModelSpendWritesProvider({ children }: { children: ReactNode }) {
  const [writes] = useState(() => new ModelSpendWrites())
  return <SpendWrites value={writes}>{children}</SpendWrites>
}

export function useSpendWrite(target: SpendTarget) {
  const api = useApi()
  const writes = useContext(SpendWrites)
  if (!writes) throw new Error('Missing model spend write provider')
  const pending = useSyncExternalStore(writes.subscribe, () => writes.read(api, target))
  return {
    pending,
    submit: (change: SpendChange, revision: number) => writes.write(api, change, revision),
    retry: () => writes.retry(api, target),
    abandon: () => writes.abandon(api, target),
  }
}
