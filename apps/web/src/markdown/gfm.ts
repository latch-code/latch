import type { Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'

type RemarkPlugin = NonNullable<Options['remarkPlugins']>[number]

// Single-tilde strikethrough misfires on numeric ranges (`10~20 ... 30~40`) and approximations (`~10ms`).
// Keep double-tilde `~~...~~` as the only strikethrough delimiter, matching `closeInline.ts`.
export const gfm: RemarkPlugin = [remarkGfm, { singleTilde: false }]
