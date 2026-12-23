import { useEffect, useSyncExternalStore } from 'react'
import { Icon, type IconSize } from '@latch-code/ui'
import { fileNameIcon, referenceIcon, withoutPosition } from '../fileReference.ts'
import type { MaterialIcon } from './fileTypeIcons.ts'

interface LoadedFileTypeIcons {
  sprite: string
  lookup: (path: string) => MaterialIcon | undefined
}

let loaded: LoadedFileTypeIcons | null = null
let pending: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): LoadedFileTypeIcons | null {
  return loaded
}

/** Loads the material file-type lookup table and warms the SVG sprite once before swapping icons. */
export function preloadFileTypeIcons(): Promise<void> {
  if (loaded) return Promise.resolve()
  if (!pending) {
    pending = import('./fileTypeIcons.ts')
      .then(async module => {
        if (typeof fetch === 'function' && module.materialSprite && !module.materialSprite.startsWith('data:')) {
          await fetch(module.materialSprite, { credentials: 'same-origin' }).catch(() => undefined)
        }
        loaded = { sprite: module.materialSprite, lookup: module.lookupMaterialIcon }
        for (const listener of listeners) listener()
      })
      .catch(() => {
        pending = null
      })
  }
  return pending
}

/** Mentions name a literal file. References in replies may also name a folder or a source location. */
export function FileTypeIcon({ path, mention = false, size = 14 }: { path: string; mention?: boolean; size?: IconSize }) {
  const icons = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(() => {
    if (!loaded) void preloadFileTypeIcons()
  }, [])
  const filePath = mention ? path : withoutPosition(path).replace(/\/+$/u, '')
  const icon = icons && (mention || !path.trim().endsWith('/')) ? icons.lookup(filePath) : undefined
  if (!icon || !icons)
    return <Icon icon={mention ? fileNameIcon(path.slice(path.lastIndexOf('/') + 1)) : referenceIcon(path)} size={size} />
  return (
    <svg className="ui-icon" data-file-icon={icon.id} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {icon.light && <use href={`${icons.sprite}#${icon.light}`} width={16} height={16} data-theme-art="light" />}
      <use href={`${icons.sprite}#${icon.id}`} width={16} height={16} data-theme-art={icon.light ? 'dark' : undefined} />
    </svg>
  )
}
