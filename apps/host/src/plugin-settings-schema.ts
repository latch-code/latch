// The `settings` a plugin declares in latch-plugin.json (docs/PLUGIN-DEVELOPMENT.md#插件设置) and what each field
// accepts. Apart from the store so `latch-plugin check` bundles only this with the manifest schema.
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { PluginSettingField, PluginSettingType, PluginSettingValue } from '@latch-code/protocol'

const TEXT_BYTES = 4096
const PATH_BYTES = 1024
const TYPES = ['text', 'number', 'boolean', 'select', 'path', 'secret'] as const satisfies readonly PluginSettingType[]
export const settingKey = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/u)
const fieldSchema = z
  .strictObject({
    key: settingKey,
    title: z.string().trim().min(1).max(48),
    description: z.string().max(240).optional(),
    type: z.enum(TYPES),
    required: z.literal(true).optional(),
    default: z.union([z.string().max(TEXT_BYTES), z.number().finite(), z.boolean()]).optional(),
    options: z
      .array(z.strictObject({ value: z.string().min(1).max(128), label: z.string().trim().min(1).max(80) }))
      .min(1)
      .max(32)
      .optional(),
  })
  .superRefine((field, context) => {
    const issue = (message: string) => context.addIssue({ code: 'custom', message })
    if ((field.type === 'select') !== (field.options !== undefined)) issue('options are for select fields only, and required there')
    if (field.options && new Set(field.options.map(option => option.value)).size !== field.options.length) issue('duplicate option')
    if (field.default !== undefined && (field.type === 'secret' || field.type === 'path')) issue('no default for secret or path')
    else if (field.default !== undefined && !validSettingValue(field, field.default)) issue('default does not match the type')
  })
/** `settings` in latch-plugin.json: at most 32 fields with unique keys. Optional without a default, so revisions stay. */
export const pluginSettingsSchema = z
  .array(fieldSchema)
  .max(32)
  .refine(fields => new Set(fields.map(field => field.key)).size === fields.length, 'duplicate key')

/** Whether `value` is one this field accepts: its type, within bounds, an option for `select`, absolute for `path`. */
export function validSettingValue(field: Pick<PluginSettingField, 'type' | 'options'>, value: unknown): value is PluginSettingValue {
  const text = (max: number) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max && !value.includes('\0')
  switch (field.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'select':
      return typeof value === 'string' && (field.options ?? []).some(option => option.value === value)
    case 'path':
      return text(PATH_BYTES) && isAbsolute(value as string)
    case 'text':
    case 'secret':
      return text(TEXT_BYTES)
  }
}
