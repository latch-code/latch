// Declares in an H.264 decoder configuration that pictures come out in the order they were coded. The helper's encoder
// never reorders pictures (AllowFrameReordering is off), but the sequence parameter set (SPS) it writes does not say so:
// without a VUI bitstream restriction a decoder has to assume reordering up to the size of its picture buffer (ITU-T
// H.264 E.2.1), so it holds pictures back and keeps the last ones of a burst until it is flushed. The avcC is the only
// place this stream carries its SPS, so only the avcC is rewritten; pictures are never touched.

/** Thrown for anything that cannot be read with certainty, and caught once in `lowDelayAvcConfig`. */
class Unreadable extends Error {}

function need(condition: boolean): asserts condition {
  if (!condition) throw new Unreadable()
}

const SPS_NAL_TYPE = 7
/** The profiles whose SPS carries the chroma format, bit depths and scaling lists (7.3.2.1.1). */
const CHROMA_PROFILES: ReadonlySet<number> = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135])
const EXTENDED_SAR = 255

class BitReader {
  readonly data: Buffer
  /** In bits. */
  position = 0

  constructor(data: Buffer) {
    this.data = data
  }

  bit(): number {
    need(this.position < this.data.length * 8)
    const bit = (this.data[this.position >> 3]! >> (7 - (this.position & 7))) & 1
    this.position++
    return bit
  }

  flag(): boolean {
    return this.bit() === 1
  }

  /** u(n), up to 32 bits: arithmetic rather than shifts, which are signed. */
  bits(count: number): number {
    let value = 0
    for (let index = 0; index < count; index++) value = value * 2 + this.bit()
    return value
  }

  /** ue(v), refused above `max`. */
  ue(max = Number.MAX_SAFE_INTEGER): number {
    let zeros = 0
    while (this.bit() === 0) need(++zeros <= 32)
    const value = 2 ** zeros - 1 + this.bits(zeros)
    need(value <= max)
    return value
  }

  /** se(v). */
  se(): number {
    const code = this.ue()
    return code % 2 === 1 ? (code + 1) / 2 : -code / 2
  }
}

class BitWriter {
  private readonly bytes: number[] = []
  private count = 0

  bit(bit: number): void {
    if (this.count % 8 === 0) this.bytes.push(0)
    if (bit) this.bytes[this.bytes.length - 1]! |= 0x80 >> (this.count % 8)
    this.count++
  }

  /** ue(v) for the small values written here. */
  ue(value: number): void {
    const code = value + 1
    const width = 32 - Math.clz32(code)
    for (let index = 1; index < width; index++) this.bit(0)
    for (let shift = width - 1; shift >= 0; shift--) this.bit((code >> shift) & 1)
  }

  /** The first `end` bits of `data`, as they are. */
  copy(data: Buffer, end: number): void {
    const reader = new BitReader(data)
    while (reader.position < end) this.bit(reader.bit())
  }

  /** rbsp_trailing_bits: a one, then zeros up to the byte's end, which a new byte starts with anyway. */
  finish(): Buffer {
    this.bit(1)
    return Buffer.from(this.bytes)
  }
}

/** Removes emulation prevention: 00 00 03 stands for 00 00. */
function removePrevention(payload: Buffer): Buffer {
  const out: number[] = []
  let zeros = 0
  for (const byte of payload) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    zeros = byte === 0 ? zeros + 1 : 0
    out.push(byte)
  }
  return Buffer.from(out)
}

/** Adds emulation prevention: after two zero bytes, one of 0–3 is written behind a 03. */
function addPrevention(rbsp: Buffer): Buffer {
  const out: number[] = []
  let zeros = 0
  for (const byte of rbsp) {
    if (zeros >= 2 && byte <= 3) {
      out.push(3)
      zeros = 0
    }
    zeros = byte === 0 ? zeros + 1 : 0
    out.push(byte)
  }
  return Buffer.from(out)
}

/** scaling_list(), read only to get past it. */
function skipScalingList(reader: BitReader, size: number): void {
  let last = 8
  let next = 8
  for (let index = 0; index < size; index++) {
    if (next !== 0) {
      const delta = reader.se()
      need(delta >= -128 && delta <= 127)
      next = (last + delta + 256) % 256
    }
    if (next !== 0) last = next
  }
}

/** The part of the SPS only the profiles above have. */
function skipChromaFormat(reader: BitReader): void {
  const chromaFormat = reader.ue(3)
  if (chromaFormat === 3) reader.flag() // separate_colour_plane_flag
  reader.ue(6) // bit_depth_luma_minus8
  reader.ue(6) // bit_depth_chroma_minus8
  reader.flag() // qpprime_y_zero_transform_bypass_flag
  if (!reader.flag()) return // seq_scaling_matrix_present_flag
  const lists = chromaFormat === 3 ? 12 : 8
  for (let index = 0; index < lists; index++) if (reader.flag()) skipScalingList(reader, index < 6 ? 16 : 64)
}

function skipPictureOrderCount(reader: BitReader): void {
  const type = reader.ue(2)
  if (type === 0) reader.ue(12) // log2_max_pic_order_cnt_lsb_minus4
  if (type !== 1) return
  reader.flag() // delta_pic_order_always_zero_flag
  reader.se() // offset_for_non_ref_pic
  reader.se() // offset_for_top_to_bottom_field
  const cycle = reader.ue(255)
  for (let index = 0; index < cycle; index++) reader.se() // offset_for_ref_frame
}

/** hrd_parameters() (E.1.2). */
function skipHrd(reader: BitReader): void {
  const count = reader.ue(31) + 1
  reader.bits(8) // bit_rate_scale, cpb_size_scale
  for (let index = 0; index < count; index++) {
    reader.ue() // bit_rate_value_minus1
    reader.ue() // cpb_size_value_minus1
    reader.flag() // cbr_flag
  }
  reader.bits(20) // three delay lengths and time_offset_length
}

/** vui_parameters() (E.1.1) up to bitstream_restriction_flag. */
function skipVuiBeforeRestriction(reader: BitReader): void {
  if (reader.flag() && reader.bits(8) === EXTENDED_SAR) reader.bits(32) // sar_width, sar_height
  if (reader.flag()) reader.flag() // overscan_appropriate_flag
  if (reader.flag()) {
    reader.bits(4) // video_format, video_full_range_flag
    if (reader.flag()) reader.bits(24) // colour_primaries, transfer_characteristics, matrix_coefficients
  }
  if (reader.flag()) {
    reader.ue(5) // chroma_sample_loc_type_top_field
    reader.ue(5) // chroma_sample_loc_type_bottom_field
  }
  if (reader.flag()) {
    reader.bits(32) // num_units_in_tick
    reader.bits(32) // time_scale
    reader.flag() // fixed_frame_rate_flag
  }
  const nalHrd = reader.flag()
  if (nalHrd) skipHrd(reader)
  const vclHrd = reader.flag()
  if (vclHrd) skipHrd(reader)
  if (nalHrd || vclHrd) reader.flag() // low_delay_hrd_flag
  reader.flag() // pic_struct_present_flag
}

interface SpsLayout {
  maxRefFrames: number
  /** What the SPS lacks: a VUI, or a restriction in the VUI it has. */
  missing?: 'vui' | 'restriction'
  /** Bits kept as they are: up to the flag of what is missing, or up to max_num_reorder_frames. */
  kept: number
  reorderFrames?: number
}

/** seq_parameter_set_data() (7.3.2.1.1), checked to the end. */
function readSps(reader: BitReader): SpsLayout {
  const profile = reader.bits(8)
  reader.bits(16) // constraint flags, level_idc
  reader.ue(31) // seq_parameter_set_id
  if (CHROMA_PROFILES.has(profile)) skipChromaFormat(reader)
  reader.ue(12) // log2_max_frame_num_minus4
  skipPictureOrderCount(reader)
  const maxRefFrames = reader.ue(16)
  reader.flag() // gaps_in_frame_num_value_allowed_flag
  reader.ue() // pic_width_in_mbs_minus1
  reader.ue() // pic_height_in_map_units_minus1
  need(reader.flag()) // frame_mbs_only_flag: interlaced pictures are left alone
  reader.flag() // direct_8x8_inference_flag
  if (reader.flag()) for (let side = 0; side < 4; side++) reader.ue() // frame_crop_*_offset
  const layout = readVui(reader, maxRefFrames)
  // Nothing but rbsp_trailing_bits may be left: otherwise something above was misread.
  need(reader.flag())
  while (reader.position < reader.data.length * 8) need(!reader.flag())
  return layout
}

function readVui(reader: BitReader, maxRefFrames: number): SpsLayout {
  const vuiAt = reader.position
  if (!reader.flag()) return { maxRefFrames, missing: 'vui', kept: vuiAt }
  skipVuiBeforeRestriction(reader)
  const restrictionAt = reader.position
  if (!reader.flag()) return { maxRefFrames, missing: 'restriction', kept: restrictionAt }
  reader.flag() // motion_vectors_over_pic_boundaries_flag
  reader.ue(16) // max_bytes_per_pic_denom
  reader.ue(16) // max_bits_per_mb_denom
  reader.ue(16) // log2_max_mv_length_horizontal
  reader.ue(16) // log2_max_mv_length_vertical
  const reorderAt = reader.position
  const reorderFrames = reader.ue(16)
  reader.ue(16) // max_dec_frame_buffering
  return { maxRefFrames, kept: reorderAt, reorderFrames }
}

/** The SPS NAL unit with zero reordering declared; the same object when it already is. */
function lowDelaySps(nal: Buffer): Buffer {
  // forbidden_zero_bit is part of the check.
  need(nal.length > 1 && (nal[0]! & 0x9f) === SPS_NAL_TYPE)
  const rbsp = removePrevention(nal.subarray(1))
  const { maxRefFrames, missing, kept, reorderFrames } = readSps(new BitReader(rbsp))
  if (reorderFrames === 0) return nal
  const writer = new BitWriter()
  writer.copy(rbsp, kept)
  if (missing === 'vui') {
    writer.bit(1) // vui_parameters_present_flag
    // Aspect ratio, overscan, video signal, chroma location, timing, both HRDs and pic_struct: none is present.
    for (let absent = 0; absent < 8; absent++) writer.bit(0)
  }
  if (missing) {
    writer.bit(1) // bitstream_restriction_flag
    // What a decoder infers for these five when there is no restriction.
    writer.bit(1) // motion_vectors_over_pic_boundaries_flag
    writer.ue(2) // max_bytes_per_pic_denom
    writer.ue(1) // max_bits_per_mb_denom
    writer.ue(16) // log2_max_mv_length_horizontal
    writer.ue(16) // log2_max_mv_length_vertical
  }
  writer.ue(0) // max_num_reorder_frames
  writer.ue(Math.max(1, maxRefFrames)) // max_dec_frame_buffering
  return Buffer.concat([nal.subarray(0, 1), addPrevention(writer.finish())])
}

function rewrite(config: Buffer): Buffer {
  // configurationVersion, profile, compatibility, level, length size, then a counted list of SPSs and one of PPSs.
  need(config.length >= 7 && config[0] === 1)
  let at = 6
  const entry = (): Buffer => {
    need(at + 2 <= config.length)
    const start = at + 2
    const end = start + config.readUInt16BE(at)
    need(end <= config.length)
    at = end
    return config.subarray(start, end)
  }
  const parts: Buffer[] = [config.subarray(0, 6)]
  let changed = false
  for (let left = config[5]! & 0x1f; left > 0; left--) {
    const nal = entry()
    const rewritten = lowDelaySps(nal)
    need(rewritten.length <= 0xffff)
    changed ||= rewritten !== nal
    const length = Buffer.alloc(2)
    length.writeUInt16BE(rewritten.length)
    parts.push(length, rewritten)
  }
  // The PPS list is only checked: it, and the extension some profiles add after it, are copied as they are.
  const rest = at
  need(at < config.length)
  const pictureSets = config[at++]!
  for (let left = pictureSets; left > 0; left--) entry()
  return changed ? Buffer.concat([...parts, config.subarray(rest)]) : config
}

/**
 * An avcC (AVCDecoderConfigurationRecord) whose every SPS declares `max_num_reorder_frames` 0, so a decoder outputs each
 * picture at once. Total: anything already so, malformed, interlaced or not understood comes back as the same object.
 */
export function lowDelayAvcConfig(config: Buffer): Buffer {
  try {
    return rewrite(config)
  } catch {
    // On the path of every stream: a record this cannot rewrite, for whatever reason, is passed on as it came.
    return config
  }
}
