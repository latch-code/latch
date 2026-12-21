import material from '../assets/file-types/material.json'
import sprite from '../assets/file-types/material.svg?no-inline'

export interface MaterialIcon {
  id: string
  light: string | undefined
}

function iconsByName(icons: Readonly<Record<string, string>>, light: Readonly<Record<string, string>>): ReadonlyMap<string, MaterialIcon> {
  const lightIcons = new Map(Object.entries(light))
  return new Map(Object.entries(icons).map(([key, id]) => [key, { id, light: lightIcons.get(key) }]))
}

const FILE_NAMES = iconsByName(material.fileNames, material.light.fileNames)
const FILE_EXTENSIONS = iconsByName(material.fileExtensions, material.light.fileExtensions)
const LONGEST_EXTENSION = Math.max(...Array.from(FILE_EXTENSIONS.keys(), extension => extension.length))

export const materialSprite = sprite

export function lookupMaterialIcon(path: string): MaterialIcon | undefined {
  const slash = path.lastIndexOf('/')
  if (slash > 0) {
    const parentStart = path.lastIndexOf('/', slash - 1) + 1
    const qualified = FILE_NAMES.get(path.slice(parentStart).toLowerCase())
    if (qualified) return qualified
  }
  const lower = path.slice(slash + 1).toLowerCase()
  const named = FILE_NAMES.get(lower)
  if (named) return named
  // A name can end in several known suffixes (e.g. `view.test.tsx`). Use the longest match.
  const start = Math.max(0, lower.length - LONGEST_EXTENSION - 1)
  for (let dot = lower.indexOf('.', start); dot >= 0; dot = lower.indexOf('.', dot + 1)) {
    const icon = FILE_EXTENSIONS.get(lower.slice(dot + 1))
    if (icon) return icon
  }
  return undefined
}
