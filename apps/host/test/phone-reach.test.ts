import { describe, expect, it } from 'vitest'
import { phoneReach } from '../src/phone-reach.ts'

describe('phoneReach', () => {
  it('counts an alert only when this Host can send one now', () => {
    const subscribed = (id: string) => id === 'phone-a'
    expect(phoneReach({ approvers: [], pushReady: true, subscribed })).toEqual({ phonePaired: false, phoneAlerts: false })
    expect(phoneReach({ approvers: ['phone-b'], pushReady: true, subscribed })).toEqual({ phonePaired: true, phoneAlerts: false })
    expect(phoneReach({ approvers: ['phone-a', 'phone-b'], pushReady: true, subscribed })).toEqual({ phonePaired: true, phoneAlerts: true })
    // The subscription outlived the APNs identity or the relay bridge: the phone is paired and hears nothing.
    expect(phoneReach({ approvers: ['phone-a'], pushReady: false, subscribed })).toEqual({ phonePaired: true, phoneAlerts: false })
  })
})
