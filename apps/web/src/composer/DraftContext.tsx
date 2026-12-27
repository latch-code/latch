import type { FileMention } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { conversationTokens } from '../core/conversationReferences.ts'
import { defineCopy, plural } from '../core/i18n.ts'
import { hasFileMention } from '../fileMentions.ts'
import { deliveryHint, type AttachmentDraftController } from '../hooks/useAttachments.ts'
import { FIGURES } from './imageReferences.ts'
import { terminalExcerpts } from './terminalExcerpt.ts'

const COPY = defineCopy(
  {
    images: (n: number) => plural(n, { other: '{n} 张图' }),
    attachments: (n: number) => plural(n, { other: '{n} 个文件' }),
    references: (n: number) => plural(n, { other: '{n} 个文件引用' }),
    conversations: (n: number) => plural(n, { other: '{n} 个会话标记' }),
    logs: (n: number) => plural(n, { other: '{n} 段终端输出' }),
    file: '项目文件引用',
    conversation: '点正文中的标记核对授权',
    text: '随正文发送',
    image: (n: number) => `随附第 ${n} 张`,
    pending: '发送方式待确认',
    waiting: '尚未就绪',
  },
  {
    images: (n: number) => plural(n, { one: '{n} image', other: '{n} images' }),
    attachments: (n: number) => plural(n, { one: '{n} file', other: '{n} files' }),
    references: (n: number) => plural(n, { one: '{n} file reference', other: '{n} file references' }),
    conversations: (n: number) => plural(n, { one: '{n} conversation tag', other: '{n} conversation tags' }),
    logs: (n: number) => plural(n, { one: '{n} terminal excerpt', other: '{n} terminal excerpts' }),
    file: 'Project file reference',
    conversation: 'Check access on the tag in your draft',
    text: 'Included as text',
    image: (n: number) => `Attached image ${n}`,
    pending: 'Delivery method unconfirmed',
    waiting: 'Not ready',
  },
)

/** An inventory of what is already in the input. Reading it never grants access or loads another conversation. */
export function DraftContext({
  controller,
  draft,
  files,
}: {
  controller: AttachmentDraftController
  draft: string
  files: readonly FileMention[]
}) {
  const { items, caps } = controller
  const refs = files.filter(ref => hasFileMention(draft, ref))
  const conversations = [...conversationTokens(draft)]
  const logs = terminalExcerpts(draft)
  if (items.length + refs.length + conversations.length + logs.length < 2) return null
  const images = items.filter(item => item.ref?.kind === 'image')
  const summary = [
    images.length && COPY.images(images.length),
    items.length > images.length && COPY.attachments(items.length - images.length),
    refs.length && COPY.references(refs.length),
    conversations.length && COPY.conversations(conversations.length),
    logs.length && COPY.logs(logs.length),
  ]
    .filter(Boolean)
    .join(' · ')
  const rows = [
    ...items.map(item => {
      const name = item.figure ? FIGURES.label(item.figure) + ' · ' + item.file.name : item.file.name
      const how =
        !item.ref || item.status !== 'ready'
          ? COPY.waiting
          : !caps || caps.pending || controller.checking
            ? COPY.pending
            : (deliveryHint(item.ref, caps)
              ?? (item.ref.kind === 'image' && caps.images
                ? COPY.image(images.indexOf(item) + 1)
                : item.ref.kind === 'text' && caps.text && item.ref.size <= caps.textBytes
                  ? COPY.text
                  : COPY.pending))
      return { name, how }
    }),
    ...refs.map(ref => ({ name: ref.root + ':' + ref.path + (ref.directory ? '/' : ''), how: COPY.file })),
    ...conversations.map(match => ({ name: match[2]!, how: COPY.conversation })),
    ...logs.map(log => ({ name: log.label, how: COPY.text })),
  ]
  return (
    <details className="draft-context">
      <summary>{summary}</summary>
      <div className="draft-context-list">
        {rows.map(({ name, how }, index) => (
          <div key={index} className="draft-context-row">
            <span>
              <VisibleText text={name} />
            </span>
            <span>{how}</span>
          </div>
        ))}
      </div>
    </details>
  )
}
