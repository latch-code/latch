import { createContext, memo, useContext } from 'react'
import { formatQuestionReply, type Message } from '@latch-code/protocol'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { QuoteBlock, UserText, UserTextParts } from './MentionedText.tsx'
import { hasHiddenCharacters, VisibleText } from './VisibleText.tsx'
import { requestTranscriptRow } from './transcriptWindow.ts'

const COPY = defineCopy(
  { source: '查看原提问', sourceFor: (text: string) => `查看原提问：${text}` },
  { source: 'View original question', sourceFor: (text: string) => `View original question: ${text}` },
)

type Reveal = (messageId: string, offset?: number, hold?: boolean) => void
type Questions = NonNullable<Message['suggestedQuestions']>

export const QuestionReplySources = createContext<{ byId: ReadonlyMap<string, Message>; reveal: Reveal | undefined } | undefined>(undefined)

function showQuestion(button: HTMLButtonElement, messageId: string, questionId: string, reveal: Reveal) {
  const pane = button.closest('.transcript')
  const open = () => {
    if (!button.isConnected) return
    const row = pane?.querySelector(`.message-assistant[data-message-id="${CSS.escape(messageId)}"]`)
    const record = row?.querySelector<HTMLDetailsElement>('details.question-result')
    const target = record?.querySelector<HTMLElement>(`[data-question-id="${CSS.escape(questionId)}"]`)
    if (!row || !record || !target) return
    record.open = true
    target.focus({ preventScroll: true })
    // Keep the selected question visible even after a long answer to an earlier question.
    const top = target.getBoundingClientRect().top - row.getBoundingClientRect().top
    reveal(messageId, Math.min(24, 96 - top), true)
  }
  if (requestTranscriptRow(messageId)) requestAnimationFrame(open)
  else open()
}

export function QuestionReply({ sourceId, text }: { sourceId: string; text: string }) {
  const sources = useContext(QuestionReplySources)
  const row = sources?.byId.get(sourceId)
  if (row?.role !== 'assistant' || !row.suggestedQuestions?.length) return <UserText text={text} />
  return (
    <AnswerPairs questions={row.suggestedQuestions} result={row.suggestedAnswer} text={text} sourceId={sourceId} reveal={sources?.reveal} />
  )
}

// A steered message can arrive one frame before its receipt. Only a single unambiguous
// question has a known boundary then. Keep multi-answer text intact until the receipt arrives.
function singleAnswer(questions: Questions, text: string) {
  const split = text.indexOf('\n\n')
  if (split < 0 || text.includes('\n\n> ')) return []
  const answer = text.slice(split + 2)
  if (!answer.trim()) return []
  const heading = text.slice(0, split + 2)
  const pairs = questions.flatMap(({ title, options }, index) =>
    formatQuestionReply([{ question: title, answer: '' }]) === heading
      ? [{ questionId: `q${index}`, question: title, answer, freeText: !options.includes(answer) }]
      : [],
  )
  return pairs.length === 1 ? pairs : []
}

// A newly committed tail updates the index, but not the answers already visible in earlier turns.
const AnswerPairs = memo(function AnswerPairs({
  sourceId,
  text,
  questions,
  result,
  reveal,
}: {
  sourceId: string
  text: string
  questions: Questions
  result: Message['suggestedAnswer']
  reveal: Reveal | undefined
}) {
  useLocale()
  // Answers may themselves contain blank lines and quoted paragraphs. Never infer field boundaries from Markdown.
  const pairs =
    result?.answers.map(({ questionId, label, other, choices }) => ({
      questionId,
      question: label,
      answer: other ?? choices[0] ?? '',
      freeText: other !== undefined,
    })) ?? singleAnswer(questions, text)
  if (!pairs.length || result?.declined || (result && formatQuestionReply(pairs) !== text)) return <UserText text={text} />
  return (
    <dl className="user-question-reply">
      {pairs.map(({ questionId, question, answer, freeText }) => (
        <div key={questionId}>
          <dt>
            <QuoteBlock
              text={question}
              followed
              action={
                reveal
                  ? {
                      tip: COPY.source,
                      label: COPY.sourceFor,
                      open: button => showQuestion(button, sourceId, questionId, reveal),
                    }
                  : undefined
              }
            />
          </dt>
          <dd>{freeText && !hasHiddenCharacters(answer) ? <UserTextParts text={answer} continuation /> : <VisibleText text={answer} />}</dd>
        </div>
      ))}
    </dl>
  )
})
