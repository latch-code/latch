import { z } from 'zod'

export const PUSH_ACTIONS = {
  'native.push.changed': z.strictObject({ enabled: z.boolean() }),
  'native.push.channel.changed': z.strictObject({
    action: z.enum(['create', 'update', 'delete']),
    kind: z.enum(['bark', 'ntfy', 'webhook']).optional(),
  }),
} as const
