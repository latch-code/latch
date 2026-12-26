// The tokenizer and the streaming closer must agree on 的**“重点”**是 and **日期（说明）**后.
// Do not register ASCII brackets: that would also turn the operators in 2*(3+4)*5 into emphasis.
export const emphasisBrackets = '（）【】〔〕〖〗'
const emphasisPunctuation = Array.from('"“”‘’「」『』《》' + emphasisBrackets)
const extension = { attentionMarkers: { null: emphasisPunctuation.map(char => char.charCodeAt(0)) } }

export const quotedEmphasis = function (this: { data(): object & { micromarkExtensions?: unknown[] } }) {
  const data = this.data()
  data.micromarkExtensions = [...(data.micromarkExtensions ?? []), extension]
}

export const isEmphasisPunctuation = (value: string | undefined): boolean => value !== undefined && emphasisPunctuation.includes(value)
