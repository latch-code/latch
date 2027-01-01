package codes.latch.core

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509ExtendedTrustManager
import kotlin.math.ceil

enum class PaddingMode {
  ADAPTIVE,
  STRICT,
}

object Padding {
  const val PROTOCOL = "latch-pad/1"
  const val SMALL = 1024
  const val LARGE = 16_384
  const val QUEUE = 65_536
  const val IDLE_MS = 250L
  const val IDLE_TIER1_MS = 10_000L
  const val IDLE_TIER2_MS = 30_000L
  const val IDLE_SLOW_MS = 2_000L
  const val IDLE_STANDBY_MS = 10_000L
  const val ACTIVE_MS = 40L
  const val HOLD_MS = 15_000L
  const val MODE_MS = 1000L
  const val BULK_DELAY_MS = 3500L
  const val BULK_RATE = 12L * 1024L * 1024L
  const val BULK_BURST = 4L * 1024L * 1024L
  const val BULK_QUIET_MS = 1000L
  const val BULK_BUCKET_BASE = 262_144L

  fun paddingBucket(bytes: Long): Long {
    var bucket = BULK_BUCKET_BASE
    while (bucket < bytes) {
      bucket = ceil((bucket * 5.0) / (4.0 * LARGE)).toLong() * LARGE
    }
    return bucket
  }

  fun encodeCell(payload: ByteArray, large: Boolean = false): ByteArray {
    val size = if (large) LARGE else SMALL
    if (payload.size > size - 3) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Padding payload limit")
    }
    val header = ((if (large) 128 else 0) or (if (payload.isNotEmpty()) 0 else 1)).toByte()
    val out = ByteArray(size)
    out[0] = header
    out[1] = ((payload.size ushr 8) and 0xFF).toByte()
    out[2] = (payload.size and 0xFF).toByte()
    payload.copyInto(out, 3)
    return out
  }
}

class PaddingDecoder {
  private var pending = ByteArray(0)

  fun feed(bytes: ByteArray): List<ByteArray> {
    if (bytes.size > Padding.QUEUE) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Padding input limit")
    }
    pending = LinkBytes.concat(pending, bytes)
    val out = ArrayList<ByteArray>()
    var offset = 0
    while (pending.size - offset >= 3) {
      val kind = pending[offset].toInt() and 0xFF
      val size = if ((kind and 128) != 0) Padding.LARGE else Padding.SMALL
      val length = ((pending[offset + 1].toInt() and 0xFF) shl 8) or (pending[offset + 2].toInt() and 0xFF)
      if ((kind and 127) > 1 || length > size - 3 || ((kind and 1) != 0) != (length == 0)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid padding cell")
      }
      if (pending.size - offset < size) break
      for (idx in (offset + 3 + length) until (offset + size)) {
        if (pending[idx] != 0.toByte()) {
          throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid padding tail")
        }
      }
      if (length > 0) out.add(pending.copyOfRange(offset + 3, offset + 3 + length))
      offset += size
    }
    pending = pending.copyOfRange(offset, pending.size)
    if (pending.size >= Padding.LARGE) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Padding pending limit")
    }
    return out
  }
}

data class PaddingStep(val size: Int, val waitMs: Long)

/**
 * Monotonic-clock cell pacer (`packages/link-wire/src/padding.ts` & `NativePaddingPacer`).
 * Phones run with `phonePacer = true` (40 ms active / 250 ms idle grid; no large mode during the first 3.5 s).
 */
class PaddingClock(
  private val role: String,
  nowMs: Long,
  private val phonePacer: Boolean = false,
  private var mode: PaddingMode = PaddingMode.STRICT,
  private var outerCovered: Boolean = phonePacer,
) {
  private val opened = nowMs
  private var standby = false
  private var activeUntil = 0L
  private var holdUntil = 0L
  private var largeUntil = 0L
  private var bucket = Math.floorDiv(nowMs, Padding.MODE_MS)
  private var lastSlot = Math.floorDiv(nowMs, Padding.ACTIVE_MS) * Padding.ACTIVE_MS
  private var bulk = false
  private var tokens = 0.0
  private var refilled = 0L
  private var bulkBytes = 0L
  private var busyAt = 0L

  fun currentMode(): PaddingMode = mode

  fun setMode(mode: PaddingMode) {
    this.mode = mode
  }

  fun setOuterCovered(outerCovered: Boolean) {
    this.outerCovered = outerCovered
  }

  fun isStandby(): Boolean = standby

  fun setStandby(standby: Boolean) {
    this.standby = standby
  }

  fun protect(nowMs: Long, deadline: Long = nowMs + Padding.HOLD_MS) {
    holdUntil = maxOf(holdUntil, minOf(deadline, nowMs + Padding.HOLD_MS))
  }

  fun enableBulk(nowMs: Long) {
    if (role != "host" && !phonePacer) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Bulk shaping requires host or phone pacer")
    }
    if (bulk) return
    bulk = true
    tokens = Padding.BULK_BURST.toDouble()
    refilled = nowMs
    busyAt = nowMs
  }

  fun unclocked(nowMs: Long): Boolean = bulk && nowMs >= opened + Padding.BULK_DELAY_MS

  fun bulkTotal(): Long = bulkBytes

  fun record(size: Int, nowMs: Long) {
    if (!bulk || size != Padding.LARGE) return
    refill(nowMs)
    tokens -= size
    bulkBytes += size
  }

  fun next(nowMs: Long, queued: Int, streaming: Boolean = false): PaddingStep {
    if (bulk && unclocked(nowMs)) return nextUnclocked(nowMs, queued, streaming)
    if (queued > 0 || streaming) activeUntil = maxOf(activeUntil, nowMs + 2000L)
    if (bulk && (queued > 0 || streaming)) busyAt = nowMs
    val covered = outerCovered && nowMs < opened + Padding.BULK_DELAY_MS
    val adaptiveLarge = mode == PaddingMode.ADAPTIVE && !covered && queued > Padding.SMALL - 3
    val active = bulk || adaptiveLarge || nowMs < maxOf(activeUntil, maxOf(holdUntil, largeUntil))
    val nextBucket = Math.floorDiv(nowMs, Padding.MODE_MS)
    if (nextBucket > bucket) {
      bucket = nextBucket
      if (mode == PaddingMode.STRICT && !covered && nowMs >= holdUntil && queued > 4096) {
        largeUntil = (nextBucket + 1) * Padding.MODE_MS
        // The active beat ends 2s after large mode, not 2s after the queue emptied inside it.
        activeUntil = maxOf(activeUntil, largeUntil + 2000L)
      }
    }
    if (!active && mode == PaddingMode.ADAPTIVE && standby) {
      return PaddingStep(0, Padding.IDLE_STANDBY_MS)
    }
    val useLarge = bulk || adaptiveLarge || (mode == PaddingMode.STRICT && !covered && nowMs < largeUntil)
    val interval = intervalFor(nowMs, active)
    val slot = Math.floorDiv(nowMs, interval) * interval
    val size = if (slot > lastSlot) (if (useLarge) Padding.LARGE else Padding.SMALL) else 0
    if (size > 0) lastSlot = slot
    val wait = maxOf(1L, (Math.floorDiv(nowMs, interval) + 1L) * interval - nowMs)
    return PaddingStep(size, wait)
  }

  private fun intervalFor(nowMs: Long, active: Boolean): Long {
    if (active) return if (role == "host" || phonePacer) Padding.ACTIVE_MS else Padding.IDLE_MS
    if (mode == PaddingMode.STRICT) return Padding.IDLE_MS
    val idleAt = maxOf(opened, maxOf(activeUntil, maxOf(holdUntil, largeUntil)))
    val idleFor = maxOf(0L, nowMs - idleAt)
    if (idleFor >= Padding.IDLE_TIER2_MS) return Padding.IDLE_STANDBY_MS
    if (idleFor >= Padding.IDLE_TIER1_MS) return Padding.IDLE_SLOW_MS
    return Padding.IDLE_MS
  }

  private fun nextUnclocked(nowMs: Long, queued: Int, streaming: Boolean): PaddingStep {
    refill(nowMs)
    if (queued > 0 || streaming) busyAt = nowMs
    val quietAt = busyAt + Padding.BULK_QUIET_MS
    val owed = queued == 0 && !streaming && nowMs >= quietAt && bulkBytes < Padding.paddingBucket(bulkBytes)
    if (queued == 0 && !owed) {
      val wait = if (streaming || nowMs >= quietAt) Padding.IDLE_MS else maxOf(1L, minOf(Padding.IDLE_MS, quietAt - nowMs))
      return PaddingStep(0, wait)
    }
    if (tokens < Padding.LARGE) {
      val wait = maxOf(1L, ceil(((Padding.LARGE - tokens) * 1000.0) / Padding.BULK_RATE).toLong())
      return PaddingStep(0, wait)
    }
    return PaddingStep(Padding.LARGE, 0L)
  }

  private fun refill(nowMs: Long) {
    if (nowMs <= refilled) return
    tokens = minOf(
      Padding.BULK_BURST.toDouble(),
      tokens + ((nowMs - refilled) * Padding.BULK_RATE.toDouble()) / 1000.0,
    )
    refilled = nowMs
  }
}

sealed interface RelayMessage {
  data class DataFrame(val data: ByteArray) : RelayMessage
  data class PadFrame(val data: ByteArray) : RelayMessage
  data object Hello : RelayMessage
  data class Challenge(
    val relayId: ByteArray,
    val nonce: ByteArray,
    val timeMs: Long,
    val requiresToken: Boolean,
  ) : RelayMessage
  data class EdgeHello(val clientNonce: ByteArray) : RelayMessage
  data class EdgeChallenge(
    val relayId: ByteArray,
    val nonce: ByteArray,
    val timeMs: Long,
    val requiresToken: Boolean,
    val signature: ByteArray,
  ) : RelayMessage
  data class Admit(val proof: AdmissionProof) : RelayMessage
  data class BoundAdmit(val proof: AdmissionProof) : RelayMessage
  data object Admitted : RelayMessage
  data class Open(val connection: ByteArray, val routeId: ByteArray, val profile: RelayTransportProfile? = null) : RelayMessage
  data class Attach(val routeId: ByteArray, val connection: ByteArray, val nonce: ByteArray, val mac: ByteArray) : RelayMessage
  data object Attached : RelayMessage
  data class Spliced(val connection: ByteArray, val passTag: ByteArray) : RelayMessage
  data object Ping : RelayMessage
  data object Pong : RelayMessage
  data class Unavailable(val state: Int, val since: Long) : RelayMessage
  data class GoAway(val reason: Int, val retryAfterMs: Long) : RelayMessage
}

object RelayCodec {
  const val MAX_DATA = 16_384
  const val MAX_MESSAGE = 65_536

  fun edgeChallengeInput(
    relayId: ByteArray,
    role: Int,
    clientNonce: ByteArray,
    relayNonce: ByteArray,
    timeMs: Long,
    requiresToken: Boolean,
  ): ByteArray = LinkBytes.concat(
    LinkBytes.ascii("latch-relay-edge-challenge-v1\u0000"),
    LinkBytes.fixed(relayId, 16),
    LinkBytes.uint(role.toLong(), 1),
    LinkBytes.fixed(clientNonce, 32),
    LinkBytes.fixed(relayNonce, 32),
    LinkBytes.uint(timeMs, 8),
    LinkBytes.uint(if (requiresToken) 1L else 0L, 1),
  )

  fun verifyEdgeChallenge(
    relayKey32: ByteArray,
    relayId: ByteArray,
    role: Int,
    clientNonce: ByteArray,
    relayNonce: ByteArray,
    timeMs: Long,
    requiresToken: Boolean,
    signature64: ByteArray,
  ): Boolean = Ed25519Crypto.verify(
    relayKey32,
    edgeChallengeInput(relayId, role, clientNonce, relayNonce, timeMs, requiresToken),
    signature64,
  )

  fun encodeMessage(message: RelayMessage, version: Int = 1): ByteArray {
    if (version != 1 && version != 2) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val isEdgeOnly = message is RelayMessage.EdgeHello ||
      message is RelayMessage.EdgeChallenge ||
      message is RelayMessage.BoundAdmit ||
      message is RelayMessage.Ping ||
      message is RelayMessage.Pong
    if (version != 2 && isEdgeOnly) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val (tag, body) = when (message) {
      is RelayMessage.DataFrame -> {
        if (message.data.size > MAX_DATA) throw NativeException(NativeFailureCode.INVALID_RECORD)
        0 to message.data
      }
      is RelayMessage.PadFrame -> {
        if (version != 2 || message.data.size > MAX_DATA) throw NativeException(NativeFailureCode.INVALID_RECORD)
        1 to message.data
      }
      RelayMessage.Hello -> 32 to LinkBytes.uint(1L, 1)
      is RelayMessage.Challenge -> 64 to LinkBytes.concat(
        LinkBytes.fixed(message.relayId, 16),
        LinkBytes.fixed(message.nonce, 32),
        LinkBytes.uint(message.timeMs, 8),
        LinkBytes.uint(if (message.requiresToken) 1L else 0L, 1),
      )
      is RelayMessage.EdgeHello -> 39 to LinkBytes.fixed(message.clientNonce, 32)
      is RelayMessage.EdgeChallenge -> 70 to LinkBytes.concat(
        LinkBytes.fixed(message.relayId, 16),
        LinkBytes.fixed(message.nonce, 32),
        LinkBytes.uint(message.timeMs, 8),
        LinkBytes.uint(if (message.requiresToken) 1L else 0L, 1),
        LinkBytes.fixed(message.signature, 64),
      )
      is RelayMessage.Admit -> 16 to LinkBytes.concat(
        LinkBytes.fixed(message.proof.pass, 174),
        LinkBytes.uint(message.proof.timeMs, 8),
        LinkBytes.fixed(message.proof.nonce, 16),
        LinkBytes.fixed(message.proof.signature, 64),
      )
      is RelayMessage.BoundAdmit -> 17 to LinkBytes.concat(
        LinkBytes.fixed(message.proof.pass, 174),
        LinkBytes.uint(message.proof.timeMs, 8),
        LinkBytes.fixed(message.proof.nonce, 16),
        LinkBytes.fixed(message.proof.signature, 64),
      )
      RelayMessage.Admitted -> 96 to ByteArray(0)
      is RelayMessage.Open -> {
        if (version == 1 && message.profile != null) throw NativeException(NativeFailureCode.INVALID_RECORD)
        66 to LinkBytes.concat(
          LinkBytes.fixed(message.connection, 8),
          LinkBytes.fixed(message.routeId, 16),
          *(if (version == 2) arrayOf(LinkBytes.uint(if (message.profile == RelayTransportProfile.OUTER_PAD_V2) 1L else 0L, 1)) else emptyArray()),
        )
      }
      is RelayMessage.Attach -> 48 to LinkBytes.concat(
        LinkBytes.fixed(message.routeId, 16),
        LinkBytes.fixed(message.connection, 8),
        LinkBytes.fixed(message.nonce, 16),
        LinkBytes.fixed(message.mac, 16),
      )
      RelayMessage.Attached -> 80 to ByteArray(0)
      is RelayMessage.Spliced -> 81 to LinkBytes.concat(
        LinkBytes.fixed(message.connection, 8),
        LinkBytes.fixed(message.passTag, 16),
      )
      RelayMessage.Ping -> 40 to ByteArray(0)
      RelayMessage.Pong -> 71 to ByteArray(0)
      is RelayMessage.Unavailable -> 98 to LinkBytes.concat(
        LinkBytes.uint(message.state.toLong(), 1),
        LinkBytes.uint(message.since, 4),
      )
      is RelayMessage.GoAway -> 68 to LinkBytes.concat(
        LinkBytes.uint(message.reason.toLong(), 1),
        LinkBytes.uint(message.retryAfterMs, 4),
      )
    }
    return LinkBytes.concat(LinkBytes.uint(tag.toLong(), 1), body)
  }

  fun decodeMessage(bytes: ByteArray, version: Int = 1): RelayMessage {
    if (version != 1 && version != 2) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val reader = LinkReader(bytes, maximum = MAX_MESSAGE)
    val tag = reader.int(1)
    if (version != 2 && tag in intArrayOf(17, 39, 40, 70, 71)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unknown v1 relay tag $tag")
    }
    val msg: RelayMessage = when (tag) {
      0 -> {
        if (bytes.size > MAX_DATA + 1) throw NativeException(NativeFailureCode.INVALID_RECORD)
        return RelayMessage.DataFrame(bytes.copyOfRange(1, bytes.size))
      }
      1 -> {
        if (version != 2 || bytes.size > MAX_DATA + 1) throw NativeException(NativeFailureCode.INVALID_RECORD)
        return RelayMessage.PadFrame(bytes.copyOfRange(1, bytes.size))
      }
      32 -> {
        if (reader.int(1) != 1) throw NativeException(NativeFailureCode.INVALID_RECORD)
        RelayMessage.Hello
      }
      64 -> {
        val relayId = reader.take(16)
        val nonce = reader.take(32)
        val timeMs = reader.number(8)
        val flags = reader.int(1)
        if (flags > 1) throw NativeException(NativeFailureCode.INVALID_RECORD)
        RelayMessage.Challenge(relayId, nonce, timeMs, flags == 1)
      }
      39 -> RelayMessage.EdgeHello(reader.take(32))
      70 -> {
        val relayId = reader.take(16)
        val nonce = reader.take(32)
        val timeMs = reader.number(8)
        val flags = reader.int(1)
        if (flags > 1) throw NativeException(NativeFailureCode.INVALID_RECORD)
        RelayMessage.EdgeChallenge(relayId, nonce, timeMs, flags == 1, reader.take(64))
      }
      40 -> RelayMessage.Ping
      71 -> RelayMessage.Pong
      16, 17 -> {
        val proof = AdmissionProof(reader.take(174), reader.number(8), reader.take(16), reader.take(64))
        if (tag == 16) RelayMessage.Admit(proof) else RelayMessage.BoundAdmit(proof)
      }
      96 -> RelayMessage.Admitted
      66 -> {
        val conn = reader.take(8)
        val rId = reader.take(16)
        val prof = if (version == 2) {
          val p = reader.int(1)
          if (p > 1) throw NativeException(NativeFailureCode.INVALID_RECORD)
          if (p == 1) RelayTransportProfile.OUTER_PAD_V2 else null
        } else null
        RelayMessage.Open(conn, rId, prof)
      }
      48 -> RelayMessage.Attach(reader.take(16), reader.take(8), reader.take(16), reader.take(16))
      80 -> RelayMessage.Attached
      81 -> RelayMessage.Spliced(reader.take(8), reader.take(16))
      98 -> RelayMessage.Unavailable(reader.int(1), reader.number(4))
      68 -> {
        val reason = reader.int(1)
        if (reason !in 1..3) throw NativeException(NativeFailureCode.INVALID_RECORD)
        RelayMessage.GoAway(reason, reader.number(4))
      }
      else -> throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unknown relay tag $tag")
    }
    reader.done()
    return msg
  }
}

/**
 * Unfragmented RFC 6455 WebSocket binary/control framing + `outer-pad-v2` 4 KiB-aligned 3000 ms cover traffic.
 */
object RelayWebSocketWire {
  const val OPCODE_BINARY = 2
  const val OPCODE_CLOSE = 8
  const val OPCODE_PING = 9
  const val OPCODE_PONG = 10

  fun encodeClientFrame(opcode: Int, payload: ByteArray, mask: ByteArray = LinkBytes.random(4)): ByteArray {
    LinkBytes.fixed(mask, 4)
    val len = payload.size
    if (len > 65_536 || (opcode >= 8 && len > 125)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "WebSocket frame too large")
    }
    val headerLen = if (len < 126) 2 else 4
    val payloadStart = headerLen + 4
    val out = ByteArray(payloadStart + len)
    out[0] = (0x80 or opcode).toByte()
    if (len < 126) {
      out[1] = (0x80 or len).toByte()
    } else {
      out[1] = (0x80 or 126).toByte()
      out[2] = ((len ushr 8) and 0xFF).toByte()
      out[3] = (len and 0xFF).toByte()
    }
    val m0 = mask[0].toInt() and 0xFF
    val m1 = mask[1].toInt() and 0xFF
    val m2 = mask[2].toInt() and 0xFF
    val m3 = mask[3].toInt() and 0xFF
    out[headerLen] = mask[0]
    out[headerLen + 1] = mask[1]
    out[headerLen + 2] = mask[2]
    out[headerLen + 3] = mask[3]
    var i = 0
    val end4 = len and 3.inv()
    while (i < end4) {
      out[payloadStart + i] = ((payload[i].toInt() and 0xFF) xor m0).toByte()
      out[payloadStart + i + 1] = ((payload[i + 1].toInt() and 0xFF) xor m1).toByte()
      out[payloadStart + i + 2] = ((payload[i + 2].toInt() and 0xFF) xor m2).toByte()
      out[payloadStart + i + 3] = ((payload[i + 3].toInt() and 0xFF) xor m3).toByte()
      i += 4
    }
    while (i < len) {
      out[payloadStart + i] = ((payload[i].toInt() and 0xFF) xor (mask[i and 3].toInt() and 0xFF)).toByte()
      i++
    }
    return out
  }

  data class Frame(val opcode: Int, val payload: ByteArray)

  fun readServerFrame(input: InputStream): Frame {
    val b0 = input.read()
    val b1 = input.read()
    if (b0 < 0 || b1 < 0) throw EOFException("Relay WebSocket closed")
    if ((b0 and 0x80) == 0 || (b0 and 0x70) != 0) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Fragmented or RSV WebSocket frame")
    }
    val opcode = b0 and 0x0F
    if (opcode !in intArrayOf(OPCODE_BINARY, OPCODE_CLOSE, OPCODE_PING, OPCODE_PONG)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unsupported WebSocket opcode $opcode")
    }
    if ((b1 and 0x80) != 0) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Server WebSocket frame must be unmasked")
    }
    val lenCode = b1 and 0x7F
    val length = when (lenCode) {
      in 0..125 -> lenCode
      126 -> {
        if (opcode >= 8) throw NativeException(NativeFailureCode.INVALID_RECORD)
        val lenBytes = readExact(input, 2)
        ((lenBytes[0].toInt() and 0xFF) shl 8) or (lenBytes[1].toInt() and 0xFF)
      }
      else -> throw NativeException(NativeFailureCode.INVALID_RECORD, message = "64-bit WebSocket frame unsupported")
    }
    if (length > 65_536) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return Frame(opcode, readExact(input, length))
  }

  fun readExact(input: InputStream, count: Int): ByteArray {
    if (count == 0) return ByteArray(0)
    val out = ByteArray(count)
    var read = 0
    while (read < count) {
      val n = input.read(out, read, count - read)
      if (n < 0) throw EOFException("Unexpected EOF after $read/$count bytes")
      read += n
    }
    return out
  }

  /**
   * Builds one 40 ms cover tick output for a masked client WebSocket (`RelayOuterPadding.swift` / `relay-outer-padding.ts`).
   * The returned bytes are always an exact multiple of 4096 bytes (`4 KiB..32 KiB`).
   */
  fun packOuterCoverTick(queuedMaskedFrames: MutableList<ByteArray>): ByteArray {
    val out = ByteArrayOutputStream(32_768)
    var popped = 0
    while (popped < 7 && queuedMaskedFrames.isNotEmpty()) {
      val next = queuedMaskedFrames.first()
      if (out.size() + next.size > 32_752) break
      out.write(queuedMaskedFrames.removeAt(0))
      popped++
    }
    var target = maxOf(4096, ((out.size() + 7 + 4095) / 4096) * 4096)
    while (true) {
      for (headerLen in intArrayOf(2, 4)) {
        val randCount = target - out.size() - headerLen - 5
        if (randCount in 0..16_384) {
          val padPayload = ByteArray(1 + randCount)
          padPayload[0] = 1
          if (randCount > 0) LinkBytes.random(randCount).copyInto(padPayload, 1)
          val frame = encodeClientFrame(OPCODE_BINARY, padPayload)
          if (frame.size == target - out.size()) {
            out.write(frame)
            return out.toByteArray()
          }
        }
      }
      target += 4096
    }
  }
}

/**
 * Wraps an inner TLS `Socket` with `latch-pad/1` fixed-size cells (`PaddingClock` + `PaddingDecoder`) and exposes a
 * clean plaintext `Socket` for HTTP/2 (`OkHttpClient` `H2_PRIOR_KNOWLEDGE`).
 */
class PaddedSocket(
  private val underlying: Socket,
  role: String = "host",
  phonePacer: Boolean = true,
  mode: PaddingMode = PaddingMode.ADAPTIVE,
  outerCovered: Boolean = phonePacer,
) : Socket() {
  private val closed = AtomicBoolean(false)
  private val clockLock = ReentrantLock()
  private val bufferSpaceAvailable = clockLock.newCondition()
  private val clock = PaddingClock(role = role, nowMs = monotonicMs(), phonePacer = phonePacer, mode = mode, outerCovered = outerCovered)
  private var ringBuf = ByteArray(Padding.QUEUE)
  private var ringHead = 0
  private var ringSize = 0
  private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "latch-pad-pacer").apply { isDaemon = true }
  }
  private var scheduled: ScheduledFuture<*>? = null
  private var scheduledAtNs = Long.MAX_VALUE
  private val writeLock = Any()

  private fun ringWriteLocked(src: ByteArray, off: Int, len: Int) {
    val cap = ringBuf.size
    val tail = (ringHead + ringSize) % cap
    val first = minOf(len, cap - tail)
    src.copyInto(ringBuf, tail, off, off + first)
    if (first < len) {
      src.copyInto(ringBuf, 0, off + first, off + len)
    }
    ringSize += len
  }

  private fun ringReadLocked(len: Int): ByteArray {
    if (len == 0) return ByteArray(0)
    val cap = ringBuf.size
    val out = ByteArray(len)
    val first = minOf(len, cap - ringHead)
    ringBuf.copyInto(out, 0, ringHead, ringHead + first)
    if (first < len) {
      ringBuf.copyInto(out, first, 0, len - first)
    }
    ringHead = (ringHead + len) % cap
    ringSize -= len
    if (ringSize == 0) ringHead = 0
    return out
  }

  private fun ringGrowLocked(newCap: Int) {
    if (newCap <= ringBuf.size) return
    val next = ByteArray(newCap)
    if (ringSize > 0) {
      val first = minOf(ringSize, ringBuf.size - ringHead)
      ringBuf.copyInto(next, 0, ringHead, ringHead + first)
      if (first < ringSize) {
        ringBuf.copyInto(next, first, 0, ringSize - first)
      }
    }
    ringBuf.fill(0.toByte())
    ringBuf = next
    ringHead = 0
  }

  private val inboundStream = object : InputStream() {
    private val decoder = PaddingDecoder()
    private val rawBuf = ByteArray(Padding.LARGE)
    private var currentChunk = ByteArray(0)
    private var chunkOffset = 0
    private val readyChunks = ArrayDeque<ByteArray>()

    override fun read(): Int {
      val single = ByteArray(1)
      val n = read(single, 0, 1)
      return if (n <= 0) -1 else (single[0].toInt() and 0xFF)
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (len == 0) return 0
      while (chunkOffset >= currentChunk.size) {
        if (readyChunks.isNotEmpty()) {
          currentChunk = readyChunks.removeFirst()
          chunkOffset = 0
          break
        }
        val n = try {
          underlying.inputStream.read(rawBuf)
        } catch (e: IOException) {
          close()
          throw e
        }
        if (n < 0) return -1
        val decoded = try {
          decoder.feed(rawBuf.copyOfRange(0, n))
        } catch (e: NativeException) {
          close()
          throw IOException(e.message, e)
        }
        for (chunk in decoded) {
          if (chunk.isNotEmpty()) readyChunks.addLast(chunk)
        }
      }
      val take = minOf(len, currentChunk.size - chunkOffset)
      currentChunk.copyInto(b, off, chunkOffset, chunkOffset + take)
      chunkOffset += take
      return take
    }

    override fun close() = this@PaddedSocket.close()
  }

  private val outboundStream = object : OutputStream() {
    override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

    override fun write(b: ByteArray, off: Int, len: Int) {
      if (len == 0) return
      var pos = off
      val end = off + len
      while (pos < end) {
        clockLock.withLock {
          while (ringSize >= ringBuf.size && !closed.get()) {
            bufferSpaceAvailable.await(10L, TimeUnit.MILLISECONDS)
          }
          if (closed.get()) throw IOException("PaddedSocket closed")
          val room = ringBuf.size - ringSize
          val take = minOf(room, end - pos)
          ringWriteLocked(b, pos, take)
          pos += take
          scheduleTickLocked(0L)
        }
      }
    }

    override fun flush() {
      clockLock.withLock {
        if (ringSize > 0) scheduleTickLocked(0L)
      }
    }

    override fun close() = this@PaddedSocket.close()
  }

  init {
    clockLock.withLock {
      scheduleTickLocked(0L)
    }
  }

  private fun monotonicMs(): Long = TimeUnit.NANOSECONDS.toMillis(System.nanoTime())

  fun protect() {
    clockLock.withLock {
      clock.protect(monotonicMs())
      scheduleTickLocked(0L)
    }
  }

  fun setMode(mode: PaddingMode) {
    clockLock.withLock {
      clock.setMode(mode)
      if (mode == PaddingMode.STRICT) scheduleTickLocked(0L)
    }
  }

  fun setStandby(standby: Boolean) {
    clockLock.withLock {
      clock.setStandby(standby)
      if (!standby) scheduleTickLocked(0L)
    }
  }

  fun enableBulk() {
    clockLock.withLock {
      ringGrowLocked(1_048_576)
      clock.enableBulk(monotonicMs())
      scheduleTickLocked(0L)
    }
  }

  private fun scheduleTickLocked(delayMs: Long) {
    if (closed.get()) return
    val clamped = maxOf(0L, delayMs)
    val targetNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(clamped)
    val current = scheduled
    if (current != null && !current.isDone && targetNs >= scheduledAtNs) return
    current?.cancel(false)
    scheduledAtNs = targetNs
    scheduled = scheduler.schedule(::pumpTick, clamped, TimeUnit.MILLISECONDS)
  }

  private fun pumpTick() {
    if (closed.get()) return
    try {
      while (!closed.get()) {
        val cellToWrite: ByteArray?
        val waitMs: Long
        clockLock.withLock {
          scheduledAtNs = Long.MAX_VALUE
          val now = monotonicMs()
          val step = clock.next(now, ringSize)
          if (step.size > 0) {
            val large = step.size == Padding.LARGE
            val maxPayload = step.size - 3
            val take = minOf(ringSize, maxPayload)
            val payload = ringReadLocked(take)
            bufferSpaceAvailable.signalAll()
            clock.record(step.size, now)
            cellToWrite = Padding.encodeCell(payload, large = large)
            waitMs = step.waitMs
          } else {
            cellToWrite = null
            waitMs = step.waitMs
          }
        }
        if (cellToWrite != null) {
          synchronized(writeLock) {
            underlying.outputStream.write(cellToWrite)
            underlying.outputStream.flush()
          }
          val loopAgain = clockLock.withLock {
            clock.unclocked(monotonicMs()) && ringSize > 0
          }
          if (loopAgain) continue
        }
        clockLock.withLock {
          scheduleTickLocked(waitMs)
        }
        return
      }
    } catch (_: Throwable) {
      close()
    }
  }

  override fun getInputStream(): InputStream = inboundStream
  override fun getOutputStream(): OutputStream = outboundStream
  override fun isConnected(): Boolean = !closed.get() && underlying.isConnected
  override fun isClosed(): Boolean = closed.get()

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    clockLock.withLock {
      scheduled?.cancel(false)
      scheduledAtNs = Long.MAX_VALUE
      ringBuf.fill(0.toByte())
      ringSize = 0
      ringHead = 0
      bufferSpaceAvailable.signalAll()
    }
    scheduler.shutdownNow()
    try {
      underlying.close()
    } catch (_: Exception) {
    }
  }
}

/**
 * Dials a self-hosted or edge Latch relay over TLS 1.3 WebSocket, runs outer cover padding (when `outer-pad-v2`),
 * completes challenge + admission + `spliced`, and exposes the `0x00 DATA` byte stream as a `Socket`.
 */
object RelayDialer {
  private val lastGoodOrigin = ConcurrentHashMap<String, String>()

  fun dial(
    relay: NativeRelayAddress,
    bookExpiresAtMs: Long,
    trustAnchorCert: X509Certificate? = null,
    overridePort: Int? = null,
    nowMs: Long = System.currentTimeMillis(),
    paddingMode: PaddingMode = PaddingMode.ADAPTIVE,
  ): Pair<Socket, LinkBinding.Relay> {
    val (passEntry, decodedPass) = AddressBookCodec.selectRelayPass(relay, bookExpiresAtMs, nowMs)
      ?: throw NativeException(NativeFailureCode.EXPIRED, message = "No valid relay admission pass")
    val routeId = RelayPassCodec.routeId(decodedPass.routePub)
    val wireVersion = if (relay.profile == RelayTransportProfile.OUTER_PAD_V2) 2 else 1
    val relayKey = LinkBytes.hex(relay.relayId)

    val rawCandidates = relay.allUrls
    val preferred = lastGoodOrigin[relayKey]
    val candidates = if (preferred != null && preferred in rawCandidates) {
      listOf(preferred) + rawCandidates.filterNot { it == preferred }
    } else {
      rawCandidates
    }

    val binding = LinkBinding.Relay(
      relayId = relay.relayId,
      routeId = routeId,
      profile = relay.profile,
    )
    if (candidates.isEmpty()) {
      throw NativeException(NativeFailureCode.UNAVAILABLE, message = "Relay connection failed")
    }
    if (candidates.size == 1) {
      val socket = dialSingleOrigin(
        rawUrl = candidates[0],
        relay = relay,
        passEntry = passEntry,
        decodedPass = decodedPass,
        wireVersion = wireVersion,
        trustAnchorCert = trustAnchorCert,
        overridePort = overridePort,
        paddingMode = paddingMode,
      )
      rememberGoodOrigin(relayKey, candidates[0])
      return socket to binding
    }

    // Stagger parallel dials across multiple Edge origins (250 ms apart) so a blocked primary never stalls for 8 s.
    val winner = AtomicReference<Pair<String, Socket>?>(null)
    val lastError = AtomicReference<Throwable?>(null)
    val remaining = AtomicInteger(candidates.size)
    val done = CountDownLatch(1)
    val firstFailed = CountDownLatch(1)
    val threads = candidates.mapIndexed { idx, rawUrl ->
      Thread({
        try {
          if (idx > 0) {
            val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(250L * idx)
            while (winner.get() == null) {
              val leftMs = TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime())
              if (leftMs <= 0L) break
              if (firstFailed.await(leftMs, TimeUnit.MILLISECONDS)) break
            }
          }
          if (winner.get() == null) {
            val socket = dialSingleOrigin(
              rawUrl = rawUrl,
              relay = relay,
              passEntry = passEntry,
              decodedPass = decodedPass,
              wireVersion = wireVersion,
              trustAnchorCert = trustAnchorCert,
              overridePort = overridePort,
              paddingMode = paddingMode,
            )
            if (winner.compareAndSet(null, rawUrl to socket)) {
              done.countDown()
            } else {
              try { socket.close() } catch (_: Exception) {}
            }
          }
        } catch (e: Throwable) {
          lastError.set(e)
          if (idx == 0) firstFailed.countDown()
        } finally {
          if (remaining.decrementAndGet() <= 0) done.countDown()
        }
      }, "latch-relay-origin-$idx").apply { isDaemon = true }
    }
    threads.forEach { it.start() }
    try {
      done.await()
    } catch (e: InterruptedException) {
      Thread.currentThread().interrupt()
      threads.forEach { it.interrupt() }
      winner.get()?.second?.let { try { it.close() } catch (_: Exception) {} }
      throw NativeException(NativeFailureCode.UNAVAILABLE, message = "Relay dial interrupted", cause = e)
    }
    val chosen = winner.get()
    if (chosen != null) {
      rememberGoodOrigin(relayKey, chosen.first)
      return chosen.second to binding
    }
    val err = lastError.get()
    throw (err as? NativeException)
      ?: NativeException(NativeFailureCode.UNAVAILABLE, message = "Relay connection failed", cause = err)
  }

  private fun rememberGoodOrigin(relayKey: String, url: String) {
    if (lastGoodOrigin.size >= 16 && !lastGoodOrigin.containsKey(relayKey)) {
      lastGoodOrigin.keys.firstOrNull()?.let { lastGoodOrigin.remove(it) }
    }
    lastGoodOrigin[relayKey] = url
  }

  private fun dialSingleOrigin(
    rawUrl: String,
    relay: NativeRelayAddress,
    passEntry: NativeRelayPass,
    decodedPass: AdmissionPass,
    wireVersion: Int,
    trustAnchorCert: X509Certificate?,
    overridePort: Int?,
    paddingMode: PaddingMode = PaddingMode.ADAPTIVE,
  ): Socket {
    val uri = URI(rawUrl)
    val host = uri.host ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing relay host")
    val port = overridePort ?: (if (uri.port > 0) uri.port else 443)
    val wsPath = if (relay.edge != null) "/v1/c/${relay.edge.shard}" else "/v1/c"
    val subprotocol = if (wireVersion == 2) "latch-relay.2" else "latch-relay.1"

    val sslSocket = openOuterTls(host, port, relay, trustAnchorCert)
    var succeeded = false
    try {
      sslSocket.soTimeout = 8000
      val wsKey = Base64.getEncoder().encodeToString(LinkBytes.random(16))
      val expectedAccept = Base64.getEncoder().encodeToString(
        LinkBytes.sha1("$wsKey" + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"),
      )
      val hostHeader = if (port == 443) host else "$host:$port"
      val requestAdaptiveCover = wireVersion == 2 && paddingMode == PaddingMode.ADAPTIVE
      val upgradeReq = buildString {
        append("GET $wsPath HTTP/1.1\r\n")
        append("Host: $hostHeader\r\n")
        append("Upgrade: websocket\r\n")
        append("Connection: Upgrade\r\n")
        append("Sec-WebSocket-Key: $wsKey\r\n")
        append("Sec-WebSocket-Version: 13\r\n")
        append("Sec-WebSocket-Protocol: $subprotocol\r\n")
        if (requestAdaptiveCover) append("X-Latch-Cover: adaptive\r\n")
        append("\r\n")
      }
      sslSocket.outputStream.write(upgradeReq.encodeToByteArray())
      sslSocket.outputStream.flush()

      val bufferedIn = BufferedInputStream(sslSocket.inputStream, 32_768)
      val upgradeHeaders = readWebSocketUpgradeResponse(bufferedIn, expectedAccept, subprotocol)
      val outerCoverSkipped = requestAdaptiveCover && upgradeHeaders["x-latch-cover"] == "adaptive"
      val tunnel = RelayTunnelSocket(
        sslSocket,
        outerPadV2 = relay.profile == RelayTransportProfile.OUTER_PAD_V2 && !outerCoverSkipped,
        bufferedInput = bufferedIn,
      )

      // Perform HELLO -> CHALLENGE -> ADMIT -> ADMITTED -> SPLICED handshake
      val edge = relay.edge
      val clientNonce = if (edge != null) LinkBytes.random(32) else null
      if (edge != null) {
        tunnel.sendRelayMessage(RelayMessage.EdgeHello(clientNonce!!), wireVersion)
      } else {
        tunnel.sendRelayMessage(RelayMessage.Hello, wireVersion)
      }

      val challengeMsg = tunnel.readNextControlMessage(wireVersion, timeoutMs = 8000)
      val relayTimeMs: Long
      val relayNonceForProof: ByteArray?
      if (edge != null) {
        val ec = challengeMsg as? RelayMessage.EdgeChallenge
          ?: throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Expected edge-challenge")
        if (
          !LinkBytes.equal(ec.relayId, relay.relayId) ||
          ec.requiresToken ||
          kotlin.math.abs(ec.timeMs - System.currentTimeMillis()) > 86_400_000L ||
          !RelayCodec.verifyEdgeChallenge(
            relayKey32 = edge.relayKey,
            relayId = ec.relayId,
            role = 3,
            clientNonce = clientNonce!!,
            relayNonce = ec.nonce,
            timeMs = ec.timeMs,
            requiresToken = ec.requiresToken,
            signature64 = ec.signature,
          )
        ) {
          throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Edge relay signature invalid")
        }
        relayTimeMs = ec.timeMs
        relayNonceForProof = ec.nonce
      } else {
        val ch = challengeMsg as? RelayMessage.Challenge
          ?: throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Expected challenge")
        if (
          !LinkBytes.equal(ch.relayId, relay.relayId) ||
          kotlin.math.abs(ch.timeMs - System.currentTimeMillis()) > 86_400_000L
        ) {
          throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Relay challenge invalid")
        }
        relayTimeMs = ch.timeMs
        relayNonceForProof = null
      }

      val proof = RelayPassCodec.makeProof(
        holderSeed32 = passEntry.holderSeed,
        passBytes = passEntry.pass,
        timeMs = relayTimeMs,
        relayNonce = relayNonceForProof,
      )
      if (edge != null) {
        tunnel.sendRelayMessage(RelayMessage.BoundAdmit(proof), wireVersion)
      } else {
        tunnel.sendRelayMessage(RelayMessage.Admit(proof), wireVersion)
      }

      val admitted = tunnel.readNextControlMessage(wireVersion, timeoutMs = 8000)
      if (admitted !is RelayMessage.Admitted) {
        throw NativeException(NativeFailureCode.UNAVAILABLE, message = "Relay admission rejected")
      }

      val spliced = tunnel.readNextControlMessage(wireVersion, timeoutMs = 8000)
      if (spliced !is RelayMessage.Spliced || !LinkBytes.equal(spliced.passTag, decodedPass.tag)) {
        throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Relay splice tag mismatch")
      }

      sslSocket.soTimeout = 0
      tunnel.startDataPump(wireVersion)
      succeeded = true
      return tunnel
    } finally {
      if (!succeeded) {
        try {
          sslSocket.close()
        } catch (_: Exception) {
        }
      }
    }
  }

  private fun openOuterTls(
    host: String,
    port: Int,
    relay: NativeRelayAddress,
    trustAnchorCert: X509Certificate?,
  ): SSLSocket {
    val sslContext = SSLContext.getInstance("TLSv1.3")
    if (relay.edge == null) {
      val expectedSpkiHash = relay.spkiHash
      val tm = object : X509ExtendedTrustManager() {
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = verifyLeaf(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = verifyLeaf(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: javax.net.ssl.SSLEngine?) = verifyLeaf(chain)
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw SecurityException()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = throw SecurityException()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: javax.net.ssl.SSLEngine?) = throw SecurityException()
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

        private fun verifyLeaf(chain: Array<out X509Certificate>?) {
          if (chain.isNullOrEmpty()) throw java.security.cert.CertificateException("Empty relay cert chain")
          val leaf = chain[0]
          leaf.checkValidity()
          val actualHash = LinkBytes.sha256(leaf.publicKey.encoded)
          if (!LinkBytes.equal(actualHash, expectedSpkiHash)) {
            throw java.security.cert.CertificateException("Relay SPKI pin mismatch")
          }
          if (trustAnchorCert != null) {
            leaf.verify(trustAnchorCert.publicKey)
          } else if (chain.size == 1) {
            if (leaf.basicConstraints >= 0) {
              throw java.security.cert.CertificateException("Self-signed relay leaf must have CA=false")
            }
            leaf.verify(leaf.publicKey)
          }
        }
      }
      sslContext.init(null, arrayOf<TrustManager>(tm), null)
    } else if (trustAnchorCert != null) {
      val tm = object : X509ExtendedTrustManager() {
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
          if (chain.isNullOrEmpty()) throw java.security.cert.CertificateException()
          chain[0].checkValidity()
          chain.last().verify(trustAnchorCert.publicKey)
        }
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = checkServerTrusted(chain, authType)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: javax.net.ssl.SSLEngine?) = checkServerTrusted(chain, authType)
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw SecurityException()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = throw SecurityException()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: javax.net.ssl.SSLEngine?) = throw SecurityException()
        override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf(trustAnchorCert)
      }
      sslContext.init(null, arrayOf<TrustManager>(tm), null)
    } else {
      sslContext.init(null, null, null)
    }
    sslContext.clientSessionContext?.sessionCacheSize = 0

    val raw = Socket()
    raw.tcpNoDelay = true
    raw.keepAlive = true
    raw.soTimeout = 8000
    raw.connect(InetSocketAddress(host, port), 8000)
    val ssl = sslContext.socketFactory.createSocket(raw, host, port, true) as SSLSocket
    ssl.soTimeout = 8000
    ssl.enabledProtocols = arrayOf("TLSv1.3")
    val params: SSLParameters = ssl.sslParameters
    if (!host.contains(":") && !Regex("^[0-9.]+$").matches(host)) {
      params.serverNames = listOf(SNIHostName(host))
    }
    params.applicationProtocols = arrayOf("http/1.1")
    ssl.sslParameters = params
    ssl.startHandshake()
    if (ssl.session.protocol != "TLSv1.3") {
      ssl.close()
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Relay outer TLS must be TLSv1.3")
    }
    return ssl
  }

  private fun readWebSocketUpgradeResponse(input: InputStream, expectedAccept: String, expectedProtocol: String): Map<String, String> {
    val headerBytes = ByteArrayOutputStream(1024)
    var state = 0
    while (headerBytes.size() < 8192) {
      val b = input.read()
      if (b < 0) throw EOFException("Closed during WS upgrade")
      headerBytes.write(b)
      state = when {
        state == 0 && b == '\r'.code -> 1
        state == 1 && b == '\n'.code -> 2
        state == 2 && b == '\r'.code -> 3
        state == 3 && b == '\n'.code -> 4
        b == '\r'.code -> 1
        else -> 0
      }
      if (state == 4) break
    }
    if (state != 4) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Oversized WS upgrade header")
    val lines = headerBytes.toByteArray().decodeToString().split("\r\n").filter { it.isNotEmpty() }
    if (lines.isEmpty() || !lines[0].startsWith("HTTP/1.1 101 ")) {
      throw NativeException(NativeFailureCode.UNAVAILABLE, message = "Relay WS upgrade failed: ${lines.firstOrNull()}")
    }
    val headers = lines.drop(1).associate { line ->
      val idx = line.indexOf(':')
      if (idx <= 0) "" to "" else line.substring(0, idx).trim().lowercase() to line.substring(idx + 1).trim()
    }
    if (
      headers["upgrade"]?.lowercase() != "websocket" ||
      headers["sec-websocket-accept"] != expectedAccept ||
      headers["sec-websocket-protocol"] != expectedProtocol ||
      headers.containsKey("sec-websocket-extensions")
    ) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Invalid WebSocket 101 headers")
    }
    return headers
  }
}

private fun LinkBytes.sha1(text: String): ByteArray =
  java.security.MessageDigest.getInstance("SHA-1").digest(text.encodeToByteArray())

/**
 * Exposes a spliced Relay WebSocket connection as a standard `java.net.Socket`, handling `outer-pad-v2` 4 KiB-aligned
 * cover ticks for the first 3000 ms and framing subsequent bytes as `RelayMessage.DataFrame` (`<= 16384` bytes).
 */
class RelayTunnelSocket(
  private val wsSocket: SSLSocket,
  private val outerPadV2: Boolean,
  private val bufferedInput: InputStream = BufferedInputStream(wsSocket.inputStream, 32_768),
) : Socket() {
  val outerCovered: Boolean
    get() = outerPadV2
  private val closed = AtomicBoolean(false)
  private val startedNs = System.nanoTime()
  private val coverEndNs = startedNs + TimeUnit.MILLISECONDS.toNanos(3000L)
  val coverMs: Double
    get() = if (outerPadV2) minOf(3000.0, (System.nanoTime() - startedNs) / 1_000_000.0) else 0.0

  private val queueLock = Any()
  private val coverQueue = ArrayList<ByteArray>()
  private var coverActive = outerPadV2
  private val rawWriteLock = Any()
  private val coverScheduler: ScheduledExecutorService? = if (outerPadV2) {
    Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "latch-outer-cover").apply { isDaemon = true } }
  } else null

  private val inboundQueue = LinkedBlockingQueue<ByteArray>()
  private val EOF_SENTINEL = ByteArray(0)
  private var pumpThread: Thread? = null

  init {
    if (outerPadV2) {
      // Wait one 40 ms grid slot before the first tick so the initial HELLO frame batches into tick #1.
      coverScheduler!!.scheduleAtFixedRate(::onCoverTick, 40L, 40L, TimeUnit.MILLISECONDS)
    }
  }

  private fun onCoverTick() {
    if (closed.get()) return
    val nowNs = System.nanoTime()
    try {
      if (nowNs >= coverEndNs) {
        var shutdown = false
        // Always lock rawWriteLock -> queueLock so coverQueue drains strictly before any post-cover frame writes.
        synchronized(rawWriteLock) {
          val remaining = synchronized(queueLock) {
            if (!coverActive) return
            coverActive = false
            shutdown = true
            ArrayList(coverQueue).also { coverQueue.clear() }
          }
          for (frame in remaining) wsSocket.outputStream.write(frame)
          if (remaining.isNotEmpty()) wsSocket.outputStream.flush()
        }
        if (shutdown) coverScheduler?.shutdown()
        return
      }
      synchronized(rawWriteLock) {
        val tickBytes = synchronized(queueLock) {
          if (!coverActive) return
          RelayWebSocketWire.packOuterCoverTick(coverQueue)
        }
        wsSocket.outputStream.write(tickBytes)
        wsSocket.outputStream.flush()
      }
    } catch (_: Throwable) {
      close()
    }
  }

  fun sendRelayMessage(msg: RelayMessage, wireVersion: Int) {
    val frame = RelayWebSocketWire.encodeClientFrame(
      RelayWebSocketWire.OPCODE_BINARY,
      RelayCodec.encodeMessage(msg, wireVersion),
    )
    val queued = synchronized(queueLock) {
      if (coverActive && System.nanoTime() < coverEndNs) {
        if (coverQueue.size >= 256) throw IOException("Relay outer cover queue overflow")
        coverQueue.add(frame)
        true
      } else {
        false
      }
    }
    if (!queued) {
      var endedCover = false
      synchronized(rawWriteLock) {
        val drained = synchronized(queueLock) {
          if (coverActive) {
            coverActive = false
            endedCover = true
            ArrayList(coverQueue).also { coverQueue.clear() }
          } else {
            emptyList()
          }
        }
        for (pending in drained) wsSocket.outputStream.write(pending)
        wsSocket.outputStream.write(frame)
        wsSocket.outputStream.flush()
      }
      if (endedCover) coverScheduler?.shutdown()
    }
  }

  fun readNextControlMessage(wireVersion: Int, timeoutMs: Int): RelayMessage {
    wsSocket.soTimeout = timeoutMs
    while (true) {
      val frame = RelayWebSocketWire.readServerFrame(bufferedInput)
      when (frame.opcode) {
        RelayWebSocketWire.OPCODE_PING -> {
          val pong = RelayWebSocketWire.encodeClientFrame(RelayWebSocketWire.OPCODE_PONG, frame.payload)
          synchronized(rawWriteLock) {
            wsSocket.outputStream.write(pong)
            wsSocket.outputStream.flush()
          }
        }
        RelayWebSocketWire.OPCODE_PONG -> Unit
        RelayWebSocketWire.OPCODE_CLOSE -> throw EOFException("Relay closed connection during handshake")
        RelayWebSocketWire.OPCODE_BINARY -> {
          val msg = RelayCodec.decodeMessage(frame.payload, wireVersion)
          if (msg is RelayMessage.PadFrame) continue
          if (msg is RelayMessage.Ping) {
            sendRelayMessage(RelayMessage.Pong, wireVersion)
            continue
          }
          return msg
        }
      }
    }
  }

  fun startDataPump(wireVersion: Int) {
    val t = Thread({
      try {
        while (!closed.get()) {
          val frame = RelayWebSocketWire.readServerFrame(bufferedInput)
          when (frame.opcode) {
            RelayWebSocketWire.OPCODE_PING -> {
              val pong = RelayWebSocketWire.encodeClientFrame(RelayWebSocketWire.OPCODE_PONG, frame.payload)
              synchronized(rawWriteLock) {
                wsSocket.outputStream.write(pong)
                wsSocket.outputStream.flush()
              }
            }
            RelayWebSocketWire.OPCODE_PONG -> Unit
            RelayWebSocketWire.OPCODE_CLOSE -> break
            RelayWebSocketWire.OPCODE_BINARY -> {
              val msg = RelayCodec.decodeMessage(frame.payload, wireVersion)
              when (msg) {
                is RelayMessage.PadFrame -> Unit
                RelayMessage.Ping -> sendRelayMessage(RelayMessage.Pong, wireVersion)
                is RelayMessage.DataFrame -> if (msg.data.isNotEmpty()) inboundQueue.put(msg.data)
                else -> break
              }
            }
          }
        }
      } catch (_: Throwable) {
      } finally {
        inboundQueue.offer(EOF_SENTINEL)
        close()
      }
    }, "latch-relay-reader").apply { isDaemon = true }
    pumpThread = t
    t.start()
  }

  private val tunnelIn = object : InputStream() {
    private var current = ByteArray(0)
    private var offset = 0

    override fun read(): Int {
      val b = ByteArray(1)
      val n = read(b, 0, 1)
      return if (n <= 0) -1 else (b[0].toInt() and 0xFF)
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (len == 0) return 0
      while (offset >= current.size) {
        val next = inboundQueue.take()
        if (next === EOF_SENTINEL || next.isEmpty()) {
          inboundQueue.offer(EOF_SENTINEL)
          return -1
        }
        current = next
        offset = 0
      }
      val take = minOf(len, current.size - offset)
      current.copyInto(b, off, offset, offset + take)
      offset += take
      return take
    }

    override fun close() = this@RelayTunnelSocket.close()
  }

  private val tunnelOut = object : OutputStream() {
    private val wireVersion = if (outerPadV2) 2 else 1

    override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

    override fun write(b: ByteArray, off: Int, len: Int) {
      if (closed.get()) throw IOException("Relay tunnel closed")
      var pos = off
      val end = off + len
      while (pos < end) {
        val take = minOf(RelayCodec.MAX_DATA, end - pos)
        sendRelayMessage(RelayMessage.DataFrame(b.copyOfRange(pos, pos + take)), wireVersion)
        pos += take
      }
    }

    override fun flush() {
      synchronized(rawWriteLock) {
        wsSocket.outputStream.flush()
      }
    }

    override fun close() = this@RelayTunnelSocket.close()
  }

  override fun getInputStream(): InputStream = tunnelIn
  override fun getOutputStream(): OutputStream = tunnelOut
  override fun isConnected(): Boolean = !closed.get() && wsSocket.isConnected
  override fun isClosed(): Boolean = closed.get()

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    coverScheduler?.shutdownNow()
    inboundQueue.offer(EOF_SENTINEL)
    try {
      wsSocket.close()
    } catch (_: Exception) {
    }
  }
}
