import { z } from 'zod'

// The CLI may only retain and replay the same bounded, source-free requests the Host accepts.
export const requestId = z.string().min(8).max(128)
export const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const installId = z.string().regex(/^[A-Za-z0-9_-]{22}$/u)
const reviewFields = { baseAppliedRevision: hash.nullable().optional(), reviewedInstallId: installId.optional() }
export const revisionSchema = z.strictObject({ requestId, revision: hash })
export const applySchema = revisionSchema.extend({ ...reviewFields, reviewedWiringHash: hash.optional() })
export const cliApplySchema = applySchema.extend({ expectedEnabled: z.boolean().optional() })
export const deleteSchema = z.strictObject({
  requestId,
  baseRevision: hash,
  reviewedInstallId: installId.optional(),
  deleteData: z.boolean().optional(),
})
export const enabledSchema = z.strictObject({ requestId, enabled: z.boolean(), ...reviewFields })
export const catalogPreviewSchema = z.strictObject({ pluginId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u) })
export const catalogStageSchema = catalogPreviewSchema.extend({
  requestId,
  revision: hash,
  update: z.strictObject({ installId, baseRevision: hash }).optional(),
})
