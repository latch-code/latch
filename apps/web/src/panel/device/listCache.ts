import type { HostApi } from '../../core/api.ts'
import type { SimulatorList } from './model.ts'

/**
 * What the 设备 panel last knew of each Host, so a panel opened again shows its device at once and corrects it with the
 * first answer. In memory only, by the Host's own API object: computers never share it.
 */
const remembered = new WeakMap<HostApi, { list?: SimulatorList; device?: string }>()

export function rememberedList(api: HostApi): SimulatorList | undefined {
  return remembered.get(api)?.list
}

/** Only a list the Host answered with, never a stand-in for a failed read. */
export function rememberList(api: HostApi, list: SimulatorList): void {
  remembered.set(api, { ...remembered.get(api), list })
}

/** The UDID last chosen on the Host, by the person or by following an Agent. */
export function rememberedDevice(api: HostApi): string | undefined {
  return remembered.get(api)?.device
}

/** Nothing chosen yet leaves what was remembered. */
export function rememberDevice(api: HostApi, udid: string | undefined): void {
  if (udid !== undefined) remembered.set(api, { ...remembered.get(api), device: udid })
}
