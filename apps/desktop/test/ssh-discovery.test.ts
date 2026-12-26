import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { buildDiscoveredSshTarget, createSshDiscovery, parseDnsSdBrowseLine, parseDnsSdLookupLine } =
  require('../src/ssh-discovery.cjs') as {
    parseDnsSdBrowseLine(line: string): { action: 'Add' | 'Rmv'; domain: string; instanceName: string } | undefined
    parseDnsSdLookupLine(line: string): { hostName: string; port: number } | undefined
    buildDiscoveredSshTarget(input: { hostName: string; port: number; username?: string }):
      | {
          hostName: string
          port: number
          target: string
        }
      | undefined
    createSshDiscovery(options?: {
      platform?: NodeJS.Platform
      dnsSdPath?: string
      spawnProcess?: (file: string, args: string[], options: unknown) => FakeChild
      getUsername?: () => string
      getHostname?: () => string
      lookupTimeoutMs?: number
      maxLifetimeMs?: number
    }): {
      subscribe(listener: (hosts: Array<{ name: string; hostName: string; port: number; target: string }>) => void): () => void
      stopAll(): void
      isActive(): boolean
    }
  }

class FakeStdout extends EventEmitter {
  setEncoding(_encoding: string) {}
}

class FakeChild extends EventEmitter {
  readonly stdout = new FakeStdout()
  killed = false
  constructor(readonly args: string[]) {
    super()
  }
  kill() {
    this.killed = true
    this.emit('close', 0)
  }
}

describe('on-demand Bonjour _ssh._tcp discovery', () => {
  it('parses dns-sd browse and lookup lines and rejects unsafe names or targets', () => {
    expect(parseDnsSdBrowseLine('12:35:01.123  Add        3   4 local.               _ssh._tcp.           Studio Mac mini')).toEqual({
      action: 'Add',
      interfaceIndex: '4',
      domain: 'local',
      instanceName: 'Studio Mac mini',
    })
    expect(parseDnsSdBrowseLine('12:35:04.456  Rmv        2   4 local.               _ssh._tcp.           Studio Mac mini')).toEqual({
      action: 'Rmv',
      interfaceIndex: '4',
      domain: 'local',
      instanceName: 'Studio Mac mini',
    })
    expect(parseDnsSdBrowseLine('12:35:01.123  Add  3  4 local. _ssh._tcp. bad\u0007name')).toBeUndefined()

    expect(
      parseDnsSdLookupLine('12:35:01.200  Studio\\032Mac._ssh._tcp.local. can be reached at Studio-Mac-mini.local.:22 (interface 4)'),
    ).toEqual({
      hostName: 'Studio-Mac-mini.local',
      port: 22,
    })
    expect(parseDnsSdLookupLine('can be reached at Office-Mac.local.:2222 (interface 6)')).toEqual({
      hostName: 'Office-Mac.local',
      port: 2222,
    })
    expect(parseDnsSdLookupLine('can be reached at -bad.local.:22')).toBeUndefined()

    expect(buildDiscoveredSshTarget({ hostName: 'Studio-Mac-mini.local.', port: 22, username: 'alice' })).toEqual({
      hostName: 'Studio-Mac-mini.local',
      port: 22,
      target: 'alice@Studio-Mac-mini.local',
    })
    expect(buildDiscoveredSshTarget({ hostName: 'Office-Mac.local', port: 2222, username: 'alice' })).toEqual({
      hostName: 'Office-Mac.local',
      port: 2222,
      target: 'alice@Office-Mac.local:2222',
    })
  })

  it('starts dns-sd only while subscribed, filters out self hostname, handles removals, and kills child processes on close', () => {
    const spawned: FakeChild[] = []
    const discovery = createSshDiscovery({
      platform: 'darwin',
      getUsername: () => 'alice',
      getHostname: () => 'My-MacBook.local',
      spawnProcess: (_file, args) => {
        const child = new FakeChild(args)
        spawned.push(child)
        return child
      },
    })

    expect(discovery.isActive()).toBe(false)
    expect(spawned).toHaveLength(0)

    const snapshots: Array<Array<{ name: string; hostName: string; port: number; target: string }>> = []
    const unsubscribe = discovery.subscribe(hosts => {
      snapshots.push(hosts)
    })

    expect(discovery.isActive()).toBe(true)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.args).toEqual(['-B', '_ssh._tcp', 'local.'])

    // Emit self + two remote Macs on browse stream.
    spawned[0]!.stdout.emit(
      'data',
      ['12:00:00.001  Add  3  4 local.  _ssh._tcp.  My MacBook', '12:00:00.002  Add  3  4 local.  _ssh._tcp.  Mac mini'].join('\n') + '\n',
    )
    expect(spawned).toHaveLength(3)
    expect(spawned[1]!.args).toEqual(['-L', 'My MacBook', '_ssh._tcp', 'local.'])
    expect(spawned[2]!.args).toEqual(['-L', 'Mac mini', '_ssh._tcp', 'local.'])

    // Self resolves to My-MacBook.local -> filtered out; Mac mini resolves -> emitted and lookup child killed immediately.
    spawned[1]!.stdout.emit('data', 'My\\032MacBook can be reached at My-MacBook.local.:22 (interface 4)\n')
    expect(spawned[1]!.killed).toBe(true)
    spawned[2]!.stdout.emit('data', 'Mac\\032mini can be reached at Studio-Mini.local.:22 (interface 4)\n')
    expect(spawned[2]!.killed).toBe(true)

    expect(snapshots.at(-1)).toEqual([
      {
        name: 'Mac mini',
        hostName: 'Studio-Mini.local',
        port: 22,
        target: 'alice@Studio-Mini.local',
      },
    ])

    // Dual-interface advertisements (e.g. Wi-Fi if=4 + AWDL if=7): removing one interface keeps the host until all leave.
    spawned[0]!.stdout.emit('data', '12:00:02.000  Add  3  7 local.  _ssh._tcp.  Mac mini\n')
    expect(spawned).toHaveLength(3)
    spawned[0]!.stdout.emit('data', '12:00:04.000  Rmv  2  7 local.  _ssh._tcp.  Mac mini\n')
    expect(snapshots.at(-1)).toHaveLength(1)

    // Final interface Rmv removes the host from the list.
    spawned[0]!.stdout.emit('data', '12:00:05.000  Rmv  2  4 local.  _ssh._tcp.  Mac mini\n')
    expect(snapshots.at(-1)).toEqual([])

    // Closing the panel immediately kills the browse process.
    unsubscribe()
    expect(spawned[0]!.killed).toBe(true)
    expect(discovery.isActive()).toBe(false)
  })
})
