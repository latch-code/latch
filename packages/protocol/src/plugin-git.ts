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

const SSH_USER = '[a-z0-9_][a-z0-9._-]{0,63}'
const SSH_HOST = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*'
const SSH_URL = new RegExp(`^ssh://(?:(${SSH_USER})@)?(${SSH_HOST})(?::(\\d{1,5}))?(/.+)$`, 'iu')
const SCP_LIKE = new RegExp(`^(?:(${SSH_USER})@)?(${SSH_HOST}):(?!/{2})(.+)$`, 'iu')
const SSH_SEGMENT = /^[\p{L}\p{N}_+][\p{L}\p{N}._+-]*$/u

/**
 * A repository address read over SSH, as Git takes it: `[user@]host:path` (relative to the login, unless it starts with
 * `/`) or `ssh://[user@]host[:port]/path`. It is kept as typed, since the two forms can name different paths. The host
 * and user cannot start with `-` (they would be read as ssh options), the path has no `..`, escapes, quotes, spaces or
 * controls, and nothing in it looks like a secret. The short form needs a user or a dotted host, so `name:value` text
 * is not taken for one.
 */
export function gitPluginSshAddress(value: string): { address: string; host: string; port?: number } | undefined {
  if (value.length > 512) return undefined
  const url = SSH_URL.exec(value)
  const scp = url ? undefined : SCP_LIKE.exec(value)
  const [, user, host, port, path] = url ?? (scp ? [scp[0], scp[1], scp[2], undefined, scp[3]] : [])
  if (!host || !path || (scp && !user && !host.includes('.'))) return undefined
  const number = port === undefined ? undefined : Number(port)
  if (number !== undefined && (number < 1 || number > 65535)) return undefined
  const segments = (path.startsWith('/') ? path.slice(1) : path).replace(/\/$/u, '').split('/')
  if (!segments.every(segment => SSH_SEGMENT.test(segment) && segment !== '.' && segment !== '..')) return undefined
  if (looksSecret(value)) return undefined
  return { address: value, host, ...(number === undefined ? {} : { port: number }) }
}
