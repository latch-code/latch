// Kept apart from egress.ts so code that only recognises a refusal (the plugin source reader, which the bundled
// latch-plugin command uses too) does not load the HTTP client.

/** Plugins declare a structurally identical type of their own (plugins/providers/http.ts); they never import the Host. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export type EgressReason =
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'metadata'
  | 'multicast'
  | 'reserved'
  | 'local-interface'
  | 'redirect'
  | 'protocol'

export class EgressDenied extends Error {
  readonly code = 'egress-denied'
  constructor(
    readonly target: string,
    readonly reason: EgressReason,
    message: string,
  ) {
    super(message)
    this.name = 'EgressDenied'
  }
}
