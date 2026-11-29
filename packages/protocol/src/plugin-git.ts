// Values only, and outside `src/types.ts`: it imports `secrets.ts` at run time, which a TypeScript project that does not
// allow `.ts` import extensions cannot follow through the type-only entry.
import { looksSecret } from './secrets.ts'

/** Validates each repository path segment after one UTF-8 decoding pass, preserving escapes for the HTTP request. */
export function gitPluginRepositoryAddress(value: string): { encoded: string; decoded: string } | undefined {
  if (value.length > 512) return undefined
  const match = /^(https:\/\/[A-Za-z0-9.[\]:-]+)\/([^?#]+)$/iu.exec(value)
  if (!match) return undefined
  const [, origin, rawPath] = match
  const path = rawPath.replace(/\/$/u, '')
  let segments: string[]
  try {
    segments = path.split('/').map(segment => decodeURIComponent(segment))
  } catch {
    return undefined
  }
  const forbidden = /[%/?#\\\s\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || forbidden.test(segment.replaceAll(' ', ''))))
    return undefined
  const decoded = `${origin}/${segments.join('/')}`
  if (looksSecret(decoded)) return undefined
  const encoded = `${origin}/${encodeURI(path).replace(/%25(?=[\da-f]{2})/giu, '%')}`
  return encoded.length <= 512 ? { encoded, decoded } : undefined
}
