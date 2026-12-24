/** What a handshake recording keeps of an agent's answer to `initialize`: the driver's own reading of it, and no text of the agent's but what a replay compares. */
import type { z } from 'zod'
import { initializeResult } from '../../src/protocol.ts'

/** The texts kept as the agent said them: its name and version, and what Latch tells login methods apart by. */
const KEPT_TEXT: ReadonlySet<string> = new Set([
  'agentInfo.name',
  'agentInfo.version',
  '_meta.agentVersion',
  'authMethods[].id',
  'authMethods[].type',
])
/** What stands for a text by the kind of field it was in. */
const PLACEHOLDERS: Readonly<Record<string, string>> = { name: '<name>', description: '<description>', title: '<title>', label: '<label>' }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A value the schema does not look into, or one of a shape it does not expect: its JSON type, and nothing it holds. */
function standIn(value: unknown, key: string): unknown {
  if (typeof value === 'string') return value ? (PLACEHOLDERS[key] ?? '<text>') : value
  if (Array.isArray(value)) return []
  if (isRecord(value)) return {}
  return value
}

interface Def {
  type: string
  shape?: Record<string, z.ZodType>
  innerType?: z.ZodType
  element?: z.ZodType
  valueType?: z.ZodType
}

/**
 * `value` as `schema` reads it. Keys the schema has no field for are left out; a field it reads without looking inside
 * (`z.unknown()`: a capability that counts when present) keeps its JSON type alone; a text becomes a placeholder unless
 * its path is listed. A value of a shape the schema does not expect keeps that shape's type, so a replay still finds
 * the schema losing it.
 */
function read(value: unknown, schema: z.ZodType, path: string, key: string): unknown {
  const def = schema.def as unknown as Def
  if (value === null || value === undefined) return value
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'catch':
    case 'default':
      return read(value, def.innerType!, path, key)
    case 'object':
      if (!isRecord(value)) return standIn(value, key)
      return Object.fromEntries(
        Object.entries(def.shape!)
          .filter(([name]) => Object.hasOwn(value, name))
          .map(([name, field]) => [name, read(value[name], field, path ? `${path}.${name}` : name, name)]),
      )
    case 'array':
      return Array.isArray(value) ? value.map(item => read(item, def.element!, `${path}[]`, key)) : standIn(value, key)
    case 'record':
      // The keys are names the agent's program chose, such as a variable a login sets; the values are read as any field.
      return isRecord(value)
        ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, read(item, def.valueType!, `${path}{}`, key)]))
        : standIn(value, key)
    case 'string':
      return typeof value === 'string' && KEPT_TEXT.has(path) ? value : standIn(value, key)
    case 'number':
    case 'boolean':
      return typeof value === def.type ? value : standIn(value, key)
    default:
      return standIn(value, key)
  }
}

/** The answer to `initialize` as a handshake transcript keeps it (`sanitizeHandshake` in the test kit). */
export function readInitializeAnswer(answer: unknown): unknown {
  return read(answer, initializeResult, '', '')
}
