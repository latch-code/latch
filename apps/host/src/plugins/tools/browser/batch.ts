import { z } from 'zod'

/** The broker and its approval preview must agree on exactly which actions will run. */
const reference = z.string().regex(/^e[0-9]{1,6}$/u)
export const browserBatch = z.strictObject({
  tabId: z.string().regex(/^brw_[A-Za-z0-9_-]{22}$/u),
  steps: z
    .array(
      z.discriminatedUnion('action', [
        z.strictObject({ action: z.literal('click'), ref: reference, double: z.boolean().optional(), hover: z.boolean().optional() }),
        z.strictObject({
          action: z.literal('type'),
          ref: reference,
          text: z.string().max(10000),
          clear: z.boolean().optional(),
          submit: z.boolean().optional(),
        }),
        z.strictObject({ action: z.literal('select'), ref: reference, value: z.string().max(500) }),
        z.strictObject({
          action: z.literal('key'),
          key: z.enum([
            'Enter',
            'Tab',
            'Escape',
            'Backspace',
            'Delete',
            'Space',
            'ArrowLeft',
            'ArrowRight',
            'ArrowUp',
            'ArrowDown',
            'Home',
            'End',
            'PageUp',
            'PageDown',
          ]),
        }),
        z
          .strictObject({
            action: z.literal('scroll'),
            ref: reference.optional(),
            direction: z.enum(['left', 'right', 'up', 'down']).optional(),
            amount: z.number().int().min(1).max(10000).optional(),
          })
          .refine(step => step.ref !== undefined || step.direction !== undefined),
      ]),
    )
    .min(1)
    .max(10),
})
