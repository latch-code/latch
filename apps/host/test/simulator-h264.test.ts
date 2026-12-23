// The live picture's avcC rewritten to declare zero reordering, against parameter sets this file writes bit by bit.
import { describe, expect, it } from 'vitest'
import { lowDelayAvcConfig } from '../src/simulator-h264.ts'

/** The recorded stream's own record (packages/testkit/fixtures/simulator-h264.json): one SPS without a VUI, one PPS. */
const RECORDED = Buffer.from('AU0AFf/hAAknTQAVq0HB73oBAAQo7jyA', 'base64')
const PPS = Buffer.from('28ee3c80', 'hex')

// Syntax elements as strings of bits.
const u = (value: number, width: number) => value.toString(2).padStart(width, '0')
const ue = (value: number) => {
  const code = (value + 1).toString(2)
  return '0'.repeat(code.length - 1) + code
}
const se = (value: number) => ue(value > 0 ? value * 2 - 1 : value * -2)

interface Sps {
  profile?: number
  /** What the profiles with a chroma format have after the id. */
  chroma?: string
  frameNum?: number
  /** pic_order_cnt_type and what follows it. */
  order?: string
  refs?: number
  width?: number
  height?: number
  /** frame_mbs_only_flag, and mb_adaptive_frame_field_flag when it is 0. */
  scan?: string
  crop?: number[]
  /** After vui_parameters_present_flag; left out, the flag is 0. */
  vui?: string
  /** After the SPS's own syntax: the trailing bits. */
  tail?: string
}

/** An SPS NAL unit; the defaults are the recorded stream's (220×480, Main, level 2.1). */
function sps(shape: Sps = {}): Buffer {
  let bits =
    u(shape.profile ?? 77, 8)
    + u(0, 8)
    + u(21, 8)
    + ue(0)
    + (shape.chroma ?? '')
    + ue(shape.frameNum ?? 1)
    + (shape.order ?? ue(0) + ue(2))
    + ue(shape.refs ?? 1)
    + '0'
    + ue(shape.width ?? 13)
    + ue(shape.height ?? 29)
    + (shape.scan ?? '1')
    + '1'
    + '1'
    + (shape.crop ?? [0, 2, 0, 0]).map(ue).join('')
    + (shape.vui === undefined ? '0' : `1${shape.vui}`)
    + (shape.tail ?? '1')
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0')
  const nal = [0x27]
  for (let at = 0; at < bits.length; at += 8) {
    const byte = Number.parseInt(bits.slice(at, at + 8), 2)
    if (byte <= 3 && nal.length > 2 && nal.at(-1) === 0 && nal.at(-2) === 0) nal.push(3)
    nal.push(byte)
  }
  return Buffer.from(nal)
}

function avcc(sets: Buffer[], options: { profile?: number; pictureSets?: Buffer[]; extension?: Buffer } = {}): Buffer {
  const listed = (nal: Buffer) => [Buffer.from([nal.length >> 8, nal.length & 0xff]), nal]
  const pictureSets = options.pictureSets ?? [PPS]
  return Buffer.concat([
    Buffer.from([1, options.profile ?? 77, 0, 21, 0xff, 0xe0 | sets.length]),
    ...sets.flatMap(listed),
    Buffer.from([pictureSets.length]),
    ...pictureSets.flatMap(listed),
    options.extension ?? Buffer.alloc(0),
  ])
}

/** Aspect ratio, overscan, video signal, chroma location, timing, both HRDs and pic_struct, all absent. */
const NOTHING = '0'.repeat(8)
/** What a decoder infers for a restriction's first five fields when there is none. */
const INFERRED = `1${ue(2)}${ue(1)}${ue(16)}${ue(16)}`
const restriction = (reorder: number, buffering: number, first = INFERRED) => `1${first}${ue(reorder)}${ue(buffering)}`
const TIMING = `1${u(1, 32)}${u(60, 32)}1`

describe('the live picture’s decoder configuration', () => {
  it('declares zero reordering for the recorded stream and keeps everything else', () => {
    // The builder writes the recorded record itself, so what it writes with a VUI differs in the VUI alone.
    expect(avcc([sps()])).toEqual(RECORDED)
    const rewritten = lowDelayAvcConfig(RECORDED)
    expect(rewritten).toEqual(avcc([sps({ vui: NOTHING + restriction(0, 1) })]))
    // By hand: 27 4d 00 15 ab 41 c1 ef and 0111 1 are the recorded bits up to vui_parameters_present_flag. Then
    // 1, eight absent parts 00000000, bitstream_restriction_flag 1, vectors over boundaries 1, 011 (2), 010 (1),
    // 000010001 (16) twice, max_num_reorder_frames 1 (0), max_dec_frame_buffering 010 (1), and the trailing 1 and zeros.
    expect(rewritten.toString('hex')).toBe('014d0015ffe1000e274d0015ab41c1ef7c03682211a801000428ee3c80')
  })

  it('returns the same object for a record that already declares it', () => {
    const rewritten = lowDelayAvcConfig(RECORDED)
    expect(rewritten).not.toBe(RECORDED)
    expect(lowDelayAvcConfig(rewritten)).toBe(rewritten)
  })

  it('adds a restriction to a VUI without one and keeps its timing', () => {
    const before = `0000${TIMING}000`
    expect(lowDelayAvcConfig(avcc([sps({ refs: 3, vui: `${before}0` })]))).toEqual(
      avcc([sps({ refs: 3, vui: before + restriction(0, 3) })]),
    )
  })

  it('replaces only the last two fields of a restriction that allows reordering', () => {
    const first = `0${ue(3)}${ue(4)}${ue(9)}${ue(10)}`
    expect(lowDelayAvcConfig(avcc([sps({ refs: 2, vui: NOTHING + restriction(2, 4, first) })]))).toEqual(
      avcc([sps({ refs: 2, vui: NOTHING + restriction(0, 2, first) })]),
    )
    // No reference frames still leaves room for the picture being decoded.
    expect(lowDelayAvcConfig(avcc([sps({ refs: 0 })]))).toEqual(avcc([sps({ refs: 0, vui: NOTHING + restriction(0, 1) })]))
  })

  it('reads past every optional part: scaling lists, order counts, aspect ratio, colours and both HRDs', () => {
    // One list that ends itself at its first delta, one of 16 deltas, four absent, one of 64 and one absent.
    const lists = `1${se(-8)}1${se(1).repeat(16)}00001${se(0).repeat(64)}0`
    const hrd = ue(1) + u(4, 4) + u(5, 4) + `${ue(1234)}${ue(2345)}1`.repeat(2) + u(23, 5).repeat(3) + u(24, 5)
    const before = [
      `1${u(255, 8)}${u(4, 16)}${u(3, 16)}`,
      '11',
      `1${u(5, 3)}11${u(1, 8).repeat(3)}`,
      `1${ue(0)}${ue(2)}`,
      TIMING,
      `1${hrd}1${hrd}0`,
      '1',
    ].join('')
    const shape: Sps = {
      profile: 100,
      chroma: `${ue(1)}${ue(0)}${ue(0)}01${lists}`,
      order: `${ue(1)}0${se(-1)}${se(3)}${ue(2)}${se(4)}${se(-4)}`,
      refs: 4,
    }
    expect(lowDelayAvcConfig(avcc([sps({ ...shape, vui: before + restriction(3, 4) })]))).toEqual(
      avcc([sps({ ...shape, vui: before + restriction(0, 4) })]),
    )
  })

  it('writes emulation prevention wherever the new bits need it, at every alignment', () => {
    // 30 zero bits in a row make two zero bytes and a third of at most 3 however they are aligned, and both lengths here
    // shift them.
    for (const frameNum of [0, 1, 3, 7]) {
      for (const wide of [2 ** 30 - 1, 2 ** 31 - 1]) {
        const shape: Sps = { frameNum, crop: [0, wide, 0, wide] }
        const rewritten = lowDelayAvcConfig(avcc([sps(shape)]))
        expect(rewritten).toEqual(avcc([sps({ ...shape, vui: NOTHING + restriction(0, 1) })]))
        const nal = rewritten.subarray(8, 8 + rewritten.readUInt16BE(6))
        expect(nal.includes(Buffer.from([0, 0, 3]))).toBe(true)
        for (const bare of [0, 1, 2]) expect(nal.includes(Buffer.from([0, 0, bare]))).toBe(false)
        expect(lowDelayAvcConfig(rewritten)).toBe(rewritten)
      }
    }
  })

  it('rewrites a High profile SPS, and each of several, keeping the picture sets and the extension after them', () => {
    const high: Sps = { profile: 100, chroma: `${ue(1)}${ue(0)}${ue(0)}00`, refs: 2 }
    const options = { profile: 100, pictureSets: [PPS, Buffer.from('28ce0f2c', 'hex')], extension: Buffer.from('fdf8f800', 'hex') }
    const vui = (buffering: number) => NOTHING + restriction(0, buffering)
    expect(lowDelayAvcConfig(avcc([sps(high), sps()], options))).toEqual(
      avcc([sps({ ...high, vui: vui(2) }), sps({ vui: vui(1) })], options),
    )
    // One that is already so stays as it is beside one that is not.
    expect(lowDelayAvcConfig(avcc([sps({ vui: vui(1) }), sps(high)], options))).toEqual(
      avcc([sps({ vui: vui(1) }), sps({ ...high, vui: vui(2) })], options),
    )
  })

  it('returns anything malformed or not understood as the same object', () => {
    const changed = (at: number, value: number) => {
      const copy = Buffer.from(RECORDED)
      copy[at] = value
      return copy
    }
    const refused: Record<string, Buffer> = {
      version: changed(0, 2),
      'NAL type': changed(8, 0x28),
      'SPS length': changed(7, 0xff),
      'no SPS': avcc([]),
      'empty SPS': avcc([Buffer.alloc(0)]),
      interlaced: avcc([sps({ scan: '00' })]),
      'order count type': avcc([sps({ order: ue(3) })]),
      'reference frames': avcc([sps({ refs: 17 })]),
      'more after the end': avcc([sps({ tail: '101' })]),
      'no trailing bits': avcc([sps({ tail: '' })]),
      'one SPS of two': avcc([sps(), sps({ scan: '00' })]),
      zeros: Buffer.alloc(64),
      ones: Buffer.alloc(64, 0xff),
      text: Buffer.from('not a decoder configuration record'),
    }
    for (const [name, config] of Object.entries(refused)) expect(lowDelayAvcConfig(config), name).toBe(config)
    for (let length = 0; length < RECORDED.length; length++) {
      const config = RECORDED.subarray(0, length)
      expect(lowDelayAvcConfig(config), `${length} bytes`).toBe(config)
    }
    // One wrong bit is either refused or still a whole SPS, whose rewriting then stands.
    for (let bit = 0; bit < RECORDED.length * 8; bit++) {
      const config = changed(bit >> 3, RECORDED[bit >> 3]! ^ (0x80 >> (bit & 7)))
      const once = lowDelayAvcConfig(config)
      expect(lowDelayAvcConfig(once), `bit ${bit}`).toBe(once)
    }
  })
})
