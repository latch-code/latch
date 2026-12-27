/** Only public metadata travels in a tab listing. The private key stays in the isolated document. */
export interface BrowserInputOffer {
  handoffId: string
  origin: string
  field: 'password' | 'code' | 'username'
  publicKey: string
  expiresAt: number
}

/** A single-use envelope for a specific offer. Never include the field value. */
export interface BrowserInputEnvelope {
  tabId: string
  handoffId: string
  requestId: string
  ciphertext: string
}
export type BrowserInputResult = 'filled' | 'stale' | 'unknown'
