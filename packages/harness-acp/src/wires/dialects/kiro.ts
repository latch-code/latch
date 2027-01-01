/**
 * The requests Kiro CLI takes beside ACP in its third version: `/compact`, and text added to a turn. Written from its
 * migration guide for ACP clients (docs/cli/v3/acp-migration, 2026-12), which names both methods and says to send only
 * those the running program announces; their parameters and answers are as other clients of it use them. Nothing here has
 * been checked against a running program.
 */
import { z } from 'zod'
import { LatchError, RPC, RpcError } from '../../protocol.ts'
import type { AcpDialectFactory, SteerOutcomeWord } from '../dialect.ts'

const COMPACT_METHOD = '_kiro/session/compact'
const STEER_METHOD = '_session/steer'
const COMPACT = { name: 'compact', description: '压缩对话的上下文' }
/** How long after a turn's end Kiro may still say what became of the text it held for it. */
const LATE_MS = 1_000
/** Additions of a turn whose fate is kept until Kiro answers the request for each. */
const EARLY = 100

const idField = z.string().min(1).max(256)
const initialized = z.object({
  agentCapabilities: z.object({ _meta: z.object({ kiro: z.object({ extensionMethods: z.array(z.unknown()) }) }) }),
})
const compacted = z.object({ success: z.literal(true) })
const queued = z.object({ queued: z.boolean(), messageId: idField.optional().catch(undefined) })
const updateParams = z.object({ sessionId: idField, update: z.object({ sessionUpdate: z.string() }).loose() })
const steering = z.object({
  _meta: z.object({ kiro: z.object({ kind: z.enum(['steering_injected', 'steering_cleared']), messageId: idField }) }),
})
const listed = z.object({ name: z.literal(COMPACT.name) })
const textBlock = z.object({ type: z.literal('text'), text: z.string() })
const textBlocks = z.array(textBlock).min(1)

/** What became of an addition: the model has it, Kiro dropped it, or Kiro never said. */
type Fate = 'injected' | 'cleared' | 'unknown'
/** One prompt of a session, which takes additions until it is answered. */
type Turn = { over: boolean }
interface Addition {
  turn: Turn
  settle(fate: Fate): void
  /** Its turn ended without a word of it: Kiro has a moment left. */
  hurry(): void
}

export const kiroDialect: AcpDialectFactory = io => {
  const methods = new Set<unknown>()
  const turns = new Map<string, Turn>()
  /** Additions Kiro queued and has said no more of, by its ID for each, and what it said of others before it answered. */
  const waiting = new Map<string, Addition>()
  const early = new Map<string, Fate>()
  /** Kiro lists a command of this name itself. */
  let ownCompact = false

  return {
    support(answer) {
      methods.clear()
      for (const method of initialized.safeParse(answer).data?.agentCapabilities._meta.kiro.extensionMethods ?? [])
        if (method === COMPACT_METHOD || method === STEER_METHOD) methods.add(method)
      return methods.has(STEER_METHOD) ? { steer: true } : {}
    },
    prompt(params) {
      turns.set(String(params.sessionId), { over: false })
      return params
    },
    command({ sessionId, prompt }) {
      const blocks = Array.isArray(prompt) ? prompt : []
      const texts = blocks.flatMap(block => textBlock.safeParse(block).data?.text ?? [])
      const words = texts.length === 1 ? /^\s*\/compact(?:\s+([\s\S]*))?$/u.exec(texts[0]!) : undefined
      // One that Kiro lists it takes as a prompt.
      if (!words || ownCompact) return undefined
      if (!methods.has(COMPACT_METHOD)) throw new LatchError('/compact 没有发送：这个版本的 Kiro 没有提供压缩。', RPC.methodNotFound)
      if (words[1]?.trim() || blocks.length > 1) throw new LatchError('/compact 没有发送：Kiro 压缩时不接收说明和附件，请只写 /compact。')
      return {
        method: COMPACT_METHOD,
        params: { sessionId },
        result(answer) {
          if (!compacted.safeParse(answer).success) throw new LatchError('Kiro 没有完成压缩。', RPC.internal)
          return { stopReason: 'end_turn' }
        },
      }
    },
    observe(method, params) {
      if (method !== 'session/update') return
      const parsed = updateParams.safeParse(params)
      if (!parsed.success) return
      const { sessionId, update } = parsed.data
      if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
        ownCompact = update.availableCommands.some(item => listed.safeParse(item).success)
        if (ownCompact || !methods.has(COMPACT_METHOD)) return
        io.report(method, { sessionId, update: { ...update, availableCommands: [COMPACT, ...update.availableCommands] } })
        return true
      }
      if (update.sessionUpdate !== 'session_info_update') return
      const said = steering.safeParse(update).data?._meta.kiro
      if (!said) return
      const fate = said.kind === 'steering_injected' ? 'injected' : 'cleared'
      const addition = waiting.get(said.messageId)
      if (addition) addition.settle(fate)
      else if (turns.has(sessionId) && early.size < EARLY) early.set(said.messageId, fate)
    },
    async steer({ sessionId, prompt, timeoutMs, delivery }) {
      const turn = turns.get(sessionId)
      if (!turn) return 'promptRequired'
      const blocks = textBlocks.safeParse(prompt).data
      if (!blocks) throw new RpcError(RPC.invalidParams, 'Kiro takes only text')
      const deadline = Date.now() + timeoutMs
      let answer: unknown
      try {
        answer = await io.request(STEER_METHOD, { sessionId, message: blocks.map(block => block.text).join('\n\n') }, timeoutMs)
      } catch (error) {
        // Refused because the turn it was for is over.
        if (error instanceof RpcError && turn.over) return 'promptRequired'
        throw error
      }
      const receipt = queued.safeParse(answer).data
      if (receipt?.queued === false) return 'promptRequired'
      const messageId = receipt?.messageId
      if (messageId === undefined) return 'unknown'
      const said = early.get(messageId)
      if (said) return said === 'injected' ? 'injected' : 'promptRequired'
      return new Promise<SteerOutcomeWord>(resolve => {
        let timer: NodeJS.Timeout
        const within = (ms: number, then: () => void) => {
          clearTimeout(timer)
          timer = setTimeout(then, ms)
          timer.unref()
        }
        let held = false
        const addition: Addition = {
          turn,
          settle(fate) {
            clearTimeout(timer)
            waiting.delete(messageId)
            if (held) delivery?.(fate === 'injected' ? 'consumed' : fate === 'cleared' ? 'not-delivered' : 'unknown')
            // One that Kiro may still hold is not sent again: it could be answered twice.
            else resolve(fate === 'injected' ? 'injected' : fate === 'cleared' ? 'promptRequired' : 'unknown')
          },
          hurry: () => within(LATE_MS, () => addition.settle('unknown')),
        }
        waiting.set(messageId, addition)
        if (turn.over) return addition.hurry()
        // It cannot be taken back: a tool that runs longer leaves it queued, to be read after.
        within(Math.max(1, deadline - Date.now()), () => {
          if (!delivery) return addition.settle('unknown')
          held = true
          delivery('pending')
          resolve('injected')
        })
      })
    },
    ended(sessionId) {
      const turn = turns.get(sessionId)
      if (!turn) return
      turn.over = true
      turns.delete(sessionId)
      early.clear()
      for (const addition of waiting.values()) if (addition.turn === turn) addition.hurry()
    },
  }
}
