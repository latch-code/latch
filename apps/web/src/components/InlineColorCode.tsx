import type { ComponentProps } from 'react'
import { splitInlineColorHead } from '../markdown/inlineColor.ts'

/** Inline code token prefixed with a 10×10 CSS colour swatch while preserving literal copy and find-in-page text. */
export function InlineColorCode({
  text,
  swatch,
  className,
  ...props
}: Omit<ComponentProps<'code'>, 'children'> & { text: string; swatch: string }) {
  const [head, rest] = splitInlineColorHead(text)
  return (
    <code {...props} className={className ? `${className} message-color-code` : 'message-color-code'}>
      <span className="message-color-head">
        <span className="message-color-swatch" style={{ backgroundColor: swatch }} aria-hidden="true" />
        {head}
      </span>
      {rest}
    </code>
  )
}
