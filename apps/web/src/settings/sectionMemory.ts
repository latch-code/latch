import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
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

  forget(key: keyof SectionReads): void {
    this.#reads.delete(key)
  }
}

/**
 * `useState` for a section's read: it starts from the visit's last read of `key` and keeps each value it is set to;
 * set to null (a denied read), it forgets the kept one too. When the audience changes, what was read for the earlier
 * one goes at once (ARCHITECTURE: 设置读回只在当前实例的内存里), a late answer to its read never lands, and a value is
 * kept only in the memory it was set under. The setter changes with the memory, so a section that reads in an effect
 * on it reads again for the new audience.
 */
export function useSectionRead<K extends keyof SectionReads>(
  key: K,
): [SectionReads[K] | null, Dispatch<SetStateAction<SectionReads[K] | null>>] {
  type Value = SectionReads[K] | null
  const { memory } = useContext(NavigationContext)
  const [entry, setEntry] = useState<{ value: Value; memory: SectionMemory | undefined }>(() => ({
    value: memory?.get(key) ?? null,
    memory,
  }))
  const latest = useRef(memory)
  useLayoutEffect(() => {
    latest.current = memory
  }, [memory])
  const value = entry.memory === memory ? entry.value : (memory?.get(key) ?? null)
  const setValue = useCallback(
    (next: SetStateAction<Value>) => {
      if (latest.current !== memory) return
      setEntry(current => {
        const base = current.memory === memory ? current.value : (memory?.get(key) ?? null)
        return { value: typeof next === 'function' ? next(base) : next, memory }
      })
    },
    [memory, key],
  )
  useEffect(() => {
    if (!memory || entry.memory !== memory) return
    if (entry.value === null) memory.forget(key)
    else memory.keep(key, entry.value)
  }, [memory, key, entry])
  return [value, setValue]
}
