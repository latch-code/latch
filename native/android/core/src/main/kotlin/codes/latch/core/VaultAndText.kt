package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.text.Collator
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class VerificationLease(
  val hostId: String,
  val deviceId: String,
  val appOpenId: String,
  val windowToken: String,
  val expiresAtMs: Long,
) {
  fun isActive(nowMs: Long = System.currentTimeMillis()): Boolean = expiresAtMs > nowMs
}

/**
 * Authenticated AES-256-GCM per-record storage (`0x01 || nonce[12] || ciphertext || tag[16]`)
 * scoped by `(hostId, deviceId)`. Records named `body-*` require a valid `VerificationLease`.
 */
class EncryptedVault(
  private val directory: File,
  private val binding: String,
  private val masterKey: SecretKey,
) {
  init {
    directory.mkdirs()
  }

  companion object {
    private val NAME_REGEX = Regex("^[A-Za-z0-9._-]{1,96}$")

    fun fromRawKey(directory: File, binding: String, key32: ByteArray): EncryptedVault {
      LinkBytes.fixed(key32, 32)
      return EncryptedVault(directory, binding, SecretKeySpec(key32.copyOf(), "AES"))
    }
  }

  private fun aad(name: String): ByteArray {
    if (!NAME_REGEX.matches(name)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid vault record name: $name")
    }
    return LinkBytes.concat(
      LinkBytes.ascii("latch-android-cache-v1\u0000"),
      binding.encodeToByteArray(),
      byteArrayOf(0),
      LinkBytes.ascii(name),
    )
  }

  private fun checkBodyLease(name: String, lease: VerificationLease?, nowMs: Long) {
    if (name.startsWith("body-")) {
      if (lease == null || lease.hostId != binding || !lease.isActive(nowMs)) {
        throw NativeException(NativeFailureCode.EXPIRED, message = "Body cache requires active verification lease")
      }
    }
  }

  fun write(
    name: String,
    plaintext: ByteArray,
    lease: VerificationLease? = null,
    nowMs: Long = System.currentTimeMillis(),
  ) {
    checkBodyLease(name, lease, nowMs)
    val associated = aad(name)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, masterKey)
    val nonce = LinkBytes.fixed(cipher.iv, 12)
    cipher.updateAAD(associated)
    val sealed = cipher.doFinal(plaintext)
    val record = ByteArray(1 + 12 + sealed.size)
    record[0] = 1
    nonce.copyInto(record, 1)
    sealed.copyInto(record, 13)

    directory.mkdirs()
    val target = File(directory, name)
    val temp = File(directory, ".$name.tmp.${LinkBytes.hex(LinkBytes.random(4))}")
    temp.writeBytes(record)
    Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
  }

  fun read(
    name: String,
    lease: VerificationLease? = null,
    nowMs: Long = System.currentTimeMillis(),
  ): ByteArray? {
    checkBodyLease(name, lease, nowMs)
    val associated = aad(name)
    val file = File(directory, name)
    if (!file.isFile) return null
    val raw = file.readBytes()
    if (raw.size < 1 + 12 + 16 || raw[0] != 1.toByte()) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Corrupted vault record")
    }
    val nonce = raw.copyOfRange(1, 13)
    val sealed = raw.copyOfRange(13, raw.size)
    return try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, masterKey, GCMParameterSpec(128, nonce))
      cipher.updateAAD(associated)
      cipher.doFinal(sealed)
    } catch (e: Exception) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Vault authentication failed", cause = e)
    }
  }

  fun delete(name: String) {
    aad(name)
    File(directory, name).delete()
  }

  /** Discard previews and abandoned temporary files. Only indexed, device-bound writes survive an ordinary lock. */
  fun purgeBodyCaches() {
    val keep = pendingIndex().filter { it.pendingDeviceId != null }.mapTo(mutableSetOf()) { OutboxCodec.bodyName(it.requestId) }
    directory.listFiles()?.forEach { file ->
      if ((file.name.startsWith("body-") || file.name.startsWith(".body-")) && file.name !in keep) file.delete()
    }
  }

  private fun pendingIndex() = OutboxCodec.decodePendingIndex(read("pending-index"))

  /** The body must be durable before an in-flight request can be shown in the index. */
  fun savePending(record: PendingWriteRecord, lease: VerificationLease) {
    val bound = record.copy(pendingDeviceId = lease.deviceId)
    val index = pendingIndex()
    val prior = index.find { it.requestId == record.requestId }
    if (prior != null && prior.pendingDeviceId != null && prior.pendingDeviceId != lease.deviceId)
      throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    val rest = index.filterNot { it.requestId == record.requestId }
    if (rest.size >= 16) throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE)
    val name = OutboxCodec.bodyName(record.requestId)
    if (prior != null) {
      val original = OutboxCodec.decodePendingBody(read(name, lease))
      if (original != null && original.copy(pendingDeviceId = lease.deviceId) != bound)
        throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    }
    write(name, OutboxCodec.encodePendingBody(bound), lease)
    write("pending-index", OutboxCodec.encodePendingIndex(rest + bound))
  }

  fun pending(lease: VerificationLease?): List<PendingWriteRecord> {
    val open = lease?.takeIf { it.hostId == binding && it.isActive() }
    return pendingIndex().mapNotNull { item ->
      if (open == null) return@mapNotNull item.metadataIndexCopy().copy(pendingDeviceId = null)
      if (item.pendingDeviceId != null && open.deviceId != item.pendingDeviceId) return@mapNotNull null
      val saved = runCatching { OutboxCodec.decodePendingBody(read(OutboxCodec.bodyName(item.requestId), open)) }.getOrNull()
      val intact = saved != null && saved.requestId == item.requestId && saved.kind == item.kind &&
        saved.path == item.path && saved.method == item.method && saved.pendingDeviceId == item.pendingDeviceId
      (if (intact) requireNotNull(saved) else item.metadataIndexCopy()).copy(pendingDeviceId = null)
    }
  }

  fun removePending(requestId: String) {
    val rest = pendingIndex().filterNot { it.requestId == requestId }
    write("pending-index", OutboxCodec.encodePendingIndex(rest))
    delete(OutboxCodec.bodyName(requestId))
  }

  fun purgeAll() {
    directory.listFiles()?.forEach { it.deleteRecursively() }
    directory.delete()
  }
}

/** Display metadata only. A conversation row never needs an attachment handle or the file's bytes. */
data class AttachmentLabel(val name: String, val format: String?, val size: String) {
  companion object {
    private val ID = Regex("[A-Za-z0-9_-]{22}")
    private val HASH = Regex("[a-f0-9]{64}")
    private val EXTENSION = Regex("[A-Za-z0-9]{1,8}")

    fun fromMessage(message: JsonObject): List<AttachmentLabel> {
      val refs = message["attachments"] as? JsonArray ?: return emptyList()
      return refs.take(8).mapNotNull { element ->
        val ref = element as? JsonObject ?: return@mapNotNull null
        if (ref["id"]?.strOrNull()?.matches(ID) != true || ref["sha256"]?.strOrNull()?.matches(HASH) != true) return@mapNotNull null
        val name = ref["name"]?.strOrNull()?.takeIf { it.length in 1..200 } ?: return@mapNotNull null
        val bytes = ref["size"]?.safeNonNegLong()?.takeIf { it > 0 } ?: return@mapNotNull null
        val format = when (ref["mime"]?.strOrNull()) {
          "video/quicktime" -> "MOV"
          "application/pdf" -> "PDF"
          else -> name.substringAfterLast('.', "").takeIf(EXTENSION::matches)?.uppercase()
        }
        val size = when {
          bytes >= 1_073_741_824 -> String.format(Locale.ROOT, "%.1f GB", bytes / 1_073_741_824.0)
          bytes >= 1_048_576 -> "${(bytes + 524_288) / 1_048_576} MB"
          else -> "${maxOf(1L, (bytes + 512) / 1024)} KB"
        }
        AttachmentLabel(SecurityText.escapeSecurityText(name), format, size)
      }
    }
  }
}

data class UnwrappedCommand(
  val command: String,
  val shell: String? = null,
)

/**
 * POSIX shell wrapper display unwrapping (`apps/web/src/core/shellUnwrap.ts`), verified against `shell-unwrap-v1.json`.
 */
object ShellUnwrap {
  private val WRAPPER = Regex("^((?:/bin/|/usr/bin/|/usr/local/bin/|/opt/homebrew/bin/)?(?:sh|bash|zsh))[ \\t]+(-l?c)[ \\t]+")
  private val BARE_CHAR = Regex("^[A-Za-z0-9_@%+=:,./!-]$")
  private const val DOUBLE_ESCAPES = "\\\"$`"

  private fun singleWord(text: String): String? {
    val out = StringBuilder(text.length)
    var index = 0
    while (index < text.length) {
      when (val ch = text[index]) {
        '\'' -> {
          val end = text.indexOf('\'', index + 1)
          if (end < 0) return null
          out.append(text, index + 1, end)
          index = end + 1
        }
        '"' -> {
          index++
          while (true) {
            if (index >= text.length) return null
            val inner = text[index]
            if (inner == '$' || inner == '`') return null
            index++
            if (inner == '"') break
            if (inner != '\\') {
              out.append(inner)
            } else {
              if (index >= text.length) return null
              val next = text[index++]
              if (next != '\n') {
                if (DOUBLE_ESCAPES.indexOf(next) >= 0) out.append(next)
                else out.append('\\').append(next)
              }
            }
          }
        }
        '\\' -> {
          if (index + 1 >= text.length || text[index + 1] == '\n') return null
          out.append(text[index + 1])
          index += 2
        }
        else -> {
          if (BARE_CHAR.matches(ch.toString())) {
            out.append(ch)
            index++
          } else {
            return null
          }
        }
      }
    }
    return out.toString()
  }

  fun unwrap(reported: String): UnwrappedCommand {
    val match = WRAPPER.find(reported) ?: return UnwrappedCommand(reported, null)
    val rest = reported.substring(match.value.length).trimEnd { it.isWhitespace() || it == '\uFEFF' }
    val command = singleWord(rest)
    if (command == null || command.isBlank()) return UnwrappedCommand(reported, null)
    return UnwrappedCommand(command = command, shell = "${match.groupValues[1]} ${match.groupValues[2]}")
  }
}

data class SlashMatch(
  val score: Int,
  /** UTF-16 code unit indices in the original `name`. */
  val positions: List<Int>,
)

data class SlashToken(
  val query: String,
  val start: Int,
  val end: Int,
  val initial: Boolean,
)

data class SlashActionCommand(
  val name: String,
  val argument: String,
)

/**
 * Slash command fuzzy matching, Chinese Pinyin initial collation, token extraction, and built-in actions
 * (`apps/web/src/composer/slash-match.ts` & `PhoneSlash.swift`), verified against `slash-match-v1.json`.
 */
object SlashMatcher {
  private val INITIALS: List<Pair<Char, String>> = listOf(
    'a' to "阿", 'b' to "八", 'c' to "嚓", 'd' to "哒", 'e' to "妸", 'f' to "发",
    'g' to "旮", 'h' to "哈", 'j' to "讥", 'k' to "咔", 'l' to "垃", 'm' to "妈",
    'n' to "拿", 'o' to "噢", 'p' to "啪", 'q' to "期", 'r' to "然", 's' to "撒",
    't' to "塌", 'w' to "挖", 'x' to "昔", 'y' to "压", 'z' to "匝",
  )

  private val BUILTIN_ACTIONS = SlashAction.entries.mapTo(HashSet()) { it.key }
  private val pinyinComparator: Comparator<String> by lazy { createIcuPinyinComparator() }

  private fun createIcuPinyinComparator(): Comparator<String> {
    val tag = "zh-Hans-CN-u-co-pinyin"
    // Android API 24+ ships android.icu.text.Collator in framework.jar (0 KB APK overhead);
    // JVM :core:test and :testkit use com.ibm.icu.text.Collator from icu4j.
    for (clsName in listOf("android.icu.text.Collator", "com.ibm.icu.text.Collator")) {
      try {
        val cls = Class.forName(clsName)
        val getInstance = cls.getMethod("getInstance", Locale::class.java)
        val coll = getInstance.invoke(null, Locale.forLanguageTag(tag))
        val compareMethod = cls.getMethod("compare", String::class.java, String::class.java)
        return Comparator { a, b -> compareMethod.invoke(coll, a, b) as Int }
      } catch (_: Throwable) {
      }
    }
    return Collator.getInstance(Locale.CHINA).let { c -> Comparator { a, b -> c.compare(a, b) } }
  }

  private fun isUnifiedIdeograph(cp: Int): Boolean =
    Character.UnicodeScript.of(cp) == Character.UnicodeScript.HAN

  internal fun isJsWhitespace(ch: Char): Boolean = when (ch.code) {
    0x0009, 0x000A, 0x000B, 0x000C, 0x000D, 0x0020, 0x00A0,
    0x1680, in 0x2000..0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF -> true
    else -> false
  }

  private fun trimJs(text: String): String {
    var s = 0
    var e = text.length
    while (s < e && isJsWhitespace(text[s])) s++
    while (e > s && isJsWhitespace(text[e - 1])) e--
    return text.substring(s, e)
  }

  fun pinyinInitials(text: String): String {
    val sb = StringBuilder(text.length)
    var i = 0
    while (i < text.length) {
      val cp = text.codePointAt(i)
      val charStr = String(Character.toChars(cp))
      if (!isUnifiedIdeograph(cp)) {
        sb.append(charStr.lowercase(Locale.ROOT))
      } else {
        var lo = 0
        var hi = INITIALS.size
        while (lo < hi) {
          val mid = (lo + hi) ushr 1
          if (pinyinComparator.compare(charStr, INITIALS[mid].second) >= 0) lo = mid + 1
          else hi = mid
        }
        sb.append(INITIALS[maxOf(0, lo - 1)].first)
      }
      i += Character.charCount(cp)
    }
    return sb.toString()
  }

  private fun isSeparator(ch: Char): Boolean =
    isJsWhitespace(ch) || ch == '-' || ch == '_' || ch == ':' || ch == '/' || ch == '.'

  fun match(name: String, query: String, description: String = ""): SlashMatch? {
    val value = name.lowercase(Locale.ROOT)
    val needle = query.lowercase(Locale.ROOT)
    if (needle.isEmpty()) return SlashMatch(0, emptyList())
    if (value == needle) return SlashMatch(0, (0 until needle.length).toList())
    if (value.startsWith(needle)) return SlashMatch(1, (0 until needle.length).toList())

    for (idx in value.indices) {
      if ((idx == 0 || isSeparator(value[idx - 1])) && !isSeparator(value[idx])) {
        if (value.startsWith(needle, idx)) {
          return SlashMatch(2, (idx until idx + needle.length).toList())
        }
      }
    }

    var hasHan = false
    var p = 0
    while (p < name.length) {
      val cp = name.codePointAt(p)
      if (isUnifiedIdeograph(cp)) {
        hasHan = true
        break
      }
      p += Character.charCount(cp)
    }
    if (needle.all { it in 'a'..'z' } && hasHan && pinyinInitials(name).startsWith(needle)) {
      return SlashMatch(3, emptyList())
    }

    val within = value.indexOf(needle)
    if (within >= 0) return SlashMatch(4, (within until within + needle.length).toList())

    val positions = ArrayList<Int>(needle.length)
    var from = 0
    var qIdx = 0
    var matchedAll = true
    while (qIdx < needle.length) {
      val cp = needle.codePointAt(qIdx)
      val cpStr = String(Character.toChars(cp))
      val found = value.indexOf(cpStr, from)
      if (found < 0) {
        matchedAll = false
        break
      }
      for (u in found until found + cpStr.length) positions.add(u)
      from = found + cpStr.length
      qIdx += cpStr.length
    }
    if (matchedAll && positions.size == needle.length) {
      return SlashMatch(5, positions)
    }

    if (description.lowercase(Locale.ROOT).contains(needle)) {
      return SlashMatch(6, emptyList())
    }
    return null
  }

  fun token(draft: String, caret: Int = draft.length): SlashToken? {
    if (caret < 0 || caret > draft.length) return null
    if (caret in 1 until draft.length && draft[caret - 1].isHighSurrogate() && draft[caret].isLowSurrogate()) {
      return null
    }
    if (caret < draft.length && !isJsWhitespace(draft[caret])) return null
    var start = caret
    while (start > 0 && !isJsWhitespace(draft[start - 1])) start--
    if (start >= caret) return null
    val slash = draft[start]
    if (slash != '/' && slash != '／') return null
    for (idx in (start + 1) until caret) {
      if (draft[idx] == '/' || draft[idx] == '／') return null
    }
    val query = draft.substring(start + 1, caret).lowercase(Locale.ROOT)
    return SlashToken(query = query, start = start, end = caret, initial = start == 0)
  }

  /** One of Latch's own actions by name. Only `SlashMenus` knows whether the session has any: an external Harness's does not. */
  fun actionOf(draft: String): SlashActionCommand? {
    val trimmed = trimJs(draft)
    if (trimmed.isEmpty()) return null
    if (trimmed[0] != '/' && trimmed[0] != '／') return null
    var end = 1
    while (end < trimmed.length && !isJsWhitespace(trimmed[end])) end++
    val name = trimmed.substring(1, end).lowercase(Locale.ROOT)
    if (name !in BUILTIN_ACTIONS) return null
    val arg = if (end < trimmed.length) trimJs(trimmed.substring(end)) else ""
    return SlashActionCommand(name = name, argument = arg)
  }
}

/**
 * Shared board waiting state judgment (`packages/protocol/src/board.ts`), verified against `board-v1.json`.
 */
object BoardWait {
  private fun parseIsoMs(value: String?): Long? {
    if (value == null) return null
    return try {
      if (value.endsWith("Z")) Instant.parse(value).toEpochMilli()
      else OffsetDateTime.parse(value).toInstant().toEpochMilli()
    } catch (_: Exception) {
      null
    }
  }

  fun waitKindOf(task: JsonObject, hasApproval: Boolean = false, questionsOverride: Int? = null): String? {
    val status = task["status"]?.strOrNull() ?: return null
    val isLive = status == "running" || status == "waiting-approval"
    val live = if (isLive) task["live"] as? JsonObject else null
    if (live?.get("activity")?.strOrNull() == "cancelling") return null
    val questions = questionsOverride ?: (task["pendingQuestions"]?.safeNonNegLong()?.toInt() ?: 0)
    if ((status == "waiting-approval" && questions <= 0) || hasApproval) return "approval"
    if (isLive && questions > 0) return "question"
    if (status == "running" && live != null) {
      val unrecognized = live["unrecognized"] as? JsonObject
      val asked = parseIsoMs(unrecognized?.get("at")?.strOrNull())
      val last = parseIsoMs(live["lastEventAt"]?.strOrNull())
      if (asked != null && last != null && asked >= last) return "unrecognized"
    }
    return null
  }
}

/**
 * Smooth 120-180ms streaming text pacer (`DESIGN.md`: <= 30 steps/s, never splits surrogate pairs or unclosed fences).
 */
class PacedTextReveal(private val targetWindowMs: Long = 160L) {
  var targetText: String = ""
    private set
  var displayedLength: Int = 0
    private set

  fun reset(initial: String = "") {
    targetText = initial
    displayedLength = initial.length
  }

  fun updateTarget(next: String, immediate: Boolean) {
    if (!next.startsWith(targetText.take(displayedLength))) {
      targetText = next
      displayedLength = if (immediate) next.length else minOf(displayedLength, next.length)
    } else {
      targetText = next
    }
    if (immediate || targetText.length - displayedLength > 1200) {
      displayedLength = targetText.length
    }
  }

  /** Advances `displayedLength` for `frameDeltaMs` (~33 ms at 30 Hz), returning the number of newly revealed UTF-16 units. */
  fun step(frameDeltaMs: Long = 33L): Int {
    val remaining = targetText.length - displayedLength
    if (remaining <= 0) return 0
    val rawStep = maxOf(1, ((remaining * frameDeltaMs) / maxOf(33L, targetWindowMs)).toInt())
    var nextLen = minOf(targetText.length, displayedLength + rawStep)
    if (nextLen < targetText.length && targetText[nextLen - 1].isHighSurrogate() && targetText[nextLen].isLowSurrogate()) {
      nextLen++
    }
    val delta = nextLen - displayedLength
    displayedLength = nextLen
    return delta
  }

  fun shownText(): String = targetText.substring(0, displayedLength.coerceIn(0, targetText.length))
}

sealed interface MarkdownBlock {
  data class Heading(val level: Int, val text: String) : MarkdownBlock
  data class Paragraph(val text: String) : MarkdownBlock
  data class BulletList(val items: List<ListItem>) : MarkdownBlock
  data class OrderedList(val start: Int, val items: List<ListItem>) : MarkdownBlock
  data class Quote(val text: String) : MarkdownBlock
  data class CodeFence(val language: String, val code: String, val closed: Boolean) : MarkdownBlock
  data class MermaidFence(val source: String, val nodes: List<MermaidNode>, val edges: List<MermaidEdge>) : MarkdownBlock
  data class Table(val headers: List<String>, val rows: List<List<String>>) : MarkdownBlock

  data class ListItem(val text: String, val indent: Int = 0, val checked: Boolean? = null)
}

data class MermaidNode(val id: String, val label: String)
data class MermaidEdge(val from: String, val to: String, val label: String? = null)

/**
 * Incremental block-level GFM Markdown parser with safe literal HTML treatment (no raw HTML execution)
 * and closed Mermaid diagram graph extraction.
 */
object MarkdownParser {
  private val HEADING_REGEX = Regex("^(#{1,6})\\s+(.+)$")
  private val BULLET_REGEX = Regex("^(\\s*)[-*+]\\s+(?:(\\[[ xX]])\\s+)?(.+)$")
  private val ORDERED_REGEX = Regex("^(\\s*)(\\d+)\\.\\s+(.+)$")
  private val TABLE_SEP_REGEX = Regex("^\\|?(?:\\s*:?-{2,}:?\\s*\\|)+\\s*:?-{2,}:?\\s*\\|?$")

  private var cachedPrefixSource: String = ""
  private var cachedPrefixBlocks: List<MarkdownBlock> = emptyList()

  /** Incremental streaming parse: reuses already-closed leading blocks separated by blank lines. */
  fun parse(markdown: String, streaming: Boolean = false): List<MarkdownBlock> {
    if (markdown.isEmpty()) return emptyList()
    if (streaming && cachedPrefixSource.isNotEmpty() && markdown.startsWith(cachedPrefixSource)) {
      val tail = markdown.substring(cachedPrefixSource.length)
      return cachedPrefixBlocks + parseFull(tail)
    }
    val blocks = parseFull(markdown)
    if (streaming && blocks.size > 2) {
      val lastSplit = findSafePrefixBoundary(markdown)
      if (lastSplit > 0) {
        cachedPrefixSource = markdown.substring(0, lastSplit)
        cachedPrefixBlocks = parseFull(cachedPrefixSource)
      }
    } else if (!streaming) {
      cachedPrefixSource = ""
      cachedPrefixBlocks = emptyList()
    }
    return blocks
  }

  private fun findSafePrefixBoundary(text: String): Int {
    val idx = text.lastIndexOf("\n\n")
    if (idx <= 0) return 0
    val prefix = text.substring(0, idx + 2)
    val fenceCount = Regex("(?m)^\\s*```").findAll(prefix).count()
    return if (fenceCount % 2 == 0) idx + 2 else 0
  }

  /** [growing]: the line the last block begins on, when lines that follow could still belong to it. */
  internal class Parsed(val blocks: List<MarkdownBlock>, val growing: Int?)

  fun parseFull(markdown: String): List<MarkdownBlock> = parseLines(markdown).blocks

  internal fun parseLines(markdown: String): Parsed {
    val lines = markdown.replace("\r\n", "\n").split("\n")
    val out = ArrayList<MarkdownBlock>()
    var growing: Int? = null
    var i = 0
    while (i < lines.size) {
      val line = lines[i]
      val trimmed = line.trim()
      if (trimmed.isEmpty()) {
        growing = null
        i++
        continue
      }
      growing = i
      // Code / Mermaid fence
      if (trimmed.startsWith("```")) {
        val lang = trimmed.removePrefix("```").trim()
        val codeLines = ArrayList<String>()
        i++
        var closed = false
        while (i < lines.size) {
          if (lines[i].trim() == "```") {
            closed = true
            i++
            break
          }
          codeLines.add(lines[i])
          i++
        }
        if (closed) growing = null
        val code = codeLines.joinToString("\n")
        if (closed && lang.equals("mermaid", ignoreCase = true)) {
          val parsedMermaid = parseMermaid(code)
          if (parsedMermaid != null) {
            out.add(parsedMermaid)
            continue
          }
        }
        out.add(MarkdownBlock.CodeFence(language = lang, code = code, closed = closed))
        continue
      }
      // Heading
      val heading = HEADING_REGEX.matchEntire(trimmed)
      if (heading != null) {
        out.add(MarkdownBlock.Heading(level = heading.groupValues[1].length.coerceAtMost(3), text = heading.groupValues[2]))
        i++
        continue
      }
      // Pipe Table (only when followed by a valid separator line!)
      if (trimmed.contains("|") && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1].trim())) {
        val headers = splitTableRow(trimmed)
        i += 2
        val rows = ArrayList<List<String>>()
        while (i < lines.size && lines[i].trim().contains("|") && lines[i].trim().isNotEmpty()) {
          rows.add(splitTableRow(lines[i].trim()))
          i++
        }
        out.add(MarkdownBlock.Table(headers = headers, rows = rows))
        continue
      }
      // Blockquote
      if (trimmed.startsWith(">")) {
        val quoteLines = ArrayList<String>()
        while (i < lines.size && lines[i].trim().startsWith(">")) {
          quoteLines.add(lines[i].trim().removePrefix(">").trimStart())
          i++
        }
        out.add(MarkdownBlock.Quote(quoteLines.joinToString("\n")))
        continue
      }
      // Codex leaf directives (`::browser-complete{...}`, `::code-comment{...}`)
      val codexDirective = CodexDirectives.parseBlock(line)
      if (codexDirective != null) {
        out.add(MarkdownBlock.Quote(codexDirective))
        i++
        continue
      }
      // Bullet list
      if (BULLET_REGEX.matches(line)) {
        val items = ArrayList<MarkdownBlock.ListItem>()
        while (i < lines.size) {
          val m = BULLET_REGEX.matchEntire(lines[i]) ?: break
          val indent = m.groupValues[1].length / 2
          val check = when (m.groupValues[2]) {
            "[x]", "[X]" -> true
            "[ ]" -> false
            else -> null
          }
          items.add(MarkdownBlock.ListItem(text = m.groupValues[3], indent = indent, checked = check))
          i++
        }
        out.add(MarkdownBlock.BulletList(items))
        continue
      }
      // Ordered list
      val orderedFirst = ORDERED_REGEX.matchEntire(line)
      if (orderedFirst != null) {
        val start = orderedFirst.groupValues[2].toIntOrNull() ?: 1
        val items = ArrayList<MarkdownBlock.ListItem>()
        while (i < lines.size) {
          val m = ORDERED_REGEX.matchEntire(lines[i]) ?: break
          items.add(MarkdownBlock.ListItem(text = m.groupValues[3], indent = m.groupValues[1].length / 2))
          i++
        }
        out.add(MarkdownBlock.OrderedList(start = start, items = items))
        continue
      }
      // Paragraph (HTML tags stay literal text, `<br>` becomes newline)
      val paraLines = ArrayList<String>()
      while (i < lines.size) {
        val cur = lines[i]
        val curTrim = cur.trim()
        if (
          curTrim.isEmpty() ||
          curTrim.startsWith("```") ||
          curTrim.startsWith(">") ||
          HEADING_REGEX.matches(curTrim) ||
          BULLET_REGEX.matches(cur) ||
          ORDERED_REGEX.matches(cur) ||
          CodexDirectives.parseBlock(cur) != null ||
          (curTrim.contains("|") && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1].trim()))
        ) {
          break
        }
        paraLines.add(cur.replace(Regex("<br\\s*/?>", RegexOption.IGNORE_CASE), "\n"))
        i++
      }
      if (paraLines.isNotEmpty()) {
        out.add(MarkdownBlock.Paragraph(paraLines.joinToString("\n")))
      }
    }
    return Parsed(out, growing)
  }

  private fun splitTableRow(row: String): List<String> =
    row.trim().removePrefix("|").removeSuffix("|").split("|").map { it.trim() }

  private val MERMAID_EDGE_REGEX = Regex(
    "^([A-Za-z0-9_-]+)(?:\\[\"([^\"]+)\"]|\\[([^]]+)]|\\(([^)]+)\\))?\\s*--+>?\\s*(?:\\|([^|]+)\\|\\s*)?([A-Za-z0-9_-]+)(?:\\[\"([^\"]+)\"]|\\[([^]]+)]|\\(([^)]+)\\))?$",
  )

  private fun parseMermaid(source: String): MarkdownBlock.MermaidFence? {
    val lines = source.lines().map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("%%") }
    if (lines.isEmpty()) return null
    val nodes = LinkedHashMap<String, String>()
    val edges = ArrayList<MermaidEdge>()
    for (line in lines.drop(1)) {
      val clean = line.removeSuffix(";")
      val m = MERMAID_EDGE_REGEX.matchEntire(clean) ?: continue
      val fromId = m.groupValues[1]
      val fromLabel = listOf(m.groupValues[2], m.groupValues[3], m.groupValues[4]).firstOrNull { it.isNotEmpty() }
      val edgeLabel = m.groupValues[5].takeIf { it.isNotEmpty() }
      val toId = m.groupValues[6]
      val toLabel = listOf(m.groupValues[7], m.groupValues[8], m.groupValues[9]).firstOrNull { it.isNotEmpty() }
      nodes[fromId] = fromLabel ?: nodes[fromId] ?: fromId
      nodes[toId] = toLabel ?: nodes[toId] ?: toId
      edges.add(MermaidEdge(from = fromId, to = toId, label = edgeLabel))
    }
    if (nodes.isEmpty()) return null
    return MarkdownBlock.MermaidFence(
      source = source,
      nodes = nodes.map { (id, label) -> MermaidNode(id, label) },
      edges = edges,
    )
  }
}

/** Bounded parser for Codex assistant Markdown directives (`::browser-complete`, `::code-comment`, `:codex-file-citation`, `:codex-followup`). */
internal object CodexDirectives {
  private val BLOCK_PREFIX = Regex("^ {0,3}::(browser-complete|code-comment)(?=$|[ \\t\\[{])")
  private val POSITIVE_INT = Regex("^[1-9]\\d{0,7}$")
  private val PRIORITY = Regex("^p?([0-3])$", RegexOption.IGNORE_CASE)
  private val HAS_POSITION = Regex("(?:#L[1-9]\\d*|:[1-9]\\d*)$", RegexOption.IGNORE_CASE)
  private val PRIORITY_PREFIX = Regex("^\\[?P[0-3]]?\\b", RegexOption.IGNORE_CASE)

  data class InlineMatch(val end: Int, val display: String, val fileTarget: String? = null)

  private fun isAttrKeyChar(ch: Char, first: Boolean): Boolean =
    (ch in 'A'..'Z') || (ch in 'a'..'z') || ch == '_' || (!first && (ch in '0'..'9' || ch == '-'))

  private fun parseBracketLabel(text: String, start: Int): Pair<String, Int>? {
    if (start >= text.length || text[start] != '[') return null
    val limit = minOf(text.length, start + 514)
    val sb = StringBuilder()
    var i = start + 1
    while (i < limit) {
      val ch = text[i]
      if (ch == '\n' || ch == '\r' || ch == '[') return null
      if (ch == '\\' && i + 1 < limit) {
        val next = text[i + 1]
        if (next == '\n' || next == '\r') return null
        sb.append(next)
        i += 2
        continue
      }
      if (ch == ']') return sb.toString() to (i + 1)
      sb.append(ch)
      i++
    }
    return null
  }

  private fun parseAttributeBlock(text: String, start: Int): Pair<Map<String, String>, Int>? {
    if (start >= text.length || text[start] != '{') return null
    val limit = minOf(text.length, start + 4096)
    val attrs = LinkedHashMap<String, String>()
    var i = start + 1
    while (i < limit) {
      while (i < limit && (text[i] == ' ' || text[i] == '\t' || text[i] == ',')) i++
      if (i >= limit) return null
      val ch = text[i]
      if (ch == '}') return attrs to (i + 1)
      if (ch == '\n' || ch == '\r' || attrs.size >= 16) return null
      if (!isAttrKeyChar(ch, first = true)) return null
      val keyStart = i
      i++
      while (i < limit && i - keyStart < 32 && isAttrKeyChar(text[i], first = false)) i++
      val key = text.substring(keyStart, i)
      while (i < limit && (text[i] == ' ' || text[i] == '\t')) i++
      if (i >= limit) return null
      var value = ""
      if (text[i] == '=') {
        i++
        while (i < limit && (text[i] == ' ' || text[i] == '\t')) i++
        if (i >= limit) return null
        val quote = text[i]
        if (quote == '"' || quote == '\'') {
          i++
          val sb = StringBuilder()
          var closed = false
          while (i < limit) {
            val c = text[i]
            if (c == '\n' || c == '\r') return null
            if (c == '\\' && i + 1 < limit) {
              val esc = text[i + 1]
              if (esc == '\n' || esc == '\r') return null
              when (esc) {
                'n' -> sb.append('\n')
                't' -> sb.append('\t')
                'r' -> {}
                else -> sb.append(esc)
              }
              i += 2
              continue
            }
            if (c == quote) {
              i++
              closed = true
              break
            }
            sb.append(c)
            i++
          }
          if (!closed) return null
          value = sb.toString()
        } else {
          val valStart = i
          while (i < limit) {
            val c = text[i]
            if (c == ' ' || c == '\t' || c == ',' || c == '}') break
            if (c == '\n' || c == '\r' || c == '"' || c == '\'' || c == '{' || c == '<' || c == '>') return null
            i++
          }
          if (i == valStart) return null
          value = text.substring(valStart, i)
        }
        if (i < limit && text[i] != ' ' && text[i] != '\t' && text[i] != ',' && text[i] != '}') return null
      } else if (text[i] != ' ' && text[i] != '\t' && text[i] != ',' && text[i] != '}') {
        return null
      }
      attrs[key] = value
    }
    return null
  }

  private fun parseLineNum(raw: String?): Int? {
    val trimmed = raw?.trim() ?: return null
    if (!POSITIVE_INT.matches(trimmed)) return null
    val num = trimmed.toIntOrNull() ?: return null
    return if (num in 1..10_000_000) num else null
  }

  private fun formatTarget(path: String, start: Int?, end: Int?): String {
    val trimmed = path.trim()
    if (trimmed.isEmpty() || start == null || HAS_POSITION.containsMatchIn(trimmed)) return trimmed
    return if (end != null && end > start) "$trimmed#L$start-L$end" else "$trimmed#L$start"
  }

  fun parseBlock(line: String): String? {
    if (!line.contains("::")) return null
    val match = BLOCK_PREFIX.find(line) ?: return null
    val name = match.groupValues[1]
    var at = match.range.last + 1
    var label: String? = null
    if (at < line.length && line[at] == '[') {
      val parsed = parseBracketLabel(line, at) ?: return null
      label = parsed.first.trim().takeIf { it.isNotEmpty() }
      at = parsed.second
    }
    var attrs: Map<String, String>? = null
    if (at < line.length && line[at] == '{') {
      val parsed = parseAttributeBlock(line, at) ?: return null
      attrs = parsed.first
      at = parsed.second
    }
    if (line.substring(at).any { it != ' ' && it != '\t' }) return null

    if (name == "browser-complete") {
      return attrs?.get("title")?.trim()?.takeIf { it.isNotEmpty() } ?: label ?: "Browser step finished"
    }
    if (attrs == null) return null
    val title = attrs["title"]?.trim()?.takeIf { it.isNotEmpty() } ?: label
    val body = attrs["body"]?.trim()?.takeIf { it.isNotEmpty() }
    if (title == null && body == null) return null
    val headParts = ArrayList<String>()
    val priority = attrs["priority"]?.trim()?.let { PRIORITY.matchEntire(it)?.groupValues?.get(1) }
    if (priority != null && (title == null || !PRIORITY_PREFIX.containsMatchIn(title))) {
      headParts.add("[P$priority]")
    }
    if (title != null) headParts.add(title)
    val file = (attrs["file"] ?: attrs["path"])?.trim()?.takeIf { it.isNotEmpty() }
    val start = parseLineNum(attrs["start"] ?: attrs["line"])
    val rawEnd = parseLineNum(attrs["end"])
    val end = if (start != null && rawEnd != null && rawEnd >= start) rawEnd else null
    val location = file?.let { formatTarget(it, start, end) }
    val head = headParts.joinToString(" ")
    val joined = listOfNotNull(head.takeIf { it.isNotEmpty() }, body).joinToString(" — ")
    return when {
      location != null && joined.isNotEmpty() -> "$joined ($location)"
      joined.isNotEmpty() -> joined
      else -> location
    }
  }

  fun parseInlineAt(text: String, start: Int): InlineMatch? {
    if (start >= text.length || text[start] != ':') return null
    if (start > 0) {
      val prev = text[start - 1]
      if (prev in 'A'..'Z' || prev in 'a'..'z' || prev in '0'..'9' || prev == '_' || prev == ':' || prev == '-') return null
    }
    var at = start + 1
    if (at < text.length && text[at] == ':') at++
    if (at < text.length && text[at] == ':') return null
    val isCitation = text.startsWith("codex-file-citation", at)
    val isFollowup = !isCitation && text.startsWith("codex-followup", at)
    if (!isCitation && !isFollowup) return null
    at += if (isCitation) 19 else 14
    if (at >= text.length || (text[at] != '[' && text[at] != '{')) return null
    var label: String? = null
    if (text[at] == '[') {
      val parsed = parseBracketLabel(text, at) ?: return null
      label = parsed.first.trim().takeIf { it.isNotEmpty() }
      at = parsed.second
    }
    var attrs: Map<String, String>? = null
    if (at < text.length && text[at] == '{') {
      val parsed = parseAttributeBlock(text, at) ?: return null
      attrs = parsed.first
      at = parsed.second
    }
    if (isCitation) {
      val map = attrs ?: return null
      val path = (map["path"] ?: map["file"])?.trim()?.takeIf { it.isNotEmpty() } ?: return null
      val lineStart = parseLineNum(map["start"] ?: map["line"])
      val rawEnd = parseLineNum(map["end"])
      val lineEnd = if (lineStart != null && rawEnd != null && rawEnd >= lineStart) rawEnd else null
      val target = formatTarget(path, lineStart, lineEnd)
      return InlineMatch(end = at, display = label ?: target, fileTarget = target)
    }
    val prompt = attrs?.get("prompt")?.trim()?.takeIf { it.isNotEmpty() }
    val display = label ?: prompt ?: return null
    return InlineMatch(end = at, display = display)
  }
}
