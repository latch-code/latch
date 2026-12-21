import { z } from 'zod'

export const PUSH_ACTIONS = {
  'native.push.changed': z.strictObject({ enabled: z.boolean() }),
  'native.push.channel.changed': z.strictObject({
    action: z.enum(['create', 'update', 'delete']),
    kind: z.enum(['bark', 'ntfy', 'webhook']).optional(),
  }),
  'native.push.apns.changed': z.strictObject({
    action: z.enum(['save', 'remove']),
    environment: z.enum(['production', 'sandbox']).optional(),
  }),
} as const
