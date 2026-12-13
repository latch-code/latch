import { afterEach, expect, it, vi } from 'vitest'
import { readRelayProfile } from '../src/settings/RelaySettings.tsx'
import { readHiddenRelayIds, setRelayHidden } from '../src/settings/relayVisibility.ts'

afterEach(() => vi.unstubAllGlobals())

it('stores only relay IDs and scopes the visibility preference to each Host', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  const relayId = 'a'.repeat(32)
  setRelayHidden('local', relayId, true)
  setRelayHidden('local', 'unexpected-file-content', true)
  expect([...storage]).toEqual([['latch.hidden-relays.local', JSON.stringify([relayId])]])
  expect([...readHiddenRelayIds('other')]).toEqual([])
  expect([...readHiddenRelayIds('local')]).toEqual([relayId])
  setRelayHidden('local', relayId, false)
  expect([...readHiddenRelayIds('local')]).toEqual([])
  expect(storage.size).toBe(0)
})

it('keeps the preference for this page session when browser storage refuses writes', () => {
  const relayId = 'b'.repeat(32)
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {
      throw new Error('storage unavailable')
    },
    removeItem: () => {
      throw new Error('storage unavailable')
    },
  })
  setRelayHidden('blocked-storage', relayId, true)
  expect(readHiddenRelayIds('blocked-storage').has(relayId)).toBe(true)
  setRelayHidden('blocked-storage', relayId, false)
  expect(readHiddenRelayIds('blocked-storage').has(relayId)).toBe(false)
})

const selfProfile = { relayId: 'a'.repeat(32), url: 'https://relay.example/', spkiHash: 'b'.repeat(64) }
const edgeProfile = { relayId: 'c'.repeat(32), url: 'https://relay.example/', kind: 'edge', relayKey: 'd'.repeat(64) }

it('reads only relay addresses the Host and the signed address book accept', () => {
  expect(readRelayProfile(JSON.stringify({ version: 1, profile: selfProfile }))).toEqual(selfProfile)
  expect(readRelayProfile(JSON.stringify({ version: 2, profile: { ...edgeProfile, extraUrls: ['https://other.example:8443/'] } }))).toEqual(
    {
      ...edgeProfile,
      extraUrls: ['https://other.example:8443/'],
    },
  )
  for (const url of ['https://relay.example/?', 'https://relay.example/#', 'https://a_b.example/', 'https://Relay.example/']) {
    expect(() => readRelayProfile(JSON.stringify({ version: 1, profile: { ...selfProfile, url } }))).toThrow()
    expect(() => readRelayProfile(JSON.stringify({ version: 2, profile: { ...edgeProfile, extraUrls: [url] } }))).toThrow()
  }
})

it('preserves the explicit null registration key in old self-hosted and Workers files', () => {
  const openSelf = { ...selfProfile, registrationKey: null }
  const openEdge = { ...edgeProfile, registrationKey: null }
  expect(readRelayProfile(JSON.stringify({ version: 1, profile: openSelf }))).toEqual(openSelf)
  expect(readRelayProfile(JSON.stringify({ version: 2, profile: openEdge }))).toEqual(openEdge)
})

it('rejects malformed or mixed profiles and repeated addresses without reflecting the file', () => {
  const alternate = 'https://other.example/'
  for (const file of [
    'unexpected-file-content',
    JSON.stringify({ version: 1, profile: 'unexpected-file-content' }),
    JSON.stringify({ version: 1, profile: { ...selfProfile, kind: 'edge' } }),
    JSON.stringify({ version: 1, profile: { ...selfProfile, shard: 0 } }),
    JSON.stringify({ version: 2, profile: { ...edgeProfile, spkiHash: selfProfile.spkiHash } }),
    JSON.stringify({ version: 2, profile: { ...edgeProfile, extraUrls: [edgeProfile.url] } }),
    JSON.stringify({ version: 2, profile: { ...edgeProfile, extraUrls: [alternate, alternate] } }),
    JSON.stringify({ version: 3, profile: edgeProfile }),
  ])
    expect(() => readRelayProfile(file)).toThrow(/^Invalid relay profile$/u)
})
