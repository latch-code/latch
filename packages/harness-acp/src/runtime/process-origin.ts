/** What an idle process was started with, to tell before its next turn whether it can still do its work. */
import os from 'node:os'
import { stampOf } from '../version.ts'

export interface ProcessOrigin {
  command: string
  /** The program file's identity (`stampOf`). */
  program?: string
  network: string
}

/** Networks between this computer and its own virtual machines or containers: they come and go with those. */
const OWN_NETWORK = /^(?:bridge\d{3}|vmnet|vmenet|vnic|vboxnet|docker|br-|veth|virbr|cni|flannel|cali|lxc|lxd|podman)/u

/**
 * The addresses this computer has on its networks, VPN interfaces included: a connection opened under others is dead,
 * and its owner waits minutes to learn it. An IPv6 address counts by its /64, since temporary ones change by themselves.
 */
function networkSignature(): string {
  const addresses = new Set<string>()
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (OWN_NETWORK.test(name)) continue
    for (const { address, family, internal } of entries ?? []) {
      if (internal || address.startsWith('169.254.') || /^fe[89ab]/iu.test(address)) continue
      addresses.add(`${name} ${family === 'IPv4' ? address : ipv6Network(address)}`)
    }
  }
  return [...addresses].sort().join('\n')
}

function ipv6Network(address: string): string {
  const [head = [], tail = []] = address.split('::').map(part => part.split(':').filter(Boolean))
  return [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail].slice(0, 4).join(':')
}

export function processOrigin(command: string): ProcessOrigin {
  const program = stampOf(command)
  return { command, ...(program !== undefined ? { program } : {}), network: networkSignature() }
}

/** A program file that cannot be read now, as in the middle of its upgrade, says nothing: a new start would only fail. */
export function originChanged(origin: ProcessOrigin): boolean {
  const program = stampOf(origin.command)
  return (program !== undefined && program !== origin.program) || networkSignature() !== origin.network
}
