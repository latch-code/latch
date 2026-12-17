package codes.latch.core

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
import java.io.BufferedReader
import java.io.InputStream
import java.io.InputStreamReader
import java.time.Instant
import java.time.OffsetDateTime
import java.util.UUID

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

  fun decode(utf8Bytes: ByteArray, maxBytes: Int = MAXIMUM_BYTES): JsonElement {
    if (utf8Bytes.size > maxBytes) {
      throw NativeException(NativeFailureCode.TOO_LARGE, message = "JSON exceeds $maxBytes bytes")
    }
    val text = LinkBytes.strictUtf8(utf8Bytes)
    val parsed = try {
      parser.parseToJsonElement(text)
    } catch (e: Exception) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Malformed JSON", cause = e)
    }
    validateBounds(parsed, depth = 0)
    return parsed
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
    if (depth > MAXIMUM_DEPTH) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "JSON depth > $MAXIMUM_DEPTH")
    }
    when (element) {
      JsonNull -> Unit
      is JsonPrimitive -> {
        if (element.isString) {
          val bytes = scalarUtf8Length(element.content)
            ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Lone surrogate in JSON string")
          if (bytes > MAXIMUM_STRING_BYTES) {
            throw NativeException(NativeFailureCode.TOO_LARGE, message = "JSON string > 1 MiB")
          }
        } else if (element.booleanOrNull == null) {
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
          }
        }
      }
      is JsonArray -> {
        if (element.size > MAXIMUM_ARRAY_LENGTH) {
          throw NativeException(NativeFailureCode.TOO_LARGE, message = "JSON array > $MAXIMUM_ARRAY_LENGTH")
        }
        for (item in element) validateBounds(item, depth + 1)
      }
      is JsonObject -> {
        if (element.size > MAXIMUM_KEYS) {
          throw NativeException(NativeFailureCode.INVALID_RECORD, message = "JSON object keys > $MAXIMUM_KEYS")
        }
        for ((key, value) in element) {
          val keyBytes = scalarUtf8Length(key)
            ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Lone surrogate in JSON key")
          if (keyBytes > MAXIMUM_KEY_BYTES) {
            throw NativeException(NativeFailureCode.INVALID_RECORD, message = "JSON key > $MAXIMUM_KEY_BYTES bytes")
          }
          validateBounds(value, depth + 1)
        }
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

/** Streaming Server-Sent Events parser (`GET /link/api/events`) with line and event size bounds. */
object SseEventReader {
  fun readEvents(input: InputStream, onFrame: (SseFrame) -> Boolean) {
    val reader = BufferedReader(InputStreamReader(input, Charsets.UTF_8), 16_384)
    var currentId: String? = null
    var currentEvent = "message"
    val dataLines = ArrayList<String>()
    var dataBytes = 0
    var lastComment: String? = null

    while (true) {
      val line = reader.readLine() ?: break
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
          dataBytes += rawValue.length + 1
          if (dataBytes > NativeJson.MAXIMUM_BYTES * 2) {
            throw NativeException(NativeFailureCode.EVENT_OVERFLOW, message = "SSE frame exceeds limit")
          }
          dataLines.add(rawValue)
        }
      }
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

  fun isValidDetail(detail: JsonObject, expectedSessionId: String): Boolean {
    val summary = detail["summary"] as? JsonObject ?: return false
    val id = summary["id"]?.strOrNull() ?: return false
    if (id != expectedSessionId) return false
    if (detail["messages"] !is JsonArray) return false
    if (detail["approvals"] !is JsonArray) return false
    val liveText = detail["liveText"]?.strOrNull() ?: return false
    return NativeJson.scalarUtf8Length(liveText) != null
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

  /** Slices `current` up to exact UTF-8 byte `offset`, returning `null` if `offset` splits a multi-byte scalar! */
  fun sliceAtUtf8Boundary(current: String, offset: Int): String? {
    if (offset < 0) return null
    var bytes = 0
    var charIdx = 0
    while (charIdx < current.length && bytes < offset) {
      val code = current[charIdx].code
      when {
        code < 0x80 -> {
          bytes += 1
          charIdx += 1
        }
        code < 0x800 -> {
          bytes += 2
          charIdx += 1
        }
        code in 0xD800..0xDBFF -> {
          if (charIdx + 1 >= current.length || !current[charIdx + 1].isLowSurrogate()) return null
          bytes += 4
          charIdx += 2
        }
        code in 0xDC00..0xDFFF -> return null
        else -> {
          bytes += 3
          charIdx += 1
        }
      }
    }
    return if (bytes == offset) current.substring(0, charIdx) else null
  }
  /** Upper bound on JSON-encoded byte growth for appending `text` to an existing JSON string. */
  fun jsonStringGrowth(text: String): Int {
    var bytes = 0
    for (i in 0 until text.length) {
      val c = text[i].code
      bytes += when {
        c == 0x22 || c == 0x5C || c == 0x08 || c == 0x0C || c == 0x0A || c == 0x0D || c == 0x09 -> 2
        c < 0x20 -> 6
        c < 0x80 -> 1
        c < 0x800 -> 2
        c in 0xD800..0xDFFF -> 2
        else -> 3
      }
    }
    return bytes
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

  /** Current `delta-v2` subscription identity and sequence for Host-verified cross-connection continuity. */
  fun currentResumeStamp(): Pair<String, Long>? {
    val prev = baseline ?: return null
    if (prev.stamp.protocol != "delta-v2" || prev.stamp.stateSeq <= 0L || prev.stamp.stateSeq >= LinkBytes.MAX_SAFE_INTEGER) {
      return null
    }
    return prev.stamp.subscriptionId to prev.stamp.stateSeq
  }

  /**
   * Installs a Host-verified `delta-v2` baseline from a live `reader-v1` detail after the Host echoed both the
   * matching ETag and the newly minted subscription identity in the SSE 200 response headers.
   */
  fun seed(detail: JsonObject, subscriptionId: String, stateSeq: Long): Boolean {
    if (!TaskStreamCheck.isValidDetail(detail, sessionId)) return false
    val sync = detail["sync"] as? JsonObject ?: return false
    if (sync["instanceId"]?.strOrNull() != instanceId) return false
    val rev = sync["revision"]?.safeNonNegLong() ?: return false
    val stamp = TaskStreamCheck.parseStamp(
      JsonObject(
        mapOf(
          "protocol" to JsonPrimitive("delta-v2"),
          "subscriptionId" to JsonPrimitive(subscriptionId),
          "stateSeq" to JsonPrimitive(stateSeq),
        ),
      ),
    ) ?: return false
    val textBytes = NativeJson.scalarUtf8Length(detail["liveText"]?.strOrNull() ?: return false) ?: return false
    val reasoningBytes = detail["liveReasoning"]?.strOrNull()?.let {
      NativeJson.scalarUtf8Length(it) ?: return false
    }
    val encoded = try {
      NativeJson.encode(detail).size
    } catch (_: Exception) {
      return false
    }
    if (encoded > NativeJson.MAXIMUM_BYTES) return false
    val candidate = NativeTaskCandidate(detail, instanceId, sessionId, rev)
    baseline = Baseline(candidate, stamp, textBytes, reasoningBytes, encoded)
    return true
  }

  fun receive(type: String, rawData: ByteArray): NativeTaskStreamResult {
    if (type != "task-state" && type != "task-delta" && type != "task-messages") {
      return NativeTaskStreamResult.Ignore
    }
    val parsed = try {
      NativeJson.decode(rawData) as? JsonObject
    } catch (_: Exception) {
      return NativeTaskStreamResult.Repair
    } ?: return NativeTaskStreamResult.Repair

    return when (type) {
      "task-state" -> applyFullState(parsed, rawData.size)
      "task-delta" -> applyDelta(parsed)
      "task-messages" -> applyMessages(parsed, rawData.size)
      else -> NativeTaskStreamResult.Ignore
    }
  }

  private fun applyFullState(value: JsonObject, rawBytes: Int): NativeTaskStreamResult {
    if (value["type"]?.strOrNull() != "task-state") return NativeTaskStreamResult.Repair
    val inst = value["instanceId"]?.strOrNull() ?: return NativeTaskStreamResult.Repair
    val sess = value["sessionId"]?.strOrNull() ?: return NativeTaskStreamResult.Repair
    val rev = value["revision"]?.safeNonNegLong() ?: return NativeTaskStreamResult.Repair
    val rawDetail = value["detail"] as? JsonObject ?: return NativeTaskStreamResult.Repair
    if (!TaskStreamCheck.isValidDetail(rawDetail, sess)) return NativeTaskStreamResult.Repair
    if (inst != instanceId || sess != sessionId) return NativeTaskStreamResult.Ignore

    val syncMap = LinkedHashMap<String, JsonElement>()
    syncMap["instanceId"] = JsonPrimitive(inst)
    syncMap["revision"] = JsonPrimitive(rev)
    value["hostTime"]?.strOrNull()?.let { syncMap["hostTime"] = JsonPrimitive(it) }

    val detailMap = LinkedHashMap(rawDetail)
    detailMap["sync"] = JsonObject(syncMap)
    val nextDetail = JsonObject(detailMap)
    // The envelope outweighs the injected `sync` object; only re-encode when near the 1 MiB limit or key cap.
    val encodedBytes = if (rawBytes <= NativeJson.MAXIMUM_BYTES - 4096 && nextDetail.size <= NativeJson.MAXIMUM_KEYS) {
      rawBytes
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

    // `prev.textBytes == textAppend.offset` already proves the offset equals the full validated UTF-8 length of `oldText`.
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
    if (liveField != JsonNull) {
      val liveObj = liveField as JsonObject
      val nextLiveMap = LinkedHashMap(oldSummary["live"]!!.jsonObject)
      nextLiveMap["lastEventAt"] = liveObj.getValue("lastEventAt")
      if (liveObj["lastOutputAt"] == JsonNull) nextLiveMap.remove("lastOutputAt")
      else nextLiveMap["lastOutputAt"] = liveObj.getValue("lastOutputAt")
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
    val estimatedBytes = prev.encodedBytes +
      TaskStreamCheck.jsonStringGrowth(textAppend.append) +
      (reasoningAppend?.let { TaskStreamCheck.jsonStringGrowth(it.append) } ?: 0) +
      192
    val nextEncodedBytes = if (
      nextDetailMap.size <= NativeJson.MAXIMUM_KEYS &&
      nextSummaryMap.size <= NativeJson.MAXIMUM_KEYS &&
      nextSyncMap.size <= NativeJson.MAXIMUM_KEYS &&
      nextTextBytes <= NativeJson.MAXIMUM_STRING_BYTES &&
      (nextReasoningBytes ?: 0) <= NativeJson.MAXIMUM_STRING_BYTES &&
      estimatedBytes <= NativeJson.MAXIMUM_BYTES - 4096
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

  private fun applyMessages(value: JsonObject, rawBytes: Int): NativeTaskStreamResult {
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

    fun validTopField(key: String): Boolean =
      key.isNotEmpty() && key.length <= 128 && key.encodeToByteArray().size <= 256 && key != "messages" && key != "sync"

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
    if (!TaskStreamCheck.isValidDetail(nextDetail, sessionId) || nextDetail.size > NativeJson.MAXIMUM_KEYS) {
      return NativeTaskStreamResult.Repair
    }
    val estimatedBytes = prev.encodedBytes + rawBytes + 192
    val nextEncodedBytes = if (estimatedBytes <= NativeJson.MAXIMUM_BYTES - 4096) {
      estimatedBytes
    } else {
      try {
        NativeJson.encode(nextDetail).size
      } catch (_: Exception) {
        return NativeTaskStreamResult.Repair
      }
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
      (nextReasoningBytes ?: 0) > TaskStreamCheck.TEXT_LIMIT
    ) {
      return NativeTaskStreamResult.Repair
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
}
