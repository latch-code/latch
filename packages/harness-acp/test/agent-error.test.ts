import { describe, expect, it } from 'vitest'
import { configFromOptions } from '../src/mapping.ts'
import { RPC, RpcError } from '../src/protocol.ts'
import { agentErrorText } from '../src/runtime/errors.ts'

describe('what an agent says went wrong', () => {
  const text = (message: string, data?: unknown, code: number = RPC.internal) => agentErrorText(new RpcError(code, message, data))

  it('is its own words, without the class of the error before them', () => {
    expect(text('Internal error: rate limited')).toBe('rate limited')
    expect(text('model overloaded', { message: 'other' })).toBe('model overloaded')
    expect(text('Invalid params', 'no such session', -32602)).toBe('Invalid params')
  })

  it('is read from the data where the message is only the class', () => {
    expect(text('Internal error', ' Configuration value not found: PROVIDER ')).toBe('Configuration value not found: PROVIDER')
    for (const field of ['message', 'details', 'detail', 'reason', 'error'])
      expect(text('Internal error', { [field]: 'no provider' }), field).toBe('no provider')
    for (const nothing of [undefined, null, '', '  ', 7, ['a'], { code: 'x' }, { message: { nested: 'x' } }])
      expect(text('Internal error', nothing), JSON.stringify(nothing)).toBe('Internal error')
  })
})

describe('ACP’s `speed` options', () => {
  it('are settings of the model, as the clients know them', () => {
    const options = configFromOptions([
      { id: 'fast', name: 'Fast', category: 'speed', type: 'boolean', currentValue: false },
      {
        id: 'tier',
        name: 'Speed',
        category: 'speed',
        type: 'select',
        currentValue: 'standard',
        options: [{ value: 'standard', name: 'Standard' }],
      },
      { id: 'other', name: 'Other', category: '_own', type: 'boolean', currentValue: true },
    ])
    expect(options.map(option => [option.id, option.category])).toEqual([
      ['fast', 'model_config'],
      ['tier', 'model_config'],
      ['other', '_own'],
    ])
  })
})
