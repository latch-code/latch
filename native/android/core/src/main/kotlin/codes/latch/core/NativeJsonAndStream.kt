package codes.latch.core

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.time.Instant
import java.time.OffsetDateTime
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Strict bounded JSON checking matching `apps/host/src/native-json.ts` and `NativeJSON.swift`:
 * - Total UTF-8 bytes <= 1_048_576 (1 MiB)
 * - Container nesting depth <= 48
 * - Object keys <= 512, key UTF-8 bytes <= 256
 * - Array length <= 10_000
 * - String UTF-8 bytes <= 1_048_576, no lone UTF-16 surrogates (including `\uD800` escapes!)
 * - Finite numbers; integers within `[-MAX_SAFE_INTEGER, MAX_SAFE_INTEGER]`.
 */
object NativeJson {
  const val MAXIMUM_BYTES = 1_048_576
  const val MAXIMUM_DEPTH = 48
  const val MAXIMUM_KEYS = 512
  const val MAXIMUM_KEY_BYTES = 256
  const val MAXIMUM_ARRAY_LENGTH = 10_000
  const val MAXIMUM_STRING_BYTES = 1_048_576

  private val parser = Json {
    ignoreUnknownKeys = true
    isLenient = false
  }

  /** Rejects unpaired UTF-16 surrogates, returning UTF-8 byte length when `text` is a valid Unicode scalar string. */
  fun scalarUtf8Length(text: String): Int? {
    var bytes = 0
    var i = 0
    while (i < text.length) {
      val code = text[i].code
      when {
        code < 0x80 -> bytes += 1
        code < 0x800 -> bytes += 2
        code in 0xD800..0xDBFF -> {
          if (i + 1 >= text.length) return null
          val next = text[++i].code
          if (next !in 0xDC00..0xDFFF) return null
          bytes += 4
        }
        code in 0xDC00..0xDFFF -> return null
        else -> bytes += 3
      }
      i++
    }
    return bytes
  }

  data class MeasuredJson(
    val element: JsonElement,
    /** Guaranteed upper bound on `SecurityText.canonicalJson(element).encodeToByteArray().size`. */
    val estimatedCanonicalBytes: Int,
  )

  fun decode(utf8Bytes: ByteArray, maxBytes: Int = MAXIMUM_BYTES): JsonElement =
    decodeMeasured(utf8Bytes, maxBytes).element

  fun decodeMeasured(utf8Bytes: ByteArray, maxBytes: Int = MAXIMUM_BYTES): MeasuredJson {
    if (utf8Bytes.size > maxBytes) {
      throw NativeException(NativeFailureCode.TOO_LARGE, message = "JSON exceeds $maxBytes bytes")
    }
    val text = LinkBytes.strictUtf8(utf8Bytes)
    val parsed = try {
      parser.parseToJsonElement(text)
    } catch (e: Exception) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Malformed JSON", cause = e)
    }
    val estimatedBytes = validateBoundsAndEstimateBytes(parsed, depth = 0)
    return MeasuredJson(parsed, estimatedBytes)
  }

  fun decodeString(rawJson: String, maxBytes: Int = MAXIMUM_BYTES): JsonElement =
    decode(rawJson.encodeToByteArray(), maxBytes)

  fun encode(element: JsonElement, maxBytes: Int = MAXIMUM_BYTES): ByteArray {
    validateBounds(element, depth = 0)
    val bytes = SecurityText.canonicalJson(element).encodeToByteArray()
    if (bytes.size > maxBytes) {
      throw NativeException(NativeFailureCode.TOO_LARGE, message = "Encoded JSON exceeds $maxBytes bytes")
    }
    return bytes
  }

  fun validateBounds(element: JsonElement, depth: Int = 0) {
    validateBoundsAndEstimateBytes(element, depth)
  }

  /**
   * Single-pass string validator & canonical UTF-8 byte counter: rejects lone UTF-16 surrogates, enforces `maxRawBytes`,
   * and returns the exact UTF-8 byte size of `SecurityText.escapeJsonString(text)` (including enclosing quotes).
   */
  private fun validateAndMeasureJsonString(text: String, maxRawBytes: Int, isKey: Boolean): Int {
    var rawBytes = 0
    var escapedBytes = 2 // enclosing quotes
    var i = 0
    while (i < text.length) {
      val c = text[i]
      val code = c.code
      when {
        code < 0x80 -> {
          rawBytes += 1
          escapedBytes += when {
            c == '"' || c == '\\' || c == '\b' || c == '\u000C' || c == '\n' || c == '\r' || c == '\t' -> 2
            code < 0x20 -> 6
            else -> 1
          }
        }
        code < 0x800 -> {
          rawBytes += 2
          escapedBytes += 2
        }
        code in 0xD800..0xDBFF -> {
          if (i + 1 >= text.length || text[++i].code !in 0xDC00..0xDFFF) {
            throw NativeException(
              NativeFailureCode.INVALID_RECORD,
              message = if (isKey) "Lone surrogate in JSON key" else "Lone surrogate in JSON string",
            )
          }
          rawBytes += 4
          escapedBytes += 4
        }
        code in 0xDC00..0xDFFF -> {
          throw NativeException(
            NativeFailureCode.INVALID_RECORD,
            message = if (isKey) "Lone surrogate in JSON key" else "Lone surrogate in JSON string",
          )
        }
        else -> {
          rawBytes += 3
          escapedBytes += 3
        }
      }
      i++
    }
    if (rawBytes > maxRawBytes) {
      throw NativeException(
        if (isKey) NativeFailureCode.INVALID_RECORD else NativeFailureCode.TOO_LARGE,
        message = if (isKey) "JSON key > $maxRawBytes bytes" else "JSON string > $maxRawBytes bytes",
      )
    }
    return escapedBytes
  }

  /** Validates all structural/scalar bounds and returns an upper bound on `canonicalJson(element)` UTF-8 bytes. */
  internal fun validateBoundsAndEstimateBytes(element: JsonElement, depth: Int = 0): Int {
    if (depth > MAXIMUM_DEPTH) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "JSON depth > $MAXIMUM_DEPTH")
    }
    val cap = MAXIMUM_BYTES + 65_536
    return when (element) {
      JsonNull -> 4
      is JsonPrimitive -> {
        if (element.isString) {
          validateAndMeasureJsonString(element.content, MAXIMUM_STRING_BYTES, isKey = false)
        } else {
          val bool = element.booleanOrNull
          if (bool != null) {
            if (bool) 4 else 5
          } else {
            val dbl = element.doubleOrNull
            if (dbl == null || !dbl.isFinite()) {
              throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Non-finite JSON number")
            }
            val raw = element.content
            if (!raw.contains('.') && !raw.contains('e', ignoreCase = true)) {
              val lng = raw.toLongOrNull()
              if (lng == null || kotlin.math.abs(lng) > LinkBytes.MAX_SAFE_INTEGER) {
                throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unsafe JSON integer: $raw")
              }
              raw.length
            } else {
              // Any finite ECMAScript Double formats in at most 25 ASCII bytes (e.g. -0.00000<17 digits>); 32 is strictly >= exact.
              32
            }
          }
        }
      }
      is JsonArray -> {
        if (element.size > MAXIMUM_ARRAY_LENGTH) {
          throw NativeException(NativeFailureCode.TOO_LARGE, message = "JSON array > $MAXIMUM_ARRAY_LENGTH")
        }
        var total = 2 + if (element.size > 1) element.size - 1 else 0
        for (item in element) {
          total = minOf(cap, total + validateBoundsAndEstimateBytes(item, depth + 1))
        }
        total
      }
      is JsonObject -> {
        if (element.size > MAXIMUM_KEYS) {
          throw NativeException(NativeFailureCode.INVALID_RECORD, message = "JSON object keys > $MAXIMUM_KEYS")
        }
        var total = 2 + if (element.size > 1) element.size - 1 else 0
        for ((key, value) in element) {
          val keyEncodedBytes = validateAndMeasureJsonString(key, MAXIMUM_KEY_BYTES, isKey = true)
          val valBytes = validateBoundsAndEstimateBytes(value, depth + 1)
          total = minOf(cap, total + keyEncodedBytes + 1 + valBytes)
        }
        total
      }
    }
  }
}

data class SseFrame(
  val id: String?,
  val event: String,
  val data: String,
  val comment: String? = null,
)

/**
 * Streaming Server-Sent Events parser (`GET /link/api/events`) with strict per-line and per-frame byte bounds.
 * Reads directly from raw UTF-8 byte chunks without `BufferedReader.readLine()`, rejecting malformed oversized
 * lines without newlines immediately before allocating unbounded heap.
 */
object SseEventReader {
  const val DEFAULT_MAX_LINE_BYTES: Int = NativeJson.MAXIMUM_BYTES * 2
  const val DEFAULT_MAX_FRAME_BYTES: Int = NativeJson.MAXIMUM_BYTES * 2

  fun readEvents(
    input: InputStream,
    maxLineBytes: Int = DEFAULT_MAX_LINE_BYTES,
    maxFrameBytes: Int = DEFAULT_MAX_FRAME_BYTES,
    onFrame: (SseFrame) -> Boolean,
  ) {
    val lineReader = BoundedUtf8LineReader(input, maxLineBytes)
    var currentId: String? = null
    var currentEvent = "message"
    val dataLines = ArrayList<String>()
    var dataBytes = 0
    var lastComment: String? = null
    var firstLine = true

    while (true) {
      var line = lineReader.readLine() ?: break
      if (firstLine) {
        firstLine = false
        if (line.startsWith("\uFEFF")) line = line.substring(1)
      }
      if (line.isEmpty()) {
        if (dataLines.isNotEmpty() || lastComment != null || currentId != null) {
          val keepGoing = onFrame(
            SseFrame(
              id = currentId,
              event = currentEvent,
              data = dataLines.joinToString("\n"),
              comment = if (dataLines.isEmpty()) lastComment else null,
            ),
          )
          if (!keepGoing) return
        }
        currentId = null
        currentEvent = "message"
        dataLines.clear()
        dataBytes = 0
        lastComment = null
        continue
      }
      if (line.startsWith(":")) {
        lastComment = line.substring(1).trimStart()
        continue
      }
      val colon = line.indexOf(':')
      val field = if (colon >= 0) line.substring(0, colon) else line
      val rawValue = if (colon >= 0) line.substring(colon + 1).let { if (it.startsWith(" ")) it.substring(1) else it } else ""
      when (field) {
        "id" -> if (!rawValue.contains('\u0000') && rawValue.length <= 256) currentId = rawValue
        "event" -> if (rawValue.isNotEmpty() && rawValue.length <= 128) currentEvent = rawValue
        "data" -> {
          val valueUtf8Bytes = NativeJson.scalarUtf8Length(rawValue) ?: rawValue.encodeToByteArray().size
          dataBytes += valueUtf8Bytes + 1
          if (dataBytes > maxFrameBytes) {
            throw NativeException(NativeFailureCode.EVENT_OVERFLOW, message = "SSE frame exceeds limit")
          }
          dataLines.add(rawValue)
        }
      }
    }
  }

  private class BoundedUtf8LineReader(
    private val input: InputStream,
    private val maxLineBytes: Int,
  ) {
    private val readBuf = ByteArray(16_384)
    private var bufPos = 0
    private var bufLen = 0
    private var pendingSkipLf = false
    private var eof = false
    private var lineBuf = ByteArrayOutputStream(256)

    fun readLine(): String? {
      if (eof && bufPos >= bufLen) return null
      lineBuf.reset()
      var lineBytes = 0

      while (true) {
        if (bufPos >= bufLen) {
          val n = input.read(readBuf)
          if (n < 0) {
            eof = true
            return if (lineBytes > 0) finishLine() else null
          }
          bufPos = 0
          bufLen = n
        }

        if (pendingSkipLf) {
          pendingSkipLf = false
          if (readBuf[bufPos] == '\n'.code.toByte()) {
            bufPos++
            if (bufPos >= bufLen) continue
          }
        }

        val start = bufPos
        var end = start
        var foundEol = false
        while (end < bufLen) {
          val b = readBuf[end]
          if (b == '\n'.code.toByte() || b == '\r'.code.toByte()) {
            foundEol = true
            break
          }
          end++
        }

        val chunkLen = end - start
        if (lineBytes + chunkLen > maxLineBytes) {
          throw NativeException(NativeFailureCode.EVENT_OVERFLOW, message = "SSE line exceeds $maxLineBytes bytes")
        }
        if (chunkLen > 0) {
          if (foundEol && lineBytes == 0) {
            val result = String(readBuf, start, chunkLen, Charsets.UTF_8)
            val delim = readBuf[end]
            bufPos = end + 1
            if (delim == '\r'.code.toByte()) pendingSkipLf = true
            return result
          }
          lineBuf.write(readBuf, start, chunkLen)
          lineBytes += chunkLen
        }

        if (foundEol) {
          val delim = readBuf[end]
          bufPos = end + 1
          if (delim == '\r'.code.toByte()) pendingSkipLf = true
          return finishLine()
        } else {
          bufPos = bufLen
        }
      }
    }

    private fun finishLine(): String {
      val result = lineBuf.toString(Charsets.UTF_8)
      // Release oversized temporary array after a large task-state frame so heap does not stay pinned.
      if (lineBuf.size() > 65_536) {
        lineBuf = ByteArrayOutputStream(256)
      }
      return result
    }
  }
}

/**
 * Event-driven frame coalescer backed by a lock-free `Channel.CONFLATED`:
 * - Suspends completely when idle (0% CPU wakeups, no polling loop).
 * - Delivers the first arriving frame immediately, then coalesces bursts over `windowMs`.
 * - Atomically guarantees the final frame of any burst is never dropped.
 */
class LatestFrameCoalescer<T>(
  private val windowMs: Long = 24L,
  private val clockMs: () -> Long = { System.nanoTime() / 1_000_000L },
) {
  private val channel = Channel<T>(Channel.CONFLATED)
  private val closed = AtomicBoolean(false)

  fun offer(value: T): Boolean = channel.trySend(value).isSuccess

  fun close() {
    closed.set(true)
    channel.close()
  }

  suspend fun collect(onEmit: suspend (T) -> Unit) {
    for (item in channel) {
      val startedAt = clockMs()
      onEmit(item)
      if (windowMs > 0L && !closed.get()) {
        val remaining = windowMs - (clockMs() - startedAt)
        if (remaining > 0L) delay(remaining)
      }
    }
  }
}

/**
 * Non-blocking 25 ms coalescer for SSE `refresh` / `tasks-invalidated` notices so incoming `task-delta` and
 * `task-messages` frames never stall behind HTTP `GET /snapshot` round-trips.
 */
class SseRefreshCoalescer(
  private val coalesceMs: Long = 25L,
) {
  data class Batch(
    val eventType: String,
    val payload: JsonObject?,
    val cursor: Pair<String, Long>?,
  )

  private val lock = Any()
  private var pending: Batch? = null
  private val signal = Channel<Unit>(Channel.CONFLATED)
  private val closed = AtomicBoolean(false)

  fun enqueue(eventType: String, payload: JsonObject?, cursor: Pair<String, Long>?) {
    synchronized(lock) {
      val existing = pending
      pending = if (existing == null) {
        Batch(eventType, payload, cursor)
      } else {
        merge(existing, Batch(eventType, payload, cursor))
      }
    }
    signal.trySend(Unit)
  }

  fun close() {
    closed.set(true)
    signal.close()
  }

  suspend fun collect(onBatch: suspend (Batch) -> Unit) {
    for (ignored in signal) {
      if (coalesceMs > 0L && !closed.get()) {
        delay(coalesceMs)
      }
      val batch = synchronized(lock) {
        pending.also { pending = null }
      } ?: continue
      onBatch(batch)
    }
  }

  companion object {
    private fun targetOf(payload: JsonObject?): String? =
      payload?.get("sessionId")?.strOrNull() ?: payload?.get("taskId")?.strOrNull()

    internal fun merge(existing: Batch, incoming: Batch): Batch {
      val cursor = incoming.cursor ?: existing.cursor
      val existingTarget = targetOf(existing.payload)
      val incomingTarget = targetOf(incoming.payload)
      if (existing.eventType == "refresh" || incoming.eventType == "refresh") {
        val refreshPayload = if (existingTarget != null && incomingTarget != null && existingTarget != incomingTarget) {
          null
        } else if (incoming.eventType == "refresh") {
          incoming.payload
        } else {
          existing.payload
        }
        return Batch("refresh", refreshPayload, cursor)
      }
      val mergedPayload = if (existingTarget != null && existingTarget == incomingTarget) {
        incoming.payload
      } else {
        null
      }
      return Batch("tasks-invalidated", mergedPayload, cursor)
    }
  }
}

data class NativeTaskCandidate(
  val detail: JsonObject,
  val instanceId: String,
  val sessionId: String,
  val revision: Long,
) {
  companion object {
    fun fromHttp(data: ByteArray): NativeTaskCandidate {
      val value = NativeJson.decode(data) as? JsonObject
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "HTTP detail is not an object")
      return fromHttp(value)
    }

    fun fromHttp(value: JsonObject): NativeTaskCandidate {
      val sessionId = value["summary"]?.let { it as? JsonObject }?.get("id")?.strOrNull()
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing summary.id")
      if (!TaskStreamCheck.isValidDetail(value, sessionId)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid TaskDetail shape")
      }
      val sync = value["sync"] as? JsonObject
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing detail.sync")
      val instanceId = sync["instanceId"]?.strOrNull()
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing sync.instanceId")
      val revision = sync["revision"]?.safeNonNegLong()
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing sync.revision")
      return NativeTaskCandidate(detail = value, instanceId = instanceId, sessionId = sessionId, revision = revision)
    }
  }
}

sealed interface NativeTaskStreamResult {
  data class Candidate(val candidate: NativeTaskCandidate) : NativeTaskStreamResult
  data object Ignore : NativeTaskStreamResult
  data object Repair : NativeTaskStreamResult
}

internal fun JsonElement.strOrNull(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun JsonElement.safeNonNegLong(max: Long = LinkBytes.MAX_SAFE_INTEGER): Long? {
  val prim = this as? JsonPrimitive ?: return null
  if (prim.isString) return null
  val raw = prim.content
  if (raw == "true" || raw == "false") return null
  val asLong = prim.longOrNull ?: prim.doubleOrNull?.takeIf { it.isFinite() && it % 1.0 == 0.0 }?.toLong() ?: return null
  return if (asLong in 0L..max) asLong else null
}

private object TaskStreamCheck {
  const val APPEND_LIMIT = 65_536
  const val TEXT_LIMIT = 16_777_216
  private val SUBSCRIPTION_ID_REGEX = Regex("^[A-Za-z0-9_-]{8,128}$")
  private val ISO_TIME_REGEX = Regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$")

  fun validId(element: JsonElement?): String? {
    val s = element?.strOrNull() ?: return null
    if (s.isEmpty() || s.length > 256 || NativeJson.scalarUtf8Length(s) == null) return null
    return s
  }

  fun exactKeys(obj: JsonObject, expected: Set<String>): Boolean = obj.keys == expected

  fun validIsoTime(element: JsonElement?): Boolean {
    val s = element?.strOrNull() ?: return false
    if (s.length > 64 || !ISO_TIME_REGEX.matches(s)) return false
    return try {
      if (s.endsWith("Z")) Instant.parse(s) else OffsetDateTime.parse(s)
      true
    } catch (_: Exception) {
      false
    }
  }

  fun validOptionalTime(element: JsonElement?): Boolean =
    element == JsonNull || validIsoTime(element)

  fun isValidDetail(
    detail: JsonObject,
    expectedSessionId: String,
    validateLiveTextScalars: Boolean = true,
  ): Boolean {
    val summary = detail["summary"] as? JsonObject ?: return false
    val id = summary["id"]?.strOrNull() ?: return false
    if (id != expectedSessionId) return false
    if (detail["messages"] !is JsonArray) return false
    if (detail["approvals"] !is JsonArray) return false
    val liveText = detail["liveText"]?.strOrNull() ?: return false
    return !validateLiveTextScalars || NativeJson.scalarUtf8Length(liveText) != null
  }

  /** Exact UTF-8 byte growth of appending `text` into a canonical JSON string field (excluding quotes). */
  fun jsonEscapedUtf8Length(text: String): Int {
    var bytes = 0
    var i = 0
    while (i < text.length) {
      val c = text[i]
      val code = c.code
      when {
        c == '"' || c == '\\' || c == '\b' || c == '\u000C' || c == '\n' || c == '\r' || c == '\t' -> bytes += 2
        code < 0x20 -> bytes += 6
        code < 0x80 -> bytes += 1
        code < 0x800 -> bytes += 2
        code in 0xD800..0xDBFF -> {
          if (i + 1 < text.length && text[i + 1].code in 0xDC00..0xDFFF) {
            bytes += 4
            i++
          } else {
            bytes += 6
          }
        }
        code in 0xDC00..0xDFFF -> bytes += 6
        else -> bytes += 3
      }
      i++
    }
    return bytes
  }

  fun parseStamp(element: JsonElement?): Stamp? {
    val obj = element as? JsonObject ?: return null
    if (!exactKeys(obj, setOf("protocol", "subscriptionId", "stateSeq"))) return null
    val proto = obj["protocol"]?.strOrNull() ?: return null
    if (proto != "delta-v1" && proto != "delta-v2") return null
    val subId = obj["subscriptionId"]?.strOrNull() ?: return null
    if (!SUBSCRIPTION_ID_REGEX.matches(subId)) return null
    val seq = obj["stateSeq"]?.safeNonNegLong() ?: return null
    if (seq <= 0L) return null
    return Stamp(proto, subId, seq)
  }

  data class Stamp(val protocol: String, val subscriptionId: String, val stateSeq: Long)

  data class TextAppend(val offset: Int, val append: String, val utf8Bytes: Int)

  fun parseAppend(element: JsonElement?): TextAppend? {
    val obj = element as? JsonObject ?: return null
    if (!exactKeys(obj, setOf("offset", "append"))) return null
    val offset = obj["offset"]?.safeNonNegLong(TEXT_LIMIT.toLong())?.toInt() ?: return null
    val append = obj["append"]?.strOrNull() ?: return null
    if (append.length > APPEND_LIMIT) return null
    val bytes = NativeJson.scalarUtf8Length(append) ?: return null
    if (bytes > APPEND_LIMIT || offset + bytes > TEXT_LIMIT) return null
    return TextAppend(offset, append, bytes)
  }
}

/**
 * Pure stream shadow matching `NativeTaskStreamProjection` (`TaskStreamProjection.swift`) and `task-delta-v1.json`.
 */
class NativeTaskStreamProjection(
  private val instanceId: String,
  private val sessionId: String,
) {
  private data class Baseline(
    val candidate: NativeTaskCandidate,
    val stamp: TaskStreamCheck.Stamp,
    val textBytes: Int,
    val reasoningBytes: Int?,
    val encodedBytes: Int,
  )

  private var baseline: Baseline? = null

  fun reset() {
    baseline = null
  }

  fun receive(type: String, rawData: ByteArray): NativeTaskStreamResult {
    if (type != "task-state" && type != "task-delta" && type != "task-messages") {
      return NativeTaskStreamResult.Ignore
    }
    val measured = try {
      NativeJson.decodeMeasured(rawData)
    } catch (_: Exception) {
      return NativeTaskStreamResult.Repair
    }
    val parsed = measured.element as? JsonObject ?: return NativeTaskStreamResult.Repair

    return when (type) {
      "task-state" -> applyFullState(parsed, measured.estimatedCanonicalBytes)
      "task-delta" -> applyDelta(parsed)
      "task-messages" -> applyMessages(parsed, measured.estimatedCanonicalBytes)
      else -> NativeTaskStreamResult.Ignore
    }
  }

  private fun applyFullState(value: JsonObject, estimatedEnvelopeBytes: Int): NativeTaskStreamResult {
    if (value["type"]?.strOrNull() != "task-state") return NativeTaskStreamResult.Repair
    val inst = value["instanceId"]?.strOrNull() ?: return NativeTaskStreamResult.Repair
    val sess = value["sessionId"]?.strOrNull() ?: return NativeTaskStreamResult.Repair
    val rev = value["revision"]?.safeNonNegLong() ?: return NativeTaskStreamResult.Repair
    val rawDetail = value["detail"] as? JsonObject ?: return NativeTaskStreamResult.Repair
    if (!TaskStreamCheck.isValidDetail(rawDetail, sess, validateLiveTextScalars = false)) return NativeTaskStreamResult.Repair
    if (inst != instanceId || sess != sessionId) return NativeTaskStreamResult.Ignore

    val syncMap = LinkedHashMap<String, JsonElement>()
    syncMap["instanceId"] = JsonPrimitive(inst)
    syncMap["revision"] = JsonPrimitive(rev)
    value["hostTime"]?.strOrNull()?.let { syncMap["hostTime"] = JsonPrimitive(it) }

    val detailMap = LinkedHashMap(rawDetail)
    detailMap["sync"] = JsonObject(syncMap)
    val nextDetail = JsonObject(detailMap)
    // The outer envelope's `type`, `sessionId`, and `detail` wrapper outweigh `"sync":{}`, and `decodeMeasured`
    // already validated every nested bound. Only encode back when near `MAXIMUM_BYTES` or key ceiling.
    val encodedBytes = if (
      detailMap.size <= NativeJson.MAXIMUM_KEYS &&
      estimatedEnvelopeBytes <= NativeJson.MAXIMUM_BYTES - 8192
    ) {
      estimatedEnvelopeBytes
    } else {
      try {
        NativeJson.encode(nextDetail).size
      } catch (_: Exception) {
        return NativeTaskStreamResult.Repair
      }
    }
    val candidate = NativeTaskCandidate(nextDetail, inst, sess, rev)

    val streamField = value["stream"]
    if (streamField == null) {
      reset()
      return NativeTaskStreamResult.Candidate(candidate)
    }
    val stamp = TaskStreamCheck.parseStamp(streamField) ?: return NativeTaskStreamResult.Repair
    val prev = baseline
    if (prev != null) {
      if (stamp.protocol != prev.stamp.protocol || stamp.subscriptionId != prev.stamp.subscriptionId) {
        return NativeTaskStreamResult.Repair
      }
      if (stamp.stateSeq <= prev.stamp.stateSeq) return NativeTaskStreamResult.Ignore
      if (rev < prev.candidate.revision) return NativeTaskStreamResult.Repair
    }
    val textBytes = NativeJson.scalarUtf8Length(nextDetail["liveText"]!!.strOrNull()!!)
      ?: return NativeTaskStreamResult.Repair
    val reasoningBytes = nextDetail["liveReasoning"]?.strOrNull()?.let {
      NativeJson.scalarUtf8Length(it) ?: return NativeTaskStreamResult.Repair
    }
    baseline = Baseline(candidate, stamp, textBytes, reasoningBytes, encodedBytes)
    return NativeTaskStreamResult.Candidate(candidate)
  }

  private fun applyDelta(value: JsonObject): NativeTaskStreamResult {
    val expectedKeys = setOf(
      "type", "instanceId", "sessionId", "revision", "hostTime", "stream", "baseSeq",
      "runId", "liveMessageId", "text", "reasoning", "cursor", "updatedAt", "lastOutputAt", "live",
    )
    if (!TaskStreamCheck.exactKeys(value, expectedKeys) || value["type"]?.strOrNull() != "task-delta") {
      return NativeTaskStreamResult.Repair
    }
    val inst = TaskStreamCheck.validId(value["instanceId"]) ?: return NativeTaskStreamResult.Repair
    val sess = TaskStreamCheck.validId(value["sessionId"]) ?: return NativeTaskStreamResult.Repair
    val rev = value["revision"]?.safeNonNegLong() ?: return NativeTaskStreamResult.Repair
    val stamp = TaskStreamCheck.parseStamp(value["stream"]) ?: return NativeTaskStreamResult.Repair
    val baseSeq = value["baseSeq"]?.safeNonNegLong() ?: return NativeTaskStreamResult.Repair
    if (baseSeq <= 0L || baseSeq >= LinkBytes.MAX_SAFE_INTEGER || stamp.stateSeq != baseSeq + 1L) {
      return NativeTaskStreamResult.Repair
    }
    val runId = TaskStreamCheck.validId(value["runId"]) ?: return NativeTaskStreamResult.Repair
    val msgId = TaskStreamCheck.validId(value["liveMessageId"]) ?: return NativeTaskStreamResult.Repair
    val textAppend = TaskStreamCheck.parseAppend(value["text"]) ?: return NativeTaskStreamResult.Repair
    if (value["cursor"]?.safeNonNegLong() == null) return NativeTaskStreamResult.Repair
    if (!TaskStreamCheck.validIsoTime(value["hostTime"])) return NativeTaskStreamResult.Repair
    if (!TaskStreamCheck.validIsoTime(value["updatedAt"])) return NativeTaskStreamResult.Repair
    if (!TaskStreamCheck.validOptionalTime(value["lastOutputAt"])) return NativeTaskStreamResult.Repair

    val reasoningField = value["reasoning"]
    val reasoningAppend = if (reasoningField == JsonNull) null else {
      TaskStreamCheck.parseAppend(reasoningField) ?: return NativeTaskStreamResult.Repair
    }
    if (textAppend.utf8Bytes + (reasoningAppend?.utf8Bytes ?: 0) > TaskStreamCheck.APPEND_LIMIT) {
      return NativeTaskStreamResult.Repair
    }

    val liveField = value["live"]
    if (liveField != JsonNull) {
      val liveObj = liveField as? JsonObject ?: return NativeTaskStreamResult.Repair
      if (
        !TaskStreamCheck.exactKeys(liveObj, setOf("lastEventAt", "lastOutputAt")) ||
        !TaskStreamCheck.validIsoTime(liveObj["lastEventAt"]) ||
        !TaskStreamCheck.validOptionalTime(liveObj["lastOutputAt"])
      ) {
        return NativeTaskStreamResult.Repair
      }
    }

    if (inst != instanceId || sess != sessionId) return NativeTaskStreamResult.Ignore
    val prev = baseline ?: return NativeTaskStreamResult.Repair
    if (stamp.protocol != prev.stamp.protocol || stamp.subscriptionId != prev.stamp.subscriptionId) {
      return NativeTaskStreamResult.Repair
    }
    if (stamp.stateSeq <= prev.stamp.stateSeq) return NativeTaskStreamResult.Ignore

    val old = prev.candidate.detail
    val oldSummary = old["summary"] as? JsonObject ?: return NativeTaskStreamResult.Repair
    if (
      baseSeq != prev.stamp.stateSeq ||
      rev < prev.candidate.revision ||
      oldSummary["status"]?.strOrNull() != "running" ||
      oldSummary["runId"]?.strOrNull() != runId ||
      old["liveMessageId"]?.strOrNull() != msgId ||
      prev.textBytes != textAppend.offset
    ) {
      return NativeTaskStreamResult.Repair
    }

    val oldText = old["liveText"]?.strOrNull() ?: return NativeTaskStreamResult.Repair
    val nextLiveText = oldText + textAppend.append

    val nextLiveReasoning: String?
    if (reasoningAppend != null) {
      val oldReas = old["liveReasoning"]?.strOrNull() ?: return NativeTaskStreamResult.Repair
      if (prev.reasoningBytes != reasoningAppend.offset) return NativeTaskStreamResult.Repair
      nextLiveReasoning = oldReas + reasoningAppend.append
    } else {
      if (old.containsKey("liveReasoning")) return NativeTaskStreamResult.Repair
      nextLiveReasoning = null
    }

    if (liveField == JsonNull) {
      if (oldSummary.containsKey("live")) return NativeTaskStreamResult.Repair
    } else {
      val oldLive = oldSummary["live"] as? JsonObject ?: return NativeTaskStreamResult.Repair
      if (oldLive["runId"]?.strOrNull() != runId) return NativeTaskStreamResult.Repair
    }

    val nextSummaryMap = LinkedHashMap(oldSummary)
    nextSummaryMap["updatedAt"] = value.getValue("updatedAt")
    var nextLiveKeysOk = true
    if (liveField != JsonNull) {
      val liveObj = liveField as JsonObject
      val nextLiveMap = LinkedHashMap(oldSummary["live"]!!.jsonObject)
      nextLiveMap["lastEventAt"] = liveObj.getValue("lastEventAt")
      if (liveObj["lastOutputAt"] == JsonNull) nextLiveMap.remove("lastOutputAt")
      else nextLiveMap["lastOutputAt"] = liveObj.getValue("lastOutputAt")
      nextLiveKeysOk = nextLiveMap.size <= NativeJson.MAXIMUM_KEYS
      nextSummaryMap["live"] = JsonObject(nextLiveMap)
    }

    val nextDetailMap = LinkedHashMap(old)
    nextDetailMap["summary"] = JsonObject(nextSummaryMap)
    nextDetailMap["liveText"] = JsonPrimitive(nextLiveText)
    if (nextLiveReasoning != null) nextDetailMap["liveReasoning"] = JsonPrimitive(nextLiveReasoning)
    nextDetailMap["cursor"] = value.getValue("cursor")
    if (value["lastOutputAt"] == JsonNull) nextDetailMap.remove("lastOutputAt")
    else nextDetailMap["lastOutputAt"] = value.getValue("lastOutputAt")

    val nextSyncMap = LinkedHashMap((old["sync"] as? JsonObject) ?: emptyMap())
    nextSyncMap["instanceId"] = JsonPrimitive(instanceId)
    nextSyncMap["revision"] = JsonPrimitive(rev)
    nextSyncMap["hostTime"] = value.getValue("hostTime")
    nextDetailMap["sync"] = JsonObject(nextSyncMap)

    val nextDetail = JsonObject(nextDetailMap)
    val nextTextBytes = prev.textBytes + textAppend.utf8Bytes
    val nextReasoningBytes = reasoningAppend?.let { (prev.reasoningBytes ?: 0) + it.utf8Bytes }
    // Worst-case metadata field delta (updatedAt + live timestamps + lastOutputAt + cursor + sync) is <= 384 bytes.
    val addedBytes = TaskStreamCheck.jsonEscapedUtf8Length(textAppend.append) +
      (reasoningAppend?.let { TaskStreamCheck.jsonEscapedUtf8Length(it.append) } ?: 0) +
      384
    val estimatedBytes = prev.encodedBytes + addedBytes
    val nextEncodedBytes = if (
      nextDetailMap.size <= NativeJson.MAXIMUM_KEYS &&
      nextSummaryMap.size <= NativeJson.MAXIMUM_KEYS &&
      nextLiveKeysOk &&
      nextSyncMap.size <= NativeJson.MAXIMUM_KEYS &&
      nextTextBytes <= NativeJson.MAXIMUM_STRING_BYTES &&
      (nextReasoningBytes ?: 0) <= NativeJson.MAXIMUM_STRING_BYTES &&
      estimatedBytes <= NativeJson.MAXIMUM_BYTES - 8192
    ) {
      estimatedBytes
    } else {
      try {
        NativeJson.encode(nextDetail).size
      } catch (_: Exception) {
        return NativeTaskStreamResult.Repair
      }
    }
    val candidate = NativeTaskCandidate(nextDetail, instanceId, sessionId, rev)
    baseline = Baseline(
      candidate = candidate,
      stamp = stamp,
      textBytes = nextTextBytes,
      reasoningBytes = nextReasoningBytes,
      encodedBytes = nextEncodedBytes,
    )
    return NativeTaskStreamResult.Candidate(candidate)
  }

  private fun applyMessages(value: JsonObject, estimatedFrameBytes: Int): NativeTaskStreamResult {
    val expectedKeys = setOf(
      "type", "instanceId", "sessionId", "revision", "hostTime", "stream", "baseSeq", "set", "unset", "messages",
    )
    if (!TaskStreamCheck.exactKeys(value, expectedKeys) || value["type"]?.strOrNull() != "task-messages") {
      return NativeTaskStreamResult.Repair
    }
    val inst = TaskStreamCheck.validId(value["instanceId"]) ?: return NativeTaskStreamResult.Repair
    val sess = TaskStreamCheck.validId(value["sessionId"]) ?: return NativeTaskStreamResult.Repair
    val rev = value["revision"]?.safeNonNegLong() ?: return NativeTaskStreamResult.Repair
    val stamp = TaskStreamCheck.parseStamp(value["stream"]) ?: return NativeTaskStreamResult.Repair
    if (stamp.protocol != "delta-v2") return NativeTaskStreamResult.Repair
    val baseSeq = value["baseSeq"]?.safeNonNegLong() ?: return NativeTaskStreamResult.Repair
    if (baseSeq <= 0L || baseSeq >= LinkBytes.MAX_SAFE_INTEGER || stamp.stateSeq != baseSeq + 1L) {
      return NativeTaskStreamResult.Repair
    }
    if (!TaskStreamCheck.validIsoTime(value["hostTime"])) return NativeTaskStreamResult.Repair
    val hostTime = value["hostTime"]!!.strOrNull()!!
    val setFields = value["set"] as? JsonObject ?: return NativeTaskStreamResult.Repair
    val unsetArray = value["unset"] as? JsonArray ?: return NativeTaskStreamResult.Repair
    val msgChanges = value["messages"] as? JsonObject ?: return NativeTaskStreamResult.Repair
    if (!TaskStreamCheck.exactKeys(msgChanges, setOf("from", "keep", "update", "append"))) {
      return NativeTaskStreamResult.Repair
    }

    fun validTopField(key: String): Boolean {
      if (key.isEmpty() || key.length > 128 || key == "messages" || key == "sync") return false
      val bytes = NativeJson.scalarUtf8Length(key) ?: return false
      return bytes <= NativeJson.MAXIMUM_KEY_BYTES
    }

    fun validMsg(el: JsonElement): Boolean {
      val obj = el as? JsonObject ?: return false
      return TaskStreamCheck.validId(obj["id"]) != null && obj["role"]?.strOrNull() != null
    }

    if (!setFields.keys.all(::validTopField)) return NativeTaskStreamResult.Repair
    val unsetKeys = ArrayList<String>(unsetArray.size)
    val seenUnset = HashSet<String>()
    for (item in unsetArray) {
      val key = item.strOrNull() ?: return NativeTaskStreamResult.Repair
      if (!validTopField(key) || setFields.containsKey(key) || !seenUnset.add(key)) {
        return NativeTaskStreamResult.Repair
      }
      unsetKeys.add(key)
    }

    val from = msgChanges["from"]?.safeNonNegLong(1_000_000L)?.toInt() ?: return NativeTaskStreamResult.Repair
    val keep = msgChanges["keep"]?.safeNonNegLong(1_000_000L)?.toInt() ?: return NativeTaskStreamResult.Repair
    if (keep > from) return NativeTaskStreamResult.Repair
    val updateRaw = msgChanges["update"] as? JsonArray ?: return NativeTaskStreamResult.Repair
    val appendRaw = msgChanges["append"] as? JsonArray ?: return NativeTaskStreamResult.Repair
    if (!appendRaw.all(::validMsg)) return NativeTaskStreamResult.Repair

    val updates = ArrayList<Pair<Int, JsonObject>>(updateRaw.size)
    var lastIdx = -1
    for (entry in updateRaw) {
      val obj = entry as? JsonObject ?: return NativeTaskStreamResult.Repair
      if (!TaskStreamCheck.exactKeys(obj, setOf("index", "message"))) return NativeTaskStreamResult.Repair
      val idx = obj["index"]?.safeNonNegLong(keep.toLong())?.toInt() ?: return NativeTaskStreamResult.Repair
      if (idx >= keep || idx <= lastIdx) return NativeTaskStreamResult.Repair
      val msg = obj["message"] ?: return NativeTaskStreamResult.Repair
      if (!validMsg(msg)) return NativeTaskStreamResult.Repair
      updates.add(idx to msg.jsonObject)
      lastIdx = idx
    }

    if (inst != instanceId || sess != sessionId) return NativeTaskStreamResult.Ignore
    val prev = baseline ?: return NativeTaskStreamResult.Repair
    if (prev.stamp.protocol != "delta-v2" || stamp.subscriptionId != prev.stamp.subscriptionId) {
      return NativeTaskStreamResult.Repair
    }
    if (stamp.stateSeq <= prev.stamp.stateSeq) return NativeTaskStreamResult.Ignore
    if (baseSeq != prev.stamp.stateSeq || rev < prev.candidate.revision) return NativeTaskStreamResult.Repair

    val old = prev.candidate.detail
    val oldMessages = old["messages"] as? JsonArray ?: return NativeTaskStreamResult.Repair
    if (oldMessages.size != from || keep + appendRaw.size > NativeJson.MAXIMUM_ARRAY_LENGTH) {
      return NativeTaskStreamResult.Repair
    }

    val nextMessages = if (keep == from && updates.isEmpty() && appendRaw.isEmpty()) {
      oldMessages
    } else {
      val rows = ArrayList<JsonElement>(keep + appendRaw.size)
      for (i in 0 until keep) rows.add(oldMessages[i])
      for ((idx, newMsg) in updates) {
        val oldId = (rows[idx] as? JsonObject)?.get("id")?.strOrNull()
        val newId = newMsg["id"]?.strOrNull()
        if (oldId == null || oldId != newId) return NativeTaskStreamResult.Repair
        rows[idx] = newMsg
      }
      rows.addAll(appendRaw)
      JsonArray(rows)
    }

    val nextDetailMap = LinkedHashMap(old)
    for (k in unsetKeys) nextDetailMap.remove(k)
    for ((k, v) in setFields) nextDetailMap[k] = v
    nextDetailMap["messages"] = nextMessages
    nextDetailMap["sync"] = JsonObject(
      mapOf(
        "instanceId" to JsonPrimitive(instanceId),
        "revision" to JsonPrimitive(rev),
        "hostTime" to JsonPrimitive(hostTime),
      ),
    )
    val nextDetail = JsonObject(nextDetailMap)
    if (!TaskStreamCheck.isValidDetail(nextDetail, sessionId, validateLiveTextScalars = false) || nextDetail.size > NativeJson.MAXIMUM_KEYS) {
      return NativeTaskStreamResult.Repair
    }

    val nextTextBytes = if (setFields.containsKey("liveText") || unsetKeys.contains("liveText")) {
      NativeJson.scalarUtf8Length(nextDetail["liveText"]?.strOrNull() ?: return NativeTaskStreamResult.Repair)
        ?: return NativeTaskStreamResult.Repair
    } else prev.textBytes

    val nextReasoningBytes = if (setFields.containsKey("liveReasoning") || unsetKeys.contains("liveReasoning")) {
      val rEl = nextDetail["liveReasoning"]
      if (rEl == null) null else {
        val rStr = rEl.strOrNull() ?: return NativeTaskStreamResult.Repair
        NativeJson.scalarUtf8Length(rStr) ?: return NativeTaskStreamResult.Repair
      }
    } else prev.reasoningBytes

    if (
      nextTextBytes > TaskStreamCheck.TEXT_LIMIT ||
      nextTextBytes > NativeJson.MAXIMUM_STRING_BYTES ||
      (nextReasoningBytes ?: 0) > TaskStreamCheck.TEXT_LIMIT ||
      (nextReasoningBytes ?: 0) > NativeJson.MAXIMUM_STRING_BYTES
    ) {
      return NativeTaskStreamResult.Repair
    }

    val estimatedBytes = prev.encodedBytes + estimatedFrameBytes + 256
    val nextEncodedBytes = if (estimatedBytes <= NativeJson.MAXIMUM_BYTES - 8192) {
      estimatedBytes
    } else {
      try {
        NativeJson.encode(nextDetail).size
      } catch (_: Exception) {
        return NativeTaskStreamResult.Repair
      }
    }

    val candidate = NativeTaskCandidate(nextDetail, instanceId, sessionId, rev)
    baseline = Baseline(candidate, stamp, nextTextBytes, nextReasoningBytes, nextEncodedBytes)
    return NativeTaskStreamResult.Candidate(candidate)
  }
}

data class NativeTaskPublicationTicket(internal val generation: UUID)

/**
 * Monotonic version and source priority gate (`NativeTaskPublicationGate` in `TaskStreamProjection.swift`):
 * - Selection changes bump `generation` and reset `revision`.
 * - `replaceConnection()` bumps `generation` while preserving the published `revision` floor.
 * - At equal `revision`, `stream` (priority 2) beats `http` (priority 1); `http` cannot overwrite `stream`.
 */
class NativeTaskPublicationGate(
  private var instanceId: String,
  private var sessionId: String,
) {
  private var generation: UUID = UUID.randomUUID()
  private var revision: Long? = null
  private var priority: Int = 0

  fun capture(): NativeTaskPublicationTicket = NativeTaskPublicationTicket(generation)

  val hasPublished: Boolean get() = revision != null

  /** A cached frame has no publication authority once a live source wins or the selection changes. */
  fun canPreview(ticket: NativeTaskPublicationTicket): Boolean = ticket.generation == generation && !hasPublished

  fun bind(instanceId: String, sessionId: String) {
    if (this.instanceId == instanceId && this.sessionId == sessionId) return
    this.instanceId = instanceId
    this.sessionId = sessionId
    this.generation = UUID.randomUUID()
    this.revision = null
    this.priority = 0
  }

  fun replaceConnection() {
    this.generation = UUID.randomUUID()
  }

  fun acceptStream(value: NativeTaskCandidate, ticket: NativeTaskPublicationTicket): JsonObject? =
    if (accept(value, nextPriority = 2, ticket = ticket)) value.detail else null

  fun acceptHttp(rawBytes: ByteArray, ticket: NativeTaskPublicationTicket): JsonObject? {
    if (ticket.generation != generation) return null
    val candidate = NativeTaskCandidate.fromHttp(rawBytes)
    return acceptHttp(candidate, ticket)
  }

  fun acceptHttp(value: NativeTaskCandidate, ticket: NativeTaskPublicationTicket): JsonObject? =
    if (accept(value, nextPriority = 1, ticket = ticket)) value.detail else null

  private fun accept(value: NativeTaskCandidate, nextPriority: Int, ticket: NativeTaskPublicationTicket): Boolean {
    if (ticket.generation != generation || value.instanceId != instanceId || value.sessionId != sessionId) {
      return false
    }
    val curRev = revision
    if (curRev != null) {
      if (value.revision < curRev) return false
      if (value.revision == curRev && nextPriority <= priority) return false
    }
    revision = value.revision
    priority = nextPriority
    return true
  }
}

object NativeHostRefusal {
  val notAccepted5xx: Set<String> = setOf(
    "audit-unavailable",
    "presence-unavailable",
    "agent-busy",
    "agent-start-failed",
    "agent-refused",
    "agent-paused",
    "agent-handshake-timeout",
    "model-gateway-unavailable",
    "agent-migration-pending",
  )

  fun refusedBeforeAccepting(status: Int, code: String?): Boolean {
    if (status == 408 || code == "steer-unknown") return false
    if (status in 400..499) return true
    return status in 500..599 && code != null && code in notAccepted5xx
  }

  /** Refusals of a message that only the Host can explain: which command, and where to do it instead. */
  private val explained: Set<String> = setOf(
    "queue-full", "queue-capacity", "queue-paused", "queue-context-changed", "queue-settled", "queue-not-found",
    "queue-item-invalid", "queue-writers-unknown", "queue-attachments-unsupported", "queue-run-changed",
    "steer-failed", "steer-unavailable", "command-queued", "command-refused", "clear-context-unsupported",
  )

  /** What the clients say of a refusal in words of their own (`securityCopy.ts`). */
  fun spoken(code: String?, isZh: Boolean): String? = when (code) {
    "background-not-stoppable" -> if (isZh) "它已经结束，或者不能单独停止。" else "It has already ended, or cannot be stopped by itself."
    "command-not-movable" -> if (isZh) "命令已经结束，或者不能转到后台。" else "The command has already ended, or cannot go on in the background."
    "queue-run-unsettled" -> if (isZh) "这一轮没有正常结束，这条消息没有发出。请核对后再发送。"
      else "The turn did not end cleanly, so this message was not sent. Check it, then send again."
    "queue-run-changed" -> if (isZh) "当前轮次已变化，请重新查看队列后再确认。" else "The current turn changed. Review the queue, then confirm again."
    else -> null
  }

  private val generic = setOf(NativeFailureCode.CHANGED_ELSEWHERE, NativeFailureCode.UNAVAILABLE, NativeFailureCode.BUSY)

  /** The Host's own sentence in place of a generic one, never of an access, session or delivery state the caller acts on. */
  fun words(failure: NativeFailureCode, code: String?, body: JsonElement?): String? {
    if (failure !in generic || code !in explained) return null
    val said = (body as? JsonObject)?.get("message")?.strOrNull()?.trim() ?: return null
    return said.takeIf { it.length in 1..400 }?.let(SecurityText::escapeSecurityText)
  }
}
