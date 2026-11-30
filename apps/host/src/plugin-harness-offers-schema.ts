// The `harnesses` a plugin package declares in latch-plugin.json (docs/PLUGIN-DEVELOPMENT.md#提供-harness). The same
// rules as `harnessOfferSchema` in @latch-code/core's registry, which checks each one again when it is registered; kept apart
// so `latch-plugin check` bundles only this with the manifest schema, not the registry.
import { z } from 'zod'
import { validHarnessQueueMeta } from '@latch-code/protocol'

const MAX_OFFERS = 8
const VALUE_BYTES = 1024
const arg = z
  .string()
  .max(VALUE_BYTES)
  .refine(text => Buffer.byteLength(text) <= VALUE_BYTES && !text.includes('\0') && !/\{[^{}]*\}/u.test(text), 'invalid')
const offerSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(240).optional(),
  // A program name found on PATH: no path separators, spaces or control characters.
  command: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/u),
  args: z.array(arg).max(32),
  login: z.strictObject({ args: z.array(arg).max(32) }).optional(),
  install: z.string().max(240).optional(),
  // Where the program reports its service's queue (PluginHarnessOffer.queue): a dotted path into an update's `_meta`.
  queue: z.strictObject({ meta: z.string().max(260).refine(validHarnessQueueMeta, 'invalid') }).optional(),
})

export const pluginHarnessOffersSchema = z
  .array(offerSchema)
  .max(MAX_OFFERS)
  .refine(offers => new Set(offers.map(offer => offer.id)).size === offers.length, 'duplicate id')
