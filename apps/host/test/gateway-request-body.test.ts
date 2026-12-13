import { describe, expect, it } from 'vitest'
import { withUsage } from '../src/model-gateway.ts'
import { decodeAnthropic } from '../src/model-gateway/in/anthropic.ts'

const usage = (text: string) => {
  const fields = JSON.parse(text) as Record<string, unknown>
  return { text: withUsage('chat-completions', fields, text), fields }
}

describe('the request body the gateway forwards', () => {
  it('asks a streamed Chat Completions reply for its usage without writing the rest of the request again', () => {
    const source = ' {"model":"m","seed":123456789012345678901,"temperature":1.10,"messages":[],"stream":true}'
    const { text, fields } = usage(source)
    expect(text).toBe(
      '{"stream_options":{"include_usage":true},"model":"m","seed":123456789012345678901,"temperature":1.10,"messages":[],"stream":true}',
    )
    // What the gateway reads of the request afterwards is what goes.
    expect(fields.stream_options).toEqual({ include_usage: true })
    expect(JSON.parse(text!)).toMatchObject({ ...fields, seed: 123456789012345678901 })
  })

  it('keeps the request’s own stream options and its exact numbers when it has some', () => {
    const { text, fields } = usage(
      '{"model":"m","seed":123456789012345678901,"stream":true,"stream_options":{"continuous_usage_stats":false}}',
    )
    expect(text).toBe(
      '{"model":"m","seed":123456789012345678901,"stream":true,"stream_options":{"continuous_usage_stats":false,"include_usage":true}}',
    )
    expect(fields.stream_options).toEqual({ continuous_usage_stats: false, include_usage: true })
  })

  it('leaves a request alone that is not streamed, already says, or is of another protocol', () => {
    for (const source of [
      '{"model":"m","stream":false}',
      '{"model":"m","stream":true,"stream_options":{"include_usage":false}}',
      '{"model":"m","stream":true,"stream_options":null}',
    ])
      expect(usage(source).text).toBeUndefined()
    const fields = { model: 'm', stream: true }
    expect(withUsage('responses', fields, JSON.stringify(fields))).toBeUndefined()
    expect(fields).toEqual({ model: 'm', stream: true })
  })

  it('decodes an Anthropic request the same from the parse the gateway already made', () => {
    const source = JSON.stringify({
      model: 'claude',
      max_tokens: 100,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [
        {
          name: 'run',
          description: 'd',
          input_schema: { type: 'object', properties: { n: { type: 'integer', maximum: 9007199254740993 } } },
        },
      ],
    })
    const parsed = JSON.parse(source)
    const copy = structuredClone(parsed)
    expect(decodeAnthropic(source, undefined, parsed)).toEqual(decodeAnthropic(source))
    expect(parsed).toEqual(copy)
  })
})
