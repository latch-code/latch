import { FolderGlyph, Icon, type IconSize } from '@latch-code/ui'
import { fileNameIcon, referenceIcon, withoutPosition } from '../fileReference.ts'
import { lookupMaterialIcon, materialSprite } from './fileTypeIcons.ts'

let spriteWarmed: Promise<void> | null = null

/** Warms the SVG sprite asset once in the browser HTTP cache; the lookup table itself is bundled synchronously. */
export function preloadFileTypeIcons(): Promise<void> {
  if (!spriteWarmed) {
    spriteWarmed =
      typeof fetch === 'function' && materialSprite && !materialSprite.startsWith('data:')
        ? fetch(materialSprite, { credentials: 'same-origin' })
            .then(() => undefined)
            .catch(() => {
              spriteWarmed = null
            })
        : Promise.resolve()
  }
  return spriteWarmed
}

/** Mentions name a literal file or directory. References in replies may also name a folder or a source location. */
export function FileTypeIcon({
  path,
  directory = false,
  mention = false,
  size = 14,
}: {
  path: string
  directory?: boolean
  mention?: boolean
  size?: IconSize
}) {
  if (directory) return <Icon icon={FolderGlyph} size={size} />
  const filePath = mention ? path : withoutPosition(path).replace(/\/+$/u, '')
  const icon = mention || !path.trim().endsWith('/') ? lookupMaterialIcon(filePath) : undefined
  if (!icon) return <Icon icon={mention ? fileNameIcon(path.slice(path.lastIndexOf('/') + 1)) : referenceIcon(path)} size={size} />
  return (
    <svg className="ui-icon" data-file-icon={icon.id} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {icon.light && <use href={`${materialSprite}#${icon.light}`} width={16} height={16} data-theme-art="light" />}
      <use href={`${materialSprite}#${icon.id}`} width={16} height={16} data-theme-art={icon.light ? 'dark' : undefined} />
    </svg>
  )
}
