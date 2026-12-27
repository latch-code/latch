import { useContext, useState } from 'react'
import type { Message } from '@latch-code/protocol'
import { ChevronRightGlyph, Collapse, CopyButton, EnterGlyph, ICON_STROKE } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { TranscriptHydrationContext } from '../components/transcriptHydration.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    title: '代码会话已交回',
    show: '查看原文',
    hide: '收起原文',
    detail: '由 Latch 自动转交给 Agent，仅作参考。',
    copy: '复制交回原文',
  },
  {
    title: 'Code session result received',
    show: 'View original',
    hide: 'Hide original',
    detail: 'Forwarded automatically by Latch for the Agent’s reference.',
    copy: 'Copy original result',
  },
)

/** Separate a Host-delivered input from the person's own words. Find and jump-to-message still reveal the full text. */
export function CodeReturnLine({ message }: { message: Message }) {
  useLocale()
  const [open, setOpen] = useState(false)
  const hydration = useContext(TranscriptHydrationContext)
  return (
    <div className="code-return-line" data-message-id={message.id}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <EnterGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
        <span>{COPY.title}</span>
        <span>{open ? COPY.hide : COPY.show}</span>
        <ChevronRightGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
      <Collapse
        data-message-disclosure=""
        open={open}
        lazy={!hydration.forceMount && hydration.revealMessageId !== message.id}
        onReveal={() => setOpen(true)}>
        <div className="code-return-raw">
          <header>
            <span>{COPY.detail}</span>
            <CopyButton size="sm" text={message.text} label={COPY.copy} />
          </header>
          <VisibleText text={message.text} />
        </div>
      </Collapse>
    </div>
  )
}
