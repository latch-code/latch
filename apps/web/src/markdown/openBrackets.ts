/** What the tokenizer keeps of a `[` or `![`: balanced once a `]` closed it without making a link of it. */
interface LabelStart {
  type: string
  _balanced?: boolean
}
interface Context {
  _labelStarts?: LabelStart[]
}
type State = (code: number | null) => State | undefined
interface Construct {
  name?: string
  tokenize(this: Context, effects: unknown, ok: State, nok: State): State
}
type Constructs = Record<string, Construct | Construct[]>

/** As the tokenizer does at each `]`, balanced starts at the top are dropped: nothing looks for them again. */
const insideBracket = ({ _labelStarts: starts }: Context): boolean => {
  while (starts?.at(-1)?._balanced) starts.pop()
  return !!starts?.length
}
/** The `]` read just before did not close an `![`. */
const notAfterImage = ({ _labelStarts: starts }: Context): boolean => {
  const last = starts?.at(-1)
  return last?.type !== 'labelImage' || !last._balanced
}
/** When these constructs cannot match. They find it out by reading back through the paragraph, at every word and every `]`. */
const cannotMatch: Partial<Record<string, (context: Context) => boolean>> = {
  emailAutolink: insideBracket,
  wwwAutolink: insideBracket,
  protocolAutolink: insideBracket,
  gfmPotentialFootnoteCall: notAfterImage,
}

const guard = (construct: Construct): Construct => {
  const skip = construct.name && cannotMatch[construct.name]
  if (!skip) return construct
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      return skip(this) ? nok : construct.tokenize.call(this, effects, ok, nok)
    },
  }
}

/** The GFM extension with those constructs answered from the tokenizer's own list of open brackets; what it renders is the same. */
export function withOpenBrackets<T extends object>(extension: T): T {
  const text = Object.entries((extension as { text: Constructs }).text)
  return { ...extension, text: Object.fromEntries(text.map(([code, held]) => [code, Array.isArray(held) ? held.map(guard) : guard(held)])) }
}
