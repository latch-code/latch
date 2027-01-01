import type { Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { withOpenBrackets } from './openBrackets.ts'

type RemarkPlugin = NonNullable<Options['remarkPlugins']>[number]

let extension: object | undefined

// Single-tilde strikethrough misfires on numeric ranges (`10~20 ... 30~40`) and approximations (`~10ms`).
// Keep double-tilde `~~...~~` as the only strikethrough delimiter, matching `closeInline.ts`.
export const gfm: RemarkPlugin = function () {
  remarkGfm.call(this, { singleTilde: false })
  const { micromarkExtensions: extensions } = this.data() as { micromarkExtensions: object[] }
  const stock = extensions.pop()!
  extensions.push((extension ??= withOpenBrackets(stock)))
}
