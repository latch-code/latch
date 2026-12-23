/**
 * What a handoff inspection says about phones, from the device registry and the push subscriptions and not from who is
 * connected. An alert counts only when this Host can send one now: a subscription kept from a time when APNs was set up
 * reaches nobody once the identity file is gone or the relay bridge is off.
 */
export function phoneReach(input: {
  /** Phones whose credential is valid and whose scopes can approve. */
  approvers: readonly string[]
  /** Whether lock-screen push can leave this Host now. */
  pushReady: boolean
  subscribed(deviceId: string): boolean
}): { phonePaired: boolean; phoneAlerts: boolean } {
  return {
    phonePaired: input.approvers.length > 0,
    phoneAlerts: input.pushReady && input.approvers.some(id => input.subscribed(id)),
  }
}
