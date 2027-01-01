package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

enum class NativeFailureCode(val messageZh: String) {
  INVALID_RECORD("连接资料无法验证。"),
  IDENTITY_MISMATCH("电脑身份验证失败，连接已关闭。"),
  EXPIRED("请解锁后继续。"),
  UNAVAILABLE("暂时无法连接这台电脑。"),
  UNSUPPORTED("当前设备或 Host 尚不支持这项功能。"),
  RESULT_UNKNOWN("结果尚未确认，请重试同一次提交。"),
  STORAGE_UNAVAILABLE("本设备的安全存储不可用。"),
  REVOKED("这台电脑已移除此设备，请重新连接。"),
  EVENT_OVERFLOW("会话正在重新同步，请稍候。"),
  FORBIDDEN("这台电脑尚未允许此操作，请在电脑上调整权限。"),
  CONTEXT_CHANGED("会话的文件夹或权限已变化，请在电脑上重新确认。"),
  DECLINED("你取消了这次确认。"),
  NOT_VERIFIED("没能确认是你本人，请再试一次。"),
  CHANGED_ELSEWHERE("这项记录已在别处修改。"),
  TERMINAL_OPEN("这个会话还有终端在运行，请先在 Mac 上关闭终端"),
  BUSY("请稍后再试。"),
  NOT_STOPPABLE("这个子 Agent 已经结束，或它的 Harness 不能单独停止它。"),
  SESSION_LOST("这个 Harness 已找不到原来的会话，换个新会话继续"),
  TOO_LARGE("待处理的内容过多，这台设备暂时无法显示。"),
}

class NativeException(
  val code: NativeFailureCode,
  val httpStatus: Int? = null,
  val hostErrorCode: String? = null,
  override val message: String = code.messageZh,
  cause: Throwable? = null,
  /** The Host's own words for a refusal, safe to show. */
  val hostMessage: String? = null,
) : Exception(message, cause)

enum class RelayTransportProfile(val wireName: String) {
  OUTER_PAD_V2("outer-pad-v2");

  companion object {
    fun fromWire(value: String?): RelayTransportProfile? = when (value) {
      null -> null
      "outer-pad-v2" -> OUTER_PAD_V2
      else -> throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unknown relay profile: $value")
    }
  }
}

sealed interface LinkBinding {
  fun encoded(): ByteArray

  data object Direct : LinkBinding {
    override fun encoded(): ByteArray = LinkBytes.concat(
      LinkBytes.field(LinkBytes.ascii("direct")),
      LinkBytes.field(ByteArray(0)),
    )
  }

  data class Relay(
    val relayId: ByteArray,
    val routeId: ByteArray,
    val profile: RelayTransportProfile? = null,
  ) : LinkBinding {
    override fun encoded(): ByteArray {
      val label = if (profile == RelayTransportProfile.OUTER_PAD_V2) "relay-pad-v2" else "relay"
      return LinkBytes.concat(
        LinkBytes.field(LinkBytes.ascii(label)),
        LinkBytes.field(LinkBytes.concat(LinkBytes.fixed(relayId, 16), LinkBytes.fixed(routeId, 16))),
      )
    }
  }

  data class Carrier(
    val driverId: String,
    val descriptorHash: ByteArray,
  ) : LinkBinding {
    override fun encoded(): ByteArray {
      if (!Regex("^[A-Za-z0-9_-]{1,64}$").matches(driverId)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid carrier driverId")
      }
      return LinkBytes.concat(
        LinkBytes.field(LinkBytes.ascii("carrier-v1")),
        LinkBytes.field(
          LinkBytes.concat(
            LinkBytes.field(LinkBytes.ascii(driverId)),
            LinkBytes.fixed(descriptorHash, 32),
          ),
        ),
      )
    }
  }
}

object LinkBytes {
  const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L
  private const val BASE32_LOWER = "abcdefghijklmnopqrstuvwxyz234567"
  private const val BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  private val BASE64URL_REGEX = Regex("^[A-Za-z0-9_-]*$")
  private val HEX_REGEX = Regex("^[0-9a-f]*$")
  private val csprng = SecureRandom()

  fun random(size: Int): ByteArray {
    if (size !in 0..65_536) throw NativeException(NativeFailureCode.INVALID_RECORD)
    if (size == 0) return ByteArray(0)
    return ByteArray(size).also(csprng::nextBytes)
  }

  fun concat(vararg parts: ByteArray): ByteArray {
    var total = 0
    for (part in parts) total += part.size
    val out = ByteArray(total)
    var offset = 0
    for (part in parts) {
      part.copyInto(out, offset)
      offset += part.size
    }
    return out
  }

  fun uint(value: Long, size: Int): ByteArray {
    if (size !in intArrayOf(1, 2, 4, 8) || value < 0L || value > MAX_SAFE_INTEGER) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid uint($value, $size)")
    }
    if (size < 8 && value >= (1L shl (size * 8))) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Overflow uint($value, $size)")
    }
    val out = ByteArray(size)
    for (index in 0 until size) {
      val shift = (size - 1 - index) * 8
      out[index] = ((value ushr shift) and 0xFFL).toByte()
    }
    return out
  }

  fun field(value: ByteArray): ByteArray {
    if (value.size > 65_535) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Field > 65535")
    return concat(uint(value.size.toLong(), 2), value)
  }

  fun fixed(value: ByteArray, size: Int): ByteArray {
    if (value.size != size) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Expected $size bytes, got ${value.size}")
    }
    return value
  }

  fun ascii(value: String): ByteArray {
    val out = ByteArray(value.length)
    for (i in value.indices) {
      val code = value[i].code
      if (code >= 128) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Non-ASCII string")
      out[i] = code.toByte()
    }
    return out
  }

  fun strictUtf8(bytes: ByteArray): String {
    val decoder = Charsets.UTF_8.newDecoder()
      .onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT)
    return try {
      decoder.decode(ByteBuffer.wrap(bytes)).toString()
    } catch (error: CharacterCodingException) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Malformed UTF-8", cause = error)
    }
  }

  fun equal(left: ByteArray, right: ByteArray): Boolean {
    var diff = left.size xor right.size
    val max = maxOf(left.size, right.size)
    for (i in 0 until max) {
      val a = if (i < left.size) left[i].toInt() and 0xFF else 0
      val b = if (i < right.size) right[i].toInt() and 0xFF else 0
      diff = diff or (a xor b)
    }
    return diff == 0
  }

  fun sha256(input: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(input)

  fun sha256Hex(input: ByteArray): String = hex(sha256(input))

  fun sha256Hex(text: String): String = sha256Hex(text.encodeToByteArray())

  fun hmacSha256(key: ByteArray, input: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(if (key.isEmpty()) ByteArray(32) else key, "HmacSHA256"))
    return mac.doFinal(input)
  }

  /** RFC 5869 HKDF-SHA256. */
  fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, size: Int = 32): ByteArray {
    if (size !in 1..8160) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val actualSalt = if (salt.isEmpty()) ByteArray(32) else salt
    val prk = hmacSha256(actualSalt, ikm)
    val out = ByteArray(size)
    var previous = ByteArray(0)
    var offset = 0
    var counter = 1
    while (offset < size) {
      val mac = Mac.getInstance("HmacSHA256")
      mac.init(SecretKeySpec(prk, "HmacSHA256"))
      mac.update(previous)
      mac.update(info)
      mac.update(counter.toByte())
      previous = mac.doFinal()
      val take = minOf(previous.size, size - offset)
      previous.copyInto(out, offset, 0, take)
      offset += take
      counter++
    }
    return out
  }

  fun hex(bytes: ByteArray): String {
    val chars = CharArray(bytes.size * 2)
    val digits = "0123456789abcdef"
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xFF
      chars[i * 2] = digits[v ushr 4]
      chars[i * 2 + 1] = digits[v and 0x0F]
    }
    return String(chars)
  }

  fun unhex(value: String, maximum: Int = 65_536): ByteArray {
    if (maximum !in 0..1_048_576 || value.length > maximum * 2 || value.length % 2 != 0 || !HEX_REGEX.matches(value)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid hex")
    }
    val out = ByteArray(value.length / 2)
    for (i in out.indices) {
      val hi = Character.digit(value[i * 2], 16)
      val lo = Character.digit(value[i * 2 + 1], 16)
      out[i] = ((hi shl 4) or lo).toByte()
    }
    return out
  }

  fun base32(bytes: ByteArray): String {
    val out = StringBuilder((bytes.size * 8 + 4) / 5)
    var buffer = 0
    var bits = 0
    for (b in bytes) {
      buffer = (buffer shl 8) or (b.toInt() and 0xFF)
      bits += 8
      while (bits >= 5) {
        bits -= 5
        out.append(BASE32_LOWER[(buffer ushr bits) and 31])
      }
      buffer = buffer and ((1 shl bits) - 1)
    }
    if (bits > 0) {
      out.append(BASE32_LOWER[(buffer shl (5 - bits)) and 31])
    }
    return out.toString()
  }

  fun base64url(bytes: ByteArray): String {
    if (bytes.isEmpty()) return ""
    val out = StringBuilder((bytes.size * 4 + 2) / 3)
    var at = 0
    while (at < bytes.size) {
      val a = bytes[at].toInt() and 0xFF
      val hasB = at + 1 < bytes.size
      val hasC = at + 2 < bytes.size
      val b = if (hasB) bytes[at + 1].toInt() and 0xFF else 0
      val c = if (hasC) bytes[at + 2].toInt() and 0xFF else 0
      out.append(BASE64URL_ALPHABET[a ushr 2])
      out.append(BASE64URL_ALPHABET[((a and 3) shl 4) or (b ushr 4)])
      if (hasB) out.append(BASE64URL_ALPHABET[((b and 15) shl 2) or (c ushr 6)])
      if (hasC) out.append(BASE64URL_ALPHABET[c and 63])
      at += 3
    }
    return out.toString()
  }

  fun decode64(text: String, maximum: Int = 65_536): ByteArray {
    if (maximum !in 0..2_097_152 || text.length > (maximum * 4 + 2) / 3 || !BASE64URL_REGEX.matches(text) || text.length % 4 == 1) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid base64url")
    }
    val out = ByteArray((text.length * 3) / 4)
    var buffer = 0
    var bits = 0
    var at = 0
    for (ch in text) {
      val idx = BASE64URL_ALPHABET.indexOf(ch)
      if (idx < 0) throw NativeException(NativeFailureCode.INVALID_RECORD)
      buffer = (buffer shl 6) or idx
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out[at++] = ((buffer ushr bits) and 0xFF).toByte()
        buffer = buffer and ((1 shl bits) - 1)
      }
    }
    if (buffer != 0 || base64url(out) != text) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Non-canonical base64url")
    }
    return out
  }
}

class LinkReader(private val bytes: ByteArray, maximum: Int = 65_536) {
  private var at = 0

  init {
    if (bytes.size > maximum) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Payload > $maximum")
  }

  val remaining: Int get() = bytes.size - at

  fun take(count: Int): ByteArray {
    if (count < 0 || count > bytes.size - at) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Truncated read")
    }
    val slice = bytes.copyOfRange(at, at + count)
    at += count
    return slice
  }

  fun number(size: Int): Long {
    if (size !in intArrayOf(1, 2, 4, 8)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    var result = 0L
    val raw = take(size)
    for (b in raw) {
      if (size == 8 && result < 0) throw NativeException(NativeFailureCode.INVALID_RECORD)
      result = (result shl 8) or (b.toLong() and 0xFFL)
    }
    if (result < 0L || result > LinkBytes.MAX_SAFE_INTEGER) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Integer > MAX_SAFE_INTEGER")
    }
    return result
  }

  fun int(size: Int): Int = number(size).toInt()

  fun field(maximum: Int): ByteArray {
    val count = int(2)
    if (count > maximum) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Field $count > $maximum")
    return take(count)
  }

  fun done() {
    if (at != bytes.size) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Trailing bytes")
  }
}

/**
 * Shared security text and canonical JSON rules (`packages/protocol/src/text.ts`, `packages/core/src/node-kit/digest.ts`),
 * verified against `security-v1.json`.
 */
object SecurityText {
  private const val MAX_COMBINING_RUN = 4
  private const val DEVICE_NAME_MAX = 80
  private const val DEVICE_NAME_RAW_MAX = 256
  private val HEX_16_PLUS = Regex("^[0-9a-f]{16,}$")

  fun hashDisplay(hexHash: String): String {
    require(HEX_16_PLUS.matches(hexHash)) { "hashDisplay: expected lowercase hex" }
    return hexHash.substring(0, 16).chunked(4).joinToString("-")
  }

  private fun visibleCodePoint(cp: Int): String =
    "\\u{${cp.toString(16).uppercase().padStart(4, '0')}}"

  private fun isCombiningMark(cp: Int): Boolean {
    val type = Character.getType(cp)
    return type == Character.NON_SPACING_MARK.toInt() ||
      type == Character.COMBINING_SPACING_MARK.toInt() ||
      type == Character.ENCLOSING_MARK.toInt()
  }

  private fun isDefaultIgnorable(cp: Int): Boolean = when (cp) {
    0x00AD, 0x034F, 0x061C, in 0x115F..0x1160, in 0x17B4..0x17B5,
    in 0x180B..0x180F, in 0x200B..0x200F, in 0x202A..0x202E,
    in 0x2060..0x206F, 0x3164, in 0xFE00..0xFE0F, 0xFEFF, 0xFFA0,
    in 0xFFF0..0xFFF8, in 0x1BCA0..0x1BCA3, in 0x1D173..0x1D17A,
    in 0xE0000..0xE0FFF -> true
    else -> false
  }

  private fun isInvisible(cp: Int): Boolean {
    val type = Character.getType(cp)
    val categoryCOrLineSep = type == Character.CONTROL.toInt() ||
      type == Character.FORMAT.toInt() ||
      type == Character.SURROGATE.toInt() ||
      type == Character.PRIVATE_USE.toInt() ||
      type == Character.UNASSIGNED.toInt() ||
      type == Character.LINE_SEPARATOR.toInt() ||
      type == Character.PARAGRAPH_SEPARATOR.toInt()
    return categoryCOrLineSep || isDefaultIgnorable(cp)
  }

  private val PICTOGRAPHIC = Regex("^\\p{IsExtended_Pictographic}$")

  private fun isShownPictograph(cp: Int?): Boolean {
    if (cp == null || isInvisible(cp)) return false
    val s = String(Character.toChars(cp))
    return try {
      PICTOGRAPHIC.matches(s)
    } catch (_: Throwable) {
      cp in 0x1F000..0x1FAFF || cp in 0x2600..0x27BF || cp in 0x2300..0x23FF || cp == 0x2764
    }
  }

  private fun isKeycapBase(cp: Int?): Boolean =
    cp != null && ((cp in '0'.code..'9'.code) || cp == '#'.code || cp == '*'.code)

  private fun joinsEmoji(points: IntArray, index: Int): Boolean {
    val cp = points[index]
    val before = if (index > 0) points[index - 1] else null
    val after = if (index + 1 < points.size) points[index + 1] else null
    if (cp == 0x200D) return isShownPictograph(before) && isShownPictograph(after)
    if (cp == 0xFE0E || cp == 0xFE0F) {
      return isShownPictograph(before) || (isKeycapBase(before) && after == 0x20E3)
    }
    return false
  }

  fun escapeSecurityText(text: String): String {
    // Preserve lone surrogates as individual code points so `\p{Cs}` escapes them as `\u{D800}`.
    val points = ArrayList<Int>(text.length)
    var i = 0
    while (i < text.length) {
      val ch = text[i]
      if (ch.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate()) {
        points.add(Character.toCodePoint(ch, text[i + 1]))
        i += 2
      } else {
        points.add(ch.code)
        i++
      }
    }
    val arr = points.toIntArray()
    val pass1 = ArrayList<Int>(arr.size * 2)
    for (idx in arr.indices) {
      val cp = arr[idx]
      if (isInvisible(cp) && !joinsEmoji(arr, idx)) {
        for (esc in visibleCodePoint(cp)) pass1.add(esc.code)
      } else {
        pass1.add(cp)
      }
    }
    val out = StringBuilder(pass1.size)
    var markRun = 0
    for (cp in pass1) {
      if (isCombiningMark(cp)) {
        markRun++
        if (markRun > MAX_COMBINING_RUN) {
          out.append(visibleCodePoint(cp))
        } else {
          out.appendCodePoint(cp)
        }
      } else {
        markRun = 0
        out.appendCodePoint(cp)
      }
    }
    return out.toString()
  }

  fun isAcceptableDeviceName(name: String): Boolean {
    if (name.length > DEVICE_NAME_RAW_MAX) return false
    val trimmed = name.trim()
    if (trimmed.isEmpty() || trimmed.length > DEVICE_NAME_MAX) return false
    var hasBase = false
    var i = 0
    while (i < trimmed.length) {
      val cp = trimmed.codePointAt(i)
      if (!Character.isWhitespace(cp) && !isCombiningMark(cp)) {
        hasBase = true
        break
      }
      i += Character.charCount(cp)
    }
    return hasBase && escapeSecurityText(name) == name
  }

  /** RFC 8785 / ECMAScript `JSON.stringify` deterministic JSON with keys sorted by UTF-16 code units. */
  fun canonicalJson(element: JsonElement): String = when (element) {
    is JsonNull -> "null"
    is JsonPrimitive -> {
      if (element.isString) escapeJsonString(element.content)
      else {
        val raw = element.content
        if (raw == "true" || raw == "false") raw
        else formatEcmaNumber(raw.toDouble())
      }
    }
    is JsonArray -> element.joinToString(",", prefix = "[", postfix = "]") { canonicalJson(it) }
    is JsonObject -> {
      val sortedKeys = element.keys.sortedWith(Comparator { a, b -> compareUtf16(a, b) })
      sortedKeys.joinToString(",", prefix = "{", postfix = "}") { key ->
        "${escapeJsonString(key)}:${canonicalJson(element.getValue(key))}"
      }
    }
  }

  private fun compareUtf16(a: String, b: String): Int {
    val min = minOf(a.length, b.length)
    for (i in 0 until min) {
      val diff = a[i].code - b[i].code
      if (diff != 0) return diff
    }
    return a.length - b.length
  }

  fun escapeJsonString(value: String): String {
    val sb = StringBuilder(value.length + 2)
    sb.append('"')
    var i = 0
    while (i < value.length) {
      val c = value[i]
      val loneSurrogate = (c.isHighSurrogate() && (i + 1 >= value.length || !value[i + 1].isLowSurrogate())) ||
        (c.isLowSurrogate() && (i == 0 || !value[i - 1].isHighSurrogate()))
      if (c.isHighSurrogate() && !loneSurrogate) {
        sb.append(c)
        sb.append(value[i + 1])
        i += 2
        continue
      }
      when {
        c == '"' -> sb.append("\\\"")
        c == '\\' -> sb.append("\\\\")
        c == '\b' -> sb.append("\\b")
        c == '\u000C' -> sb.append("\\f")
        c == '\n' -> sb.append("\\n")
        c == '\r' -> sb.append("\\r")
        c == '\t' -> sb.append("\\t")
        c.code < 0x20 || loneSurrogate -> sb.append("\\u${c.code.toString(16).lowercase().padStart(4, '0')}")
        else -> sb.append(c)
      }
      i++
    }
    sb.append('"')
    return sb.toString()
  }

  private fun formatEcmaNumber(value: Double): String {
    require(value.isFinite()) { "canonicalJson: non-finite number" }
    if (value == 0.0) return "0"
    val asLong = value.toLong()
    if (asLong.toDouble() == value && kotlin.math.abs(value) < 1e21) {
      return asLong.toString()
    }
    val raw = value.toString().lowercase()
    return raw.replace("e-", "e-").let { text ->
      val eIdx = text.indexOf('e')
      if (eIdx < 0) text
      else {
        val mantissa = text.substring(0, eIdx).trimEnd('0').trimEnd('.')
        val exp = text.substring(eIdx + 1)
        val expNum = exp.toInt()
        if (expNum in -6..20) {
          java.math.BigDecimal.valueOf(value).stripTrailingZeros().toPlainString()
        } else {
          "$mantissa${if (expNum >= 0) "e+$expNum" else "e$expNum"}"
        }
      }
    }
  }
}
