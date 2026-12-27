import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { derivedUuid } from './teams.ts'

/** The request ID the result turn is sent with: fixed per handoff, so a retry or a restart finds the turn it sent. */
export function resultRequestId(handoffId: string): string {
  const hex = sha256Hex(canonicalJson(['agent-code-result', handoffId]))
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The same batch can produce several handoff rows but only one dedicated input in the source session. */
export function batchResultRequestId(batch: string, agentId: string, deviceId: string, sourceSessionId: string) {
  return derivedUuid(['agent-code-result-batch', batch, agentId, deviceId, sourceSessionId])
}
