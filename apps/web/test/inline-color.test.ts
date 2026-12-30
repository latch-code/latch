import { describe, expect, it } from 'vitest'
import { parseInlineColor, splitInlineColorHead } from '../src/markdown/inlineColor.ts'

describe('parseInlineColor', () => {
  it('accepts 6-digit and 8-digit hex colour literals including equal-channel neutral greys and black', () => {
    for (const color of [
      '#6b9bfa',
      '#1D52C4',
      '#ffffff',
      '#18181b',
      '#0b0b0b',
      '#000000',
      '#00000080',
      '#111111',
      '#161616',
      '#222222',
      '#757575',
      '#6b9bfa80',
    ]) {
      expect(parseInlineColor(color), color).toBe(color)
    }
  })

  it('rejects issue, PR, zero-padded ticket and date hash numbers across 1–8 digits as well as 3/4-digit hex shorthands', () => {
    for (const token of [
      '#1',
      '#89',
      '#92',
      '#102',
      '#149',
      '#404',
      '#999',
      '#3597',
      '#8070',
      '#1049',
      '#9999',
      '#11777',
      '#13980',
      '#13952',
      '#12274',
      '#12944',
      '#000042',
      '#001234',
      '#003597',
      '#100000',
      '#123456',
      '#210492',
      '#654321',
      '#12345678',
      '#20261230',
      '#87654321',
      '#fff',
      '#000',
      '#abc',
      '#fff8',
      '#0000',
      '#1a2b',
    ]) {
      expect(parseInlineColor(token), token).toBeUndefined()
    }
  })

  it('never flashes a transient swatch on intermediate streaming prefixes of issue numbers or 6-digit hex colours', () => {
    for (const full of ['#11777', '#3597', '#123456', '#001234']) {
      for (let len = 1; len <= full.length; len++) {
        expect(parseInlineColor(full.slice(0, len)), full.slice(0, len)).toBeUndefined()
      }
    }
    const hex = '#6b9bfa'
    for (let len = 1; len < hex.length; len++) {
      expect(parseInlineColor(hex.slice(0, len)), hex.slice(0, len)).toBeUndefined()
    }
    expect(parseInlineColor(hex)).toBe(hex)
  })

  it('accepts browser-valid CSS Color 4 functional literals including high-precision floats', () => {
    for (const color of [
      'rgb(36, 97, 224)',
      'rgba(18, 18, 28, 0.075)',
      'rgba(255, 255, 255, 1.0)',
      'rgba(0, 0, 0, .5)',
      'rgb(100%, 50%, 0%)',
      'rgb(36 97 224 / 80%)',
      'rgb(100% 50% 0% / 0.25)',
      'hsl(212, 92%, 45%)',
      'hsla(-30deg, 80%, 50%, 0.4)',
      'hsl(0.5turn 100% 50% / 50%)',
      'hwb(194 0% 0%)',
      'hwb(210deg 10% 20% / .6)',
      'lab(62% 24 -38 / 0.9)',
      'lch(65 42 258deg)',
      'oklch(65% 0.15 250)',
      'oklch(0.68 0.14 255)',
      'oklch(0.6279553 0.2576833 29.2338851)',
      'oklch(.68 .14 255deg / .8)',
      'oklab(0.65 -0.1 0.12)',
      'oklab(65% -25% 30% / 0.5)',
      'color(display-p3 0.92 0.35 0.1)',
      'color(srgb 1 0.5 0 / 0.8)',
    ]) {
      expect(parseInlineColor(color), color).toBe(color)
    }
  })

  it('rejects edge whitespace, malformed channel mixes, out-of-range values, variables, code calls and declarations', () => {
    for (const invalid of [
      ' #6b9bfa',
      '#6b9bfa ',
      ' #6b9bfa ',
      '\t#6b9bfa',
      ' rgb(36, 97, 224)',
      'rgb(36, 97, 224) ',
      'rgb (36, 97, 224)',
      'rgb(100%, 50, 0)',
      'rgb(255 50% 0)',
      'rgb(256, 0, 0)',
      'rgba(0, 0, 0, 1.5)',
      'rgba(1, 2, 3, 4)',
      'hsl(120, 120%, 50%)',
      'hsl(120 50 50)',
      'hwb(120, 10%, 20%)',
      'lab(120 0 0)',
      'lch(50, 30, 120)',
      'oklch(0.68, 0.14, 255)',
      'oklch(1.5 0.1 250)',
      'color(unknown 0.5 0.5 0.5)',
      'color(part)',
      'oklch(source)',
      'rgb(r, g, b)',
      'var(--ink)',
      'calc(1 + 2)',
      'url(https://a.test)',
      'color-mix(in srgb, #ffffff 50%, #000000)',
      'oklch(from #6b9bfa l c h)',
      'red',
      'transparent',
      'currentColor',
      '#6b9bfa;color:red',
      '\\#6b9bfa',
    ]) {
      expect(parseInlineColor(invalid), invalid).toBeUndefined()
    }
  })

  it('splits functional heads after the opening parenthesis while keeping hex literals intact', () => {
    expect(splitInlineColorHead('#6b9bfa')).toEqual(['#6b9bfa', ''])
    expect(splitInlineColorHead('oklch(0.68 0.14 255)')).toEqual(['oklch(', '0.68 0.14 255)'])
  })
})
