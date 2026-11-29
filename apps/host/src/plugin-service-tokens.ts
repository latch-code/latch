// A Host-managed service's own token (docs/PLUGIN-DEVELOPMENT.md#托管服务): `lst1.` and 32 random bytes, new at each
// start, held only in Host memory and the 0600 file `{tokenFile}` names. It stops other users of this computer from using
// the service's loopback port; same-user processes are trusted anyway. The Host sends it, in place of any saved key, only
// on calls to a provider record that came from that service's offer, and only to the offer's current address.
import { randomBytes } from 'node:crypto'
import { isProviderKind } from '@latch-code/protocol'
import { anthropicHeaders } from './plugins/providers/anthropic-wire.ts'
import { chatHeaders } from './plugins/providers/chat-wire.ts'

const SERVICE_TOKEN_PREFIX = 'lst1.'

export const newServiceToken = (): string => `${SERVICE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`

/** What the service manager says of an offer now: its token and address while the service that offers it runs with one. */
export interface OfferTokens {
  offerToken(pluginId: string, offerId: string): { token: string; baseURL: string } | undefined
}

/** A provider record as far as its key goes: added from (or owned through) a plugin's offer, at the address it saved. */
interface KeyedRecord {
  kind: string
  baseURL: string
  offer?: { pluginId: string; id: string } | undefined
}

/** The current token for a call to `record`, or undefined when the record is not that running service's offer at its address. */
export function tokenFor(source: OfferTokens, record: KeyedRecord): string | undefined {
  if (!record.offer) return undefined
  const current = source.offerToken(record.offer.pluginId, record.offer.id)
  return current && current.baseURL === record.baseURL ? current.token : undefined
}

/** The key headers of the record's protocol, as its connector sends them, carrying the token. */
function keyHeaders(kind: string, token: string): Record<string, string> {
  if (!isProviderKind(kind)) return {}
  return kind === 'anthropic' ? anthropicHeaders(token) : chatHeaders(token)
}

/**
 * A connector's request with the current token in place of the key it was built with: a connector keeps the key it
 * was made with, and the token changes with every start of the service. Unchanged when no token applies.
 */
export function withServiceToken(source: OfferTokens, record: KeyedRecord, init: RequestInit): RequestInit {
  const token = tokenFor(source, record)
  if (token === undefined) return init
  const headers = new Headers(init.headers)
  headers.delete('authorization')
  headers.delete('x-api-key')
  for (const [name, value] of Object.entries(keyHeaders(record.kind, token))) headers.set(name, value)
  return { ...init, headers }
}
