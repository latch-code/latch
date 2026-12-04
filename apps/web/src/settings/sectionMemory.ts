import { useContext, useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { DataInventory, Device, HarnessOfferInfo, McpServersResponse, PluginInfo } from '@latch-code/protocol'
import type { ComputersView } from '../core/shell.ts'
import type { AgentsResponse } from './AgentsSettings.tsx'
import { NavigationContext } from './navigation.tsx'

/** What a section of 设置 read, by section: each the value its list is drawn from. */
export interface SectionReads {
  agents: AgentsResponse
  harnessOffers: HarnessOfferInfo[]
  mcp: McpServersResponse
  data: DataInventory
  plugins: PluginInfo[]
  computers: ComputersView
  devices: Device[]
}

/**
 * The last read of each section, for one settings visit and the audience its snapshot came from (`settingsReadAudience`):
 * a section opened again draws it at once and reads again behind it. Only in memory; a new audience starts empty.
 */
export class SectionMemory {
  readonly #reads = new Map<keyof SectionReads, unknown>()

  constructor(readonly audience: string) {}

  get<K extends keyof SectionReads>(key: K): SectionReads[K] | undefined {
    return this.#reads.get(key) as SectionReads[K] | undefined
  }

  keep<K extends keyof SectionReads>(key: K, value: SectionReads[K]): void {
    this.#reads.set(key, value)
  }
}

/** `useState` for a section's read: it starts from the visit's last read of `key` and keeps each value it is set to. */
export function useSectionRead<K extends keyof SectionReads>(
  key: K,
): [SectionReads[K] | null, Dispatch<SetStateAction<SectionReads[K] | null>>] {
  const { memory } = useContext(NavigationContext)
  const [value, setValue] = useState<SectionReads[K] | null>(() => memory?.get(key) ?? null)
  useEffect(() => {
    if (value !== null) memory?.keep(key, value)
  }, [memory, key, value])
  return [value, setValue]
}
