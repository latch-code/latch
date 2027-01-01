package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/**
 * Lock-free RFC-3339 / ISO-8601 timestamp parser & relative display formatter (`FastTime` matching iOS `PhoneTime`).
 * Uses Howard Hinnant's civil-from-days integer arithmetic so snapshot projection never contends on `DateTimeFormatter`.
 */
object FastTime {
  fun parseIsoEpochMs(raw: String?): Long? {
    if (raw == null || raw.length < 19) return null
    fun two(idx: Int): Int? {
      val a = raw[idx] - '0'
      val b = raw[idx + 1] - '0'
      return if (a in 0..9 && b in 0..9) a * 10 + b else null
    }
    val year = ((raw[0] - '0') * 1000) + ((raw[1] - '0') * 100) + ((raw[2] - '0') * 10) + (raw[3] - '0')
    if (year !in 1970..2200 || raw[4] != '-' || raw[7] != '-' || (raw[10] != 'T' && raw[10] != ' ')) return null
    val month = two(5) ?: return null
    val day = two(8) ?: return null
    val hour = two(11) ?: return null
    val minute = two(14) ?: return null
    val second = two(17) ?: return null
    if (raw[13] != ':' || raw[16] != ':') return null
    if (month !in 1..12 || day !in 1..31 || hour !in 0..23 || minute !in 0..59 || second !in 0..60) return null

    var pos = 19
    var millis = 0L
    if (pos < raw.length && raw[pos] == '.') {
      pos++
      var factor = 100L
      while (pos < raw.length && raw[pos] in '0'..'9') {
        if (factor >= 1L) {
          millis += (raw[pos] - '0') * factor
          factor /= 10L
        }
        pos++
      }
    }

    var offsetSec = 0L
    if (pos < raw.length) {
      when (val tz = raw[pos]) {
        'Z', 'z' -> pos++
        '+', '-' -> {
          if (pos + 5 > raw.length) return null
          val tzh = two(pos + 1) ?: return null
          val tzMinIdx = if (pos + 3 < raw.length && raw[pos + 3] == ':') pos + 4 else pos + 3
          if (tzMinIdx + 2 > raw.length) return null
          val tzm = two(tzMinIdx) ?: return null
          val absSec = tzh * 3600L + tzm * 60L
          offsetSec = if (tz == '+') absSec else -absSec
        }
        else -> return null
      }
    }

    val days = daysFromCivil(year, month, day)
    val epochSec = days * 86_400L + hour * 3600L + minute * 60L + minOf(second, 59) - offsetSec
    return epochSec * 1000L + millis
  }

  private fun daysFromCivil(yRaw: Int, m: Int, d: Int): Long {
    val y = (if (m <= 2) yRaw - 1 else yRaw).toLong()
    val era = if (y >= 0) y / 400L else (y - 399L) / 400L
    val yoe = y - era * 400L
    val doy = (153L * (if (m > 2) m - 3 else m + 9) + 2L) / 5L + d - 1L
    val doe = yoe * 365L + yoe / 4L - yoe / 100L + doy
    return era * 146_097L + doe - 719_468L
  }

  fun relativeLabel(iso: String?, nowMs: Long = System.currentTimeMillis(), isZh: Boolean = true): String {
    val ts = parseIsoEpochMs(iso) ?: return ""
    val diffSec = ((nowMs - ts) / 1000L).coerceAtLeast(0L)
    return when {
      diffSec < 45L -> if (isZh) "刚刚" else "now"
      diffSec < 3600L -> if (isZh) "${diffSec / 60L} 分钟前" else "${diffSec / 60L}m"
      diffSec < 86_400L -> if (isZh) "${diffSec / 3600L} 小时前" else "${diffSec / 3600L}h"
      diffSec < 172_800L -> if (isZh) "昨天" else "Yesterday"
      diffSec < 604_800L -> if (isZh) "${diffSec / 86_400L} 天前" else "${diffSec / 86_400L}d"
      else -> iso?.take(10)?.substring(5)?.replace('-', '/') ?: ""
    }
  }
}

/**
 * 14 semantic syntax token roles matching `PhoneTheme.Syntax` (`PhoneTheme.swift`) and `--syn-*` (`tokens.css`).
 */
enum class SyntaxRole {
  PLAIN,
  COMMENT,
  KEYWORD,
  STRING,
  NUMBER,
  FUNCTION,
  TYPE,
  PROPERTY,
  VARIABLE,
  CONSTANT,
  OPERATOR,
  FLAG,
  PATH,
  ATTRIBUTE,
  DIFF_ADD,
  DIFF_REMOVE,
}

data class SyntaxSpan(
  val start: Int,
  val end: Int,
  val role: SyntaxRole,
  val bold: Boolean = false,
)

/**
 * 7 terminal ANSI SGR colors matching `PhoneTheme.Ansi` (`PhoneTheme.swift`) and `--ansi-*` (`tokens.css`).
 */
enum class AnsiColorKind {
  RED,
  GREEN,
  YELLOW,
  BLUE,
  MAGENTA,
  CYAN,
  GREY,
}

data class AnsiSegment(
  val text: String,
  val color: AnsiColorKind? = null,
  val bold: Boolean = false,
  val dim: Boolean = false,
)

/** Simple thread-safe bounded LRU cache (`LinkedHashMap` in access-order) for off-main-thread memoization. */
internal class BoundedLruCache<K, V>(private val maxEntries: Int) {
  private val map = object : LinkedHashMap<K, V>(minOf(maxEntries, 64), 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<K, V>?): Boolean = size > maxEntries
  }

  @Synchronized
  fun get(key: K): V? = map[key]

  @Synchronized
  fun put(key: K, value: V) {
    map[key] = value
  }

  @Synchronized
  fun clear() {
    map.clear()
  }
}

/**
 * Multi-language syntax and shell tokenizer matching iOS `CodeHighlight.swift` & Web `ShellLine`,
 * backed by a 256-entry thread-safe LRU cache so scrolling and streaming never re-scan settled code blocks.
 */
object SyntaxHighlighter {
  private data class CacheKey(val lang: String, val length: Int, val hash: Int, val sample: String)
  private val cache = BoundedLruCache<CacheKey, List<SyntaxSpan>>(256)

  private data class Family(
    val lineComments: List<String> = emptyList(),
    val blockComments: List<Pair<String, String>> = emptyList(),
    val quotes: Set<Char> = setOf('"', '\''),
    val keywords: Set<String> = emptySet(),
    val calls: Boolean = true,
    val caseless: Boolean = false,
    val types: Boolean = false,
    val attributes: Boolean = false,
    val jsonKeys: Boolean = false,
    val kvKeys: Boolean = false,
  )

  private val C_LIKE_KEYWORDS = setOf(
    "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return", "func", "function",
    "let", "var", "const", "class", "struct", "enum", "interface", "type", "extends", "implements", "import", "export",
    "from", "as", "new", "this", "self", "super", "try", "catch", "finally", "throw", "throws", "async", "await",
    "public", "private", "protected", "static", "final", "void", "true", "false", "null", "nil", "undefined", "in",
    "of", "is", "guard", "defer", "where", "extension", "protocol", "package", "go", "fn", "impl", "mut", "pub", "use",
    "mod", "match", "trait", "yield", "typeof", "instanceof", "int", "string", "bool", "float", "double", "char", "long",
    "override", "init", "deinit", "inout", "some", "any", "readonly", "namespace", "declare", "module", "require",
    "lazy", "weak", "unsafe", "chan", "select", "range", "map", "val", "fun", "suspend", "companion", "by",
    "object", "when", "data", "sealed", "open", "internal", "abstract", "virtual", "using", "include", "define",
    "auto", "constexpr", "template", "typename", "actor", "nonisolated", "isolated", "keyof", "infer", "satisfies", "never", "unknown",
  )

  private val SCRIPT_KEYWORDS = setOf(
    "if", "elif", "else", "fi", "then", "for", "while", "do", "done", "case", "esac", "in", "def", "class", "return",
    "import", "from", "as", "with", "try", "except", "finally", "raise", "lambda", "yield", "pass", "break", "continue",
    "and", "or", "not", "is", "None", "True", "False", "global", "nonlocal", "async", "await", "function", "local",
    "export", "echo", "end", "module", "require", "unless", "until", "begin", "rescue", "ensure", "nil", "true", "false", "self",
  )

  private val QUERY_KEYWORDS = setOf(
    "select", "from", "where", "and", "or", "not", "insert", "into", "values", "update", "set", "delete", "create",
    "table", "drop", "alter", "index", "join", "left", "right", "inner", "outer", "on", "group", "by", "order", "limit",
    "as", "distinct", "having", "union", "null", "is", "in", "like", "primary", "key", "references", "default",
  )

  private val SHELL_LANGS = setOf("sh", "bash", "zsh", "shell", "console", "fish", "terminal", "cmd")

  private fun familyOf(language: String): Family? = when (language) {
    "swift", "js", "javascript", "jsx", "mjs", "cjs", "ts", "typescript", "tsx", "java", "kotlin", "kt", "kts",
    "go", "golang", "rust", "rs", "c", "h", "cpp", "c++", "cc", "cxx", "hpp", "cs", "csharp", "objc", "objective-c",
    "m", "php", "dart", "scala", "groovy", "gradle", "zig", "proto" ->
      Family(lineComments = listOf("//"), blockComments = listOf("/*" to "*/"), quotes = setOf('"', '\'', '`'), keywords = C_LIKE_KEYWORDS, types = true, attributes = true)
    "python", "py", "ruby", "rb", "perl", "pl", "r", "elixir", "ex", "nim", "cmake", "powershell", "ps1" ->
      Family(lineComments = listOf("#"), quotes = setOf('"', '\''), keywords = SCRIPT_KEYWORDS, types = true, attributes = true)
    "yaml", "yml", "toml", "ini", "conf", "env", "properties", "dockerfile", "docker", "makefile", "make", "nginx" ->
      Family(
        lineComments = listOf("#"),
        quotes = setOf('"', '\''),
        keywords = setOf("true", "false", "null", "yes", "no", "FROM", "RUN", "COPY", "ADD", "ENV", "WORKDIR", "CMD", "ENTRYPOINT", "EXPOSE"),
        calls = false,
        kvKeys = true,
      )
    "sql", "lua", "haskell", "hs", "elm", "ada" ->
      Family(lineComments = listOf("--"), blockComments = listOf("/*" to "*/", "{-" to "-}"), quotes = setOf('"', '\''), keywords = QUERY_KEYWORDS, caseless = true)
    "json", "jsonc", "json5" ->
      Family(lineComments = listOf("//"), blockComments = listOf("/*" to "*/"), quotes = setOf('"'), keywords = setOf("true", "false", "null"), calls = false, jsonKeys = true)
    "css", "scss", "sass", "less" ->
      Family(lineComments = listOf("//"), blockComments = listOf("/*" to "*/"), quotes = setOf('"', '\''), keywords = setOf("important", "media", "import", "keyframes", "from", "to", "layer", "supports"), calls = false, attributes = true, kvKeys = true)
    "html", "xml", "svg", "vue", "svelte", "xhtml", "plist" ->
      Family(blockComments = listOf("<!--" to "-->"), quotes = setOf('"', '\''), calls = false)
    else -> null
  }

  fun clearCache() = cache.clear()

  fun tokenize(code: String, language: String?, cacheable: Boolean = true): List<SyntaxSpan> {
    if (code.isEmpty()) return emptyList()
    if (code.length > 96_000) return listOf(SyntaxSpan(0, code.length, SyntaxRole.PLAIN))
    val lang = language.orEmpty().trim().lowercase(Locale.ROOT)
    val key = if (cacheable && code.length <= 65_536) {
      CacheKey(lang, code.length, code.hashCode(), code.take(32) + code.takeLast(16))
    } else null
    if (key != null) {
      cache.get(key)?.let { return it }
    }

    val spans = when {
      lang in setOf("diff", "patch") -> scanDiff(code)
      lang in SHELL_LANGS -> tokenizeShell(code, boldProgram = true)
      lang in setOf("md", "markdown") -> scanMarkdownSource(code)
      else -> {
        val fam = familyOf(lang) ?: familyOf("kt")!!
        scanFamily(code, fam, xmlMode = lang in setOf("html", "xml", "svg", "vue", "svelte", "xhtml", "plist"))
      }
    }
    if (key != null) cache.put(key, spans)
    return spans
  }

  fun tokenizeShell(command: String, boldProgram: Boolean = true): List<SyntaxSpan> {
    if (command.isEmpty()) return emptyList()
    val key = CacheKey(if (boldProgram) "__shell_b" else "__shell", command.length, command.hashCode(), command.take(40))
    cache.get(key)?.let { return it }

    val spans = ArrayList<SyntaxSpan>()
    var i = 0
    var expectCommand = true
    val n = command.length
    while (i < n) {
      val ch = command[i]
      if (ch.isWhitespace()) {
        if (ch == '\n') expectCommand = true
        i++
        continue
      }
      if (ch == '#' && (i == 0 || command[i - 1].isWhitespace())) {
        val end = command.indexOf('\n', i).let { if (it < 0) n else it }
        spans.add(SyntaxSpan(i, end, SyntaxRole.COMMENT))
        i = end
        continue
      }
      if (ch == '|' || ch == ';' || ch == '&' || ch == '>' || ch == '<') {
        var end = i + 1
        while (end < n && command[end] in "|;&><") end++
        spans.add(SyntaxSpan(i, end, SyntaxRole.OPERATOR))
        if (ch in "|;&") expectCommand = true
        i = end
        continue
      }
      if (ch == '\'' || ch == '"') {
        var end = i + 1
        while (end < n) {
          if (command[end] == '\\' && ch == '"') {
            end += 2
            continue
          }
          if (command[end] == ch) {
            end++
            break
          }
          end++
        }
        spans.add(SyntaxSpan(i, end.coerceAtMost(n), SyntaxRole.STRING))
        expectCommand = false
        i = end.coerceAtMost(n)
        continue
      }
      var end = i
      while (end < n && !command[end].isWhitespace() && command[end] !in "|;&><'\"") end++
      val word = command.substring(i, end)
      val role: SyntaxRole
      var isBold = false
      when {
        word.startsWith("$") -> role = SyntaxRole.VARIABLE
        expectCommand && word.contains('=') && !word.startsWith('-') -> {
          val eq = word.indexOf('=')
          spans.add(SyntaxSpan(i, i + eq, SyntaxRole.VARIABLE))
          spans.add(SyntaxSpan(i + eq, i + eq + 1, SyntaxRole.OPERATOR))
          if (eq + 1 < word.length) spans.add(SyntaxSpan(i + eq + 1, end, SyntaxRole.STRING))
          i = end
          continue
        }
        expectCommand -> {
          role = SyntaxRole.FUNCTION
          isBold = boldProgram
          expectCommand = word in setOf("sudo", "env", "time", "nohup", "command")
        }
        word.startsWith("-") -> role = SyntaxRole.FLAG
        word.contains('/') || word.startsWith("~") || word.startsWith("./") -> role = SyntaxRole.PATH
        else -> role = SyntaxRole.PLAIN
      }
      spans.add(SyntaxSpan(i, end, role, bold = isBold))
      i = end
    }
    cache.put(key, spans)
    return spans
  }

  private fun scanFamily(code: String, family: Family, xmlMode: Boolean): List<SyntaxSpan> {
    val spans = ArrayList<SyntaxSpan>()
    val len = code.length
    var index = 0
    fun isWord(c: Char): Boolean = c.isLetterOrDigit() || c == '_' || c == '$'

    outer@ while (index < len) {
      for (token in family.lineComments) {
        if (code.startsWith(token, index)) {
          if (token == "#" && index > 0 && isWord(code[index - 1])) continue
          val stop = code.indexOf('\n', index + token.length).let { if (it < 0) len else it }
          spans.add(SyntaxSpan(index, stop, SyntaxRole.COMMENT))
          index = stop
          continue@outer
        }
      }
      for ((open, close) in family.blockComments) {
        if (code.startsWith(open, index)) {
          val closeIdx = code.indexOf(close, index + open.length)
          val stop = if (closeIdx >= 0) closeIdx + close.length else len
          spans.add(SyntaxSpan(index, stop, SyntaxRole.COMMENT))
          index = stop
          continue@outer
        }
      }
      val ch = code[index]
      if (family.attributes && (ch == '@' || (ch == '#' && (index == 0 || code[index - 1] == '\n' || code[index - 1] == ' ')))) {
        var cur = index + 1
        while (cur < len && (isWord(code[cur]) || code[cur] == '-')) cur++
        if (cur > index + 1) {
          spans.add(SyntaxSpan(index, cur, SyntaxRole.ATTRIBUTE))
          index = cur
          continue
        }
      }
      if (ch in family.quotes) {
        var cur = index + 1
        while (cur < len) {
          val next = code[cur]
          if (next == '\\') {
            cur += 2
            continue
          }
          if (next == ch) {
            cur++
            break
          }
          if (next == '\n' && ch != '`') break
          cur++
        }
        val stop = cur.coerceAtMost(len)
        var role = SyntaxRole.STRING
        if (family.jsonKeys) {
          var look = stop
          while (look < len && (code[look] == ' ' || code[look] == '\t')) look++
          if (look < len && code[look] == ':') role = SyntaxRole.PROPERTY
        }
        spans.add(SyntaxSpan(index, stop, role))
        index = stop
        continue
      }
      if (ch.isDigit() && (index == 0 || !isWord(code[index - 1]))) {
        var cur = index + 1
        while (cur < len && (isWord(code[cur]) || code[cur] == '.')) cur++
        spans.add(SyntaxSpan(index, cur, SyntaxRole.NUMBER))
        index = cur
        continue
      }
      if (isWord(ch)) {
        var cur = index + 1
        while (cur < len && (isWord(code[cur]) || (family.kvKeys && code[cur] == '-'))) cur++
        if (family.kvKeys) {
          var look = cur
          while (look < len && (code[look] == ' ' || code[look] == '\t')) look++
          if (look < len && (code[look] == ':' || code[look] == '=')) {
            spans.add(SyntaxSpan(index, cur, SyntaxRole.PROPERTY))
            index = cur
            continue
          }
        }
        val word = code.substring(index, cur)
        val checkWord = if (family.caseless) word.lowercase(Locale.ROOT) else word
        when {
          checkWord in family.keywords -> spans.add(SyntaxSpan(index, cur, SyntaxRole.KEYWORD, bold = true))
          family.calls && cur < len && code[cur] == '(' -> spans.add(SyntaxSpan(index, cur, SyntaxRole.FUNCTION))
          family.types && ch in 'A'..'Z' && cur - index > 1 && word.any { it in 'a'..'z' } ->
            spans.add(SyntaxSpan(index, cur, SyntaxRole.TYPE))
          word.length > 2 && word.all { it in 'A'..'Z' || it in '0'..'9' || it == '_' } ->
            spans.add(SyntaxSpan(index, cur, SyntaxRole.CONSTANT))
        }
        index = cur
        continue
      }
      if (xmlMode && ch == '<') {
        var cur = index + 1
        if (cur < len && code[cur] == '/') cur++
        val start = cur
        while (cur < len && (isWord(code[cur]) || code[cur] == '-')) cur++
        if (cur > start) spans.add(SyntaxSpan(start, cur, SyntaxRole.KEYWORD))
        index = maxOf(cur, index + 1)
        continue
      }
      index++
    }
    return spans
  }

  private fun scanMarkdownSource(code: String): List<SyntaxSpan> {
    val spans = ArrayList<SyntaxSpan>()
    var loc = 0
    for (line in code.split('\n')) {
      val len = line.length
      val trimmed = line.trim()
      when {
        trimmed.startsWith("#") -> spans.add(SyntaxSpan(loc, loc + len, SyntaxRole.KEYWORD, bold = true))
        trimmed.startsWith("```") || trimmed.startsWith("~~~") || trimmed.startsWith(">") ->
          spans.add(SyntaxSpan(loc, loc + len, SyntaxRole.COMMENT))
        trimmed.startsWith("- ") || trimmed.startsWith("* ") ->
          spans.add(SyntaxSpan(loc, loc + minOf(2, len), SyntaxRole.FUNCTION))
      }
      loc += len + 1
    }
    return spans
  }

  private fun scanDiff(code: String): List<SyntaxSpan> {
    val spans = ArrayList<SyntaxSpan>()
    var loc = 0
    for (line in code.split('\n')) {
      val len = line.length
      when {
        line.startsWith("+") && !line.startsWith("+++") -> spans.add(SyntaxSpan(loc, loc + len, SyntaxRole.DIFF_ADD))
        line.startsWith("-") && !line.startsWith("---") -> spans.add(SyntaxSpan(loc, loc + len, SyntaxRole.DIFF_REMOVE))
        line.startsWith("@@") -> spans.add(SyntaxSpan(loc, loc + len, SyntaxRole.FUNCTION))
        line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---") ->
          spans.add(SyntaxSpan(loc, loc + len, SyntaxRole.COMMENT))
      }
      loc += len + 1
    }
    return spans
  }
}

/**
 * Terminal ANSI SGR escape sequence parser (`\u001B[...m` + CSI stripping) matching Web `AnsiText` and iOS `PhoneAnsi`.
 */
object AnsiParser {
  private val cache = BoundedLruCache<Int, List<AnsiSegment>>(256)
  private val CSI_REGEX = Regex("\u001B\\[([0-9;]*)([A-Za-z])")

  fun parse(raw: String): List<AnsiSegment> {
    if (raw.isEmpty()) return emptyList()
    if (!raw.contains('\u001B')) return listOf(AnsiSegment(SecurityText.escapeSecurityText(raw)))
    val cacheKey = 31 * raw.hashCode() + raw.length
    if (raw.length <= 16_384) {
      cache.get(cacheKey)?.let { return it }
    }

    val out = ArrayList<AnsiSegment>()
    var curColor: AnsiColorKind? = null
    var bold = false
    var dim = false
    var lastEnd = 0

    for (match in CSI_REGEX.findAll(raw)) {
      if (match.range.first > lastEnd) {
        val slice = SecurityText.escapeSecurityText(raw.substring(lastEnd, match.range.first))
        if (slice.isNotEmpty()) out.add(AnsiSegment(slice, curColor, bold, dim))
      }
      lastEnd = match.range.last + 1
      if (match.groupValues[2] == "m") {
        val codes = match.groupValues[1].split(';').map { it.toIntOrNull() ?: 0 }
        for (c in codes) {
          when (c) {
            0 -> {
              curColor = null
              bold = false
              dim = false
            }
            1 -> bold = true
            2 -> dim = true
            22 -> {
              bold = false
              dim = false
            }
            39 -> curColor = null
            30, 90 -> curColor = AnsiColorKind.GREY
            31, 91 -> curColor = AnsiColorKind.RED
            32, 92 -> curColor = AnsiColorKind.GREEN
            33, 93 -> curColor = AnsiColorKind.YELLOW
            34, 94 -> curColor = AnsiColorKind.BLUE
            35, 95 -> curColor = AnsiColorKind.MAGENTA
            36, 96 -> curColor = AnsiColorKind.CYAN
            37, 97 -> curColor = null
          }
        }
      }
    }
    if (lastEnd < raw.length) {
      val tail = SecurityText.escapeSecurityText(raw.substring(lastEnd))
      if (tail.isNotEmpty()) out.add(AnsiSegment(tail, curColor, bold, dim))
    }
    if (raw.length <= 16_384) cache.put(cacheKey, out)
    return out
  }

  fun stripAnsi(raw: String): String =
    if (!raw.contains('\u001B')) raw else CSI_REGEX.replace(raw, "")
}

/**
 * Pre-parsed inline Markdown runs so UI thread composition never scans backticks, `**bold**`, `*italic*`, or `[links](url)`.
 */
sealed interface InlineRun {
  data class Plain(val text: String) : InlineRun
  data class Bold(val text: String) : InlineRun
  data class Italic(val text: String) : InlineRun
  data class Code(val text: String, val fileCandidate: String? = null) : InlineRun
  data class Link(val label: String, val target: String) : InlineRun
}

/**
 * Pre-computed rich Markdown blocks with stable content hash keys, pre-tokenized syntax spans, and layered Mermaid DAGs.
 */
sealed interface RichBlock {
  val stableKey: String

  data class Heading(override val stableKey: String, val level: Int, val runs: List<InlineRun>, val rawText: String) : RichBlock
  data class Paragraph(override val stableKey: String, val runs: List<InlineRun>, val rawText: String) : RichBlock
  data class Quote(override val stableKey: String, val runs: List<InlineRun>, val rawText: String) : RichBlock
  data class BulletList(override val stableKey: String, val items: List<RichListItem>) : RichBlock
  data class OrderedList(override val stableKey: String, val start: Int, val items: List<RichListItem>) : RichBlock
  data class CodeFence(
    override val stableKey: String,
    val language: String,
    val code: String,
    val closed: Boolean,
    val lineCount: Int,
    val previewCode: String,
    val previewSpans: List<SyntaxSpan>,
    val fullSpans: List<SyntaxSpan>?,
  ) : RichBlock
  data class MermaidDiagram(
    override val stableKey: String,
    val kind: String, // "flowchart" | "sequence" | "state"
    val horizontal: Boolean,
    val source: String,
    val ranks: List<List<MermaidNode>>,
    val edges: List<MermaidEdge>,
  ) : RichBlock
  data class Table(
    override val stableKey: String,
    val headers: List<List<InlineRun>>,
    val rows: List<List<List<InlineRun>>>,
  ) : RichBlock
  /**
   * Inline Generative UI fence (`latch-ui` / `latch-widget`). Its `stableKey` stays invariant across streaming chunks
   * so Compose preserves user slider/tab/filter state (`dirtyKeys`) while tokens arrive.
   */
  data class GenerativeUi(
    override val stableKey: String,
    val language: String,
    val source: String,
    val closed: Boolean,
  ) : RichBlock
}

data class RichListItem(
  val runs: List<InlineRun>,
  val rawText: String,
  val indent: Int = 0,
  val checked: Boolean? = null,
)

object RichMarkdownEngine {
  private val settledCache = BoundedLruCache<String, List<RichBlock>>(256)
  private val TYPED_FENCE = Regex("^(`{3,})[^`]*$")
  private val FILE_PATH_CANDIDATE = Regex("^(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+(?:#L\\d+(?:-L?\\d+)?)?$|^[A-Za-z0-9._-]+\\.(?:kt|kts|swift|ts|tsx|js|jsx|json|md|py|go|rs|toml|yaml|yml|css|html|sh|xml|sql|gradle)$")

  fun clearCache() = settledCache.clear()

  fun codeFileCandidate(codeText: String): String? {
    val trimmed = codeText.trim()
    if (trimmed.length !in 3..180 || trimmed.contains(' ') || trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      return null
    }
    val withoutAnchor = trimmed.substringBefore("#L").substringBefore(":")
    return if (FILE_PATH_CANDIDATE.matches(trimmed) && withoutAnchor.isNotEmpty()) withoutAnchor else null
  }

  fun parseInline(text: String): List<InlineRun> {
    if (text.isEmpty()) return emptyList()
    if (!text.contains('`') && !text.contains('*') && !text.contains('[') && !text.contains(":codex-")) {
      return listOf(InlineRun.Plain(text))
    }
    val runs = ArrayList<InlineRun>()
    val plainBuf = StringBuilder()
    fun flushPlain() {
      if (plainBuf.isNotEmpty()) {
        runs.add(InlineRun.Plain(plainBuf.toString()))
        plainBuf.setLength(0)
      }
    }

    var i = 0
    val n = text.length
    while (i < n) {
      val ch = text[i]
      if (ch == '`') {
        val end = text.indexOf('`', i + 1)
        if (end > i + 1) {
          flushPlain()
          val code = text.substring(i + 1, end)
          runs.add(InlineRun.Code(code, codeFileCandidate(code)))
          i = end + 1
          continue
        }
      }
      if (ch == '*' && i + 1 < n && text[i + 1] == '*') {
        val end = text.indexOf("**", i + 2)
        if (end > i + 2) {
          flushPlain()
          runs.add(InlineRun.Bold(text.substring(i + 2, end)))
          i = end + 2
          continue
        }
      }
      if (ch == '*' && (i == 0 || text[i - 1] != '*') && i + 1 < n && text[i + 1] != ' ') {
        val end = text.indexOf('*', i + 1)
        if (end > i + 1 && !text.substring(i + 1, end).contains('\n')) {
          flushPlain()
          runs.add(InlineRun.Italic(text.substring(i + 1, end)))
          i = end + 1
          continue
        }
      }
      if (ch == '[') {
        val closeBracket = text.indexOf(']', i + 1)
        if (closeBracket > i + 1 && closeBracket + 1 < n && text[closeBracket + 1] == '(') {
          val closeParen = text.indexOf(')', closeBracket + 2)
          if (closeParen > closeBracket + 2) {
            flushPlain()
            val label = text.substring(i + 1, closeBracket)
            val target = text.substring(closeBracket + 2, closeParen)
            runs.add(InlineRun.Link(label, target))
            i = closeParen + 1
            continue
          }
        }
      }
      if (ch == ':' && text.contains(":codex-")) {
        val directive = CodexDirectives.parseInlineAt(text, i)
        if (directive != null) {
          flushPlain()
          val candidate = directive.fileTarget?.let(::codeFileCandidate)
          if (candidate != null) {
            runs.add(InlineRun.Code(directive.display, candidate))
          } else {
            runs.add(InlineRun.Plain(directive.display))
          }
          i = directive.end
          continue
        }
      }
      plainBuf.append(ch)
      i++
    }
    flushPlain()
    return runs
  }

  /** Memoized parse for settled turns (safe to pre-warm on `Dispatchers.Default` and read in O(1) on Main). */
  fun parseSettled(markdown: String, turnId: String = ""): List<RichBlock> {
    if (markdown.isEmpty()) return emptyList()
    val cacheKey = "$turnId:${markdown.length}:${markdown.hashCode()}"
    settledCache.get(cacheKey)?.let { return it }
    val built = parseGrowing(markdown, turnId)
    if (markdown.length <= 65_536) {
      settledCache.put(cacheKey, built)
    }
    return built
  }

  /**
   * A reply still being written. No version of it is kept. Its blocks equal those of [parseSettled], so what is
   * complete stays on screen untouched when the reply ends.
   */
  fun parseGrowing(markdown: String, turnId: String = ""): List<RichBlock> =
    buildRichBlocks(MarkdownParser.parseFull(markdown), keyPrefix = turnId.ifEmpty { "blk" }, cacheSyntax = true)

  /**
   * What a person typed: only complete code blocks are laid out, the rest stays as typed. As in the web's `fencedParts`,
   * a line of at least three backticks opens a block and only a line of at least as many closes it.
   */
  fun parseTyped(text: String, id: String): List<RichBlock> {
    val lines = text.split('\n')
    val out = ArrayList<RichBlock>()
    fun prose(from: Int, to: Int) {
      val part = lines.subList(from, to).joinToString("\n").removePrefix("\n").removeSuffix("\n")
      if (part.isNotBlank()) out.add(RichBlock.Paragraph("$id:p:${out.size}:${part.hashCode()}", listOf(InlineRun.Plain(part)), part))
    }
    var prose = 0
    var at = 0
    // No fence this wide is closed any more, so later ones are not searched for again.
    var unclosed = Int.MAX_VALUE
    while (at < lines.size) {
      val fence = TYPED_FENCE.matchEntire(lines[at])?.groupValues?.get(1)?.length
      if (fence == null || fence >= unclosed) {
        at++
        continue
      }
      val end = (at + 1 until lines.size).firstOrNull { line ->
        val run = lines[line].trimEnd()
        run.length >= fence && run.all { it == '`' }
      }
      if (end == null) {
        unclosed = fence
        continue
      }
      prose(prose, at)
      val language = lines[at].substring(fence).trim()
      out.add(codeFence(id, out.size, MarkdownBlock.CodeFence(language, lines.subList(at + 1, end).joinToString("\n"), closed = true), cacheSyntax = true))
      prose = end + 1
      at = prose
    }
    if (out.isEmpty()) return listOf(RichBlock.Paragraph("$id:p:0:${text.hashCode()}", listOf(InlineRun.Plain(text)), text))
    prose(prose, lines.size)
    return out
  }

  private fun codeFence(keyPrefix: String, idx: Int, block: MarkdownBlock.CodeFence, cacheSyntax: Boolean): RichBlock.CodeFence {
    val lines = block.code.split('\n')
    val preview = if (lines.size > 18) lines.take(18).joinToString("\n") else block.code
    val shouldCache = cacheSyntax && block.closed
    val previewSpans = SyntaxHighlighter.tokenize(preview, block.language, cacheable = shouldCache)
    val fullSpans = if (lines.size <= 18) previewSpans else if (shouldCache && block.code.length <= 24_000) {
      SyntaxHighlighter.tokenize(block.code, block.language, cacheable = true)
    } else null
    return RichBlock.CodeFence(
      stableKey = "$keyPrefix:code:$idx:${block.language}:${block.closed}:${block.code.hashCode()}",
      language = block.language,
      code = block.code,
      closed = block.closed,
      lineCount = lines.size,
      previewCode = preview,
      previewSpans = previewSpans,
      fullSpans = fullSpans,
    )
  }

  internal fun buildRichBlocks(
    rawBlocks: List<MarkdownBlock>,
    keyPrefix: String,
    cacheSyntax: Boolean,
    startIndex: Int = 0,
  ): List<RichBlock> = rawBlocks.mapIndexed { offset, block ->
    val idx = startIndex + offset
    when (block) {
      is MarkdownBlock.Heading ->
        RichBlock.Heading("$keyPrefix:h:$idx:${block.text.hashCode()}", block.level, parseInline(block.text), block.text)
      is MarkdownBlock.Paragraph ->
        RichBlock.Paragraph("$keyPrefix:p:$idx:${block.text.hashCode()}", parseInline(block.text), block.text)
      is MarkdownBlock.Quote ->
        RichBlock.Quote("$keyPrefix:q:$idx:${block.text.hashCode()}", parseInline(block.text), block.text)
      is MarkdownBlock.BulletList ->
        RichBlock.BulletList(
          "$keyPrefix:ul:$idx:${block.items.hashCode()}",
          block.items.map { RichListItem(parseInline(it.text), it.text, it.indent, it.checked) },
        )
      is MarkdownBlock.OrderedList ->
        RichBlock.OrderedList(
          "$keyPrefix:ol:$idx:${block.items.hashCode()}",
          block.start,
          block.items.map { RichListItem(parseInline(it.text), it.text, it.indent, it.checked) },
        )
      is MarkdownBlock.CodeFence -> {
        if (LatchUiParser.isFenceLanguage(block.language)) {
          RichBlock.GenerativeUi(
            stableKey = "$keyPrefix:genui:$idx:${block.language.trim().lowercase()}",
            language = block.language.trim().lowercase(),
            source = block.code,
            closed = block.closed,
          )
        } else {
          codeFence(keyPrefix, idx, block, cacheSyntax)
        }
      }
      is MarkdownBlock.MermaidFence -> layoutMermaid("$keyPrefix:mmd:$idx:${block.source.hashCode()}", block)
      is MarkdownBlock.Table ->
        RichBlock.Table(
          stableKey = "$keyPrefix:tbl:$idx:${block.headers.hashCode()}:${block.rows.hashCode()}",
          headers = block.headers.map(::parseInline),
          rows = block.rows.map { r -> r.map(::parseInline) },
        )
    }
  }

  /**
   * Computes a topological multi-rank layered DAG layout for Mermaid flowcharts, sequence diagrams, and state diagrams.
   */
  private fun layoutMermaid(key: String, fence: MarkdownBlock.MermaidFence): RichBlock.MermaidDiagram {
    val firstLine = fence.source.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() && !it.startsWith("%%") }.orEmpty()
    val kind = when {
      firstLine.startsWith("sequenceDiagram", ignoreCase = true) -> "sequence"
      firstLine.startsWith("stateDiagram", ignoreCase = true) -> "state"
      else -> "flowchart"
    }
    val horizontal = firstLine.contains(" LR", ignoreCase = true) || firstLine.contains(" RL", ignoreCase = true)
    val nodeById = fence.nodes.associateBy { it.id }
    val inDegree = LinkedHashMap<String, Int>()
    val adj = LinkedHashMap<String, MutableList<String>>()
    for (n in fence.nodes) {
      inDegree[n.id] = 0
      adj[n.id] = ArrayList()
    }
    for (e in fence.edges) {
      if (e.from != e.to && adj.containsKey(e.from) && inDegree.containsKey(e.to)) {
        adj[e.from]!!.add(e.to)
        inDegree[e.to] = (inDegree[e.to] ?: 0) + 1
      }
    }

    val rankOf = LinkedHashMap<String, Int>()
    val queue = ArrayDeque<String>()
    for ((id, deg) in inDegree) {
      if (deg == 0) {
        rankOf[id] = 0
        queue.addLast(id)
      }
    }
    while (queue.isNotEmpty()) {
      val u = queue.removeFirst()
      val r = rankOf[u] ?: 0
      for (v in adj[u].orEmpty()) {
        rankOf[v] = maxOf(rankOf[v] ?: 0, r + 1)
        val nextDeg = (inDegree[v] ?: 1) - 1
        inDegree[v] = nextDeg
        if (nextDeg == 0) queue.addLast(v)
      }
    }
    // Assign any cyclic nodes a deterministic rank following their order of appearance.
    var fallbackRank = (rankOf.values.maxOrNull() ?: -1) + 1
    for (n in fence.nodes) {
      if (!rankOf.containsKey(n.id)) {
        rankOf[n.id] = fallbackRank++
      }
    }
    val maxRank = rankOf.values.maxOrNull() ?: 0
    val ranks = (0..maxRank).mapNotNull { r ->
      val layer = fence.nodes.filter { rankOf[it.id] == r }.mapNotNull { nodeById[it.id] }
      layer.takeIf { it.isNotEmpty() }
    }
    return RichBlock.MermaidDiagram(
      stableKey = key,
      kind = kind,
      horizontal = horizontal,
      source = fence.source,
      ranks = ranks,
      edges = fence.edges,
    )
  }

  /** Collects all inline code file candidates inside `blocks` for optional Host `/files/resolve` chip linking. */
  fun collectFileCandidates(blocks: List<RichBlock>): List<String> {
    val seen = LinkedHashSet<String>()
    fun scan(runs: List<InlineRun>) {
      for (run in runs) {
        if (seen.size >= 64) return
        if (run is InlineRun.Code && run.fileCandidate != null) seen.add(run.fileCandidate)
      }
    }
    for (b in blocks) {
      if (seen.size >= 64) break
      when (b) {
        is RichBlock.Heading -> scan(b.runs)
        is RichBlock.Paragraph -> scan(b.runs)
        is RichBlock.Quote -> scan(b.runs)
        is RichBlock.BulletList -> b.items.forEach { scan(it.runs) }
        is RichBlock.OrderedList -> b.items.forEach { scan(it.runs) }
        is RichBlock.Table -> {
          b.headers.forEach(::scan)
          b.rows.forEach { row -> row.forEach(::scan) }
        }
        else -> Unit
      }
    }
    return seen.toList()
  }
}

/**
 * Per-message incremental streaming Markdown parser matching iOS `PhoneRichText.stream` (`O(tail)` per tick!):
 * - Retains all closed leading `RichBlock`s **pointer-identically** across 30 Hz `PacedTextReveal` steps.
 * - Only parses the active tail suffix past the last safe closed block boundary (`\n\n` with balanced ``` fences
 *   where the suffix begins with an outermost heading, fence, or plain paragraph — never splitting a list or table!).
 */
class StreamingMarkdownSession(private val streamKey: String = "live") {
  private var committedPrefix: String = ""
  private var committedBlocks: List<RichBlock> = emptyList()
  private var lastInput: String = ""
  private var lastResult: List<RichBlock> = emptyList()

  fun reset() {
    committedPrefix = ""
    committedBlocks = emptyList()
    lastInput = ""
    lastResult = emptyList()
  }

  fun parseIncremental(markdown: String): List<RichBlock> {
    if (markdown.isEmpty()) {
      reset()
      return emptyList()
    }
    if (markdown === lastInput || markdown == lastInput) return lastResult

    if (committedPrefix.isNotEmpty() && !markdown.startsWith(committedPrefix)) {
      committedPrefix = ""
      committedBlocks = emptyList()
    }

    // Advance `committedPrefix` whenever new safe `\n\n` boundaries appear ahead of the active tail.
    val nextCut = findSafeStreamingCut(markdown, minCut = committedPrefix.length)
    if (nextCut > committedPrefix.length) {
      val newlyClosedSlice = markdown.substring(committedPrefix.length, nextCut)
      val newlyClosedRaw = MarkdownParser.parseFull(newlyClosedSlice)
      val newlyClosedRich = RichMarkdownEngine.buildRichBlocks(
        rawBlocks = newlyClosedRaw,
        keyPrefix = "$streamKey:head",
        cacheSyntax = true,
        startIndex = committedBlocks.size,
      )
      committedBlocks = committedBlocks + newlyClosedRich
      committedPrefix = markdown.substring(0, nextCut)
    }

    val tailText = markdown.substring(committedPrefix.length)
    val tailBlocks = if (tailText.isBlank()) {
      emptyList()
    } else {
      RichMarkdownEngine.buildRichBlocks(
        rawBlocks = MarkdownParser.parseFull(tailText),
        keyPrefix = "$streamKey:tail",
        cacheSyntax = false,
        startIndex = committedBlocks.size,
      )
    }

    val combined = if (committedBlocks.isEmpty()) tailBlocks else committedBlocks + tailBlocks
    lastInput = markdown
    lastResult = combined
    return combined
  }

  private fun findSafeStreamingCut(text: String, minCut: Int): Int {
    // Only advance when the tail past `minCut` has grown past 240 chars so we batch closed blocks cleanly.
    if (text.length - minCut < 240) return minCut
    var searchFrom = text.length - 1
    while (searchFrom > minCut) {
      val split = text.lastIndexOf("\n\n", searchFrom)
      if (split <= minCut) break
      val candidateCut = split + 2
      // `committedPrefix` (`[0, minCut)`) already ends at a line boundary with balanced fences,
      // so scanning only `[minCut, candidateCut)` keeps cut discovery O(tail) instead of O(total).
      if (candidateCut < text.length && isSafeTailStart(text, candidateCut) && hasBalancedCodeFences(text, minCut, candidateCut)) {
        return candidateCut
      }
      searchFrom = split - 1
    }
    return minCut
  }

  private fun isSafeTailStart(text: String, cut: Int): Boolean {
    var p = cut
    while (p < text.length && (text[p] == '\n' || text[p] == '\r')) p++
    if (p >= text.length) return false
    val ch = text[p]
    // Never cut immediately before a list continuation, blockquote, pipe table row, or indented block!
    if (ch == '-' || ch == '*' || ch == '+' || ch == '>' || ch == '|' || ch == ' ' || ch == '\t') return false
    if (ch.isDigit()) {
      var d = p + 1
      while (d < text.length && text[d].isDigit()) d++
      if (d < text.length && text[d] == '.') return false
    }
    return true
  }

  private fun hasBalancedCodeFences(text: String, start: Int, end: Int): Boolean {
    var fences = 0
    var lineStart = start
    while (lineStart < end) {
      var p = lineStart
      while (p < end && (text[p] == ' ' || text[p] == '\t')) p++
      if (p + 3 <= end && text[p] == '`' && text[p + 1] == '`' && text[p + 2] == '`') {
        fences++
      }
      val nl = text.indexOf('\n', lineStart)
      if (nl < 0 || nl >= end) break
      lineStart = nl + 1
    }
    return fences % 2 == 0
  }
}

data class ProjectedToolCall(
  val id: String,
  val name: String,
  val displayCommand: String,
  val commandSpans: List<SyntaxSpan>,
  val shellWrapper: String?,
  val status: String,
  val outputPreview: String,
  val ansiOutput: List<AnsiSegment>,
  val filePath: String? = null,
  val additions: Int = 0,
  val deletions: Int = 0,
)

data class SteeredPromptNote(
  val id: String,
  val text: String,
  val attachments: List<AttachmentLabel> = emptyList(),
  val delivery: String? = null,
)

/** Questions of an agent's, as one line that opens to them: those beside a reply, or the one its turn `waited` for, which stands before the reply it led to. */
data class QuestionRecord(val messageId: String, val state: State, val rows: List<Row>, val waited: Boolean = false) {
  enum class State { OPEN, ANSWERED, SKIPPED }

  data class Row(val title: String, val options: List<String>, val answer: String?)

  companion object {
    /** The questions a reply came with (`Message.suggestedQuestions`), answered or not. */
    fun beside(message: JsonObject, messageId: String): QuestionRecord? {
      val questions = message["suggestedQuestions"] as? JsonArray ?: return null
      val result = message["suggestedAnswer"] as? JsonObject
      val answers = answers(result)
      val rows = questions.take(10).mapIndexedNotNull { i, item ->
        val choice = item as? JsonObject ?: return@mapIndexedNotNull null
        val title = choice["title"]?.strOrNull()?.takeIf { it.isNotBlank() && it.length <= 1000 } ?: return@mapIndexedNotNull null
        val options = (choice["options"] as? JsonArray).orEmpty().take(20).mapNotNull { option ->
          option.strOrNull()?.takeIf { it.isNotBlank() && it.length <= 500 }?.let(SecurityText::escapeSecurityText)
        }
        // Paired by ID: a skipped question must not shift the later answers up by one.
        Row(SecurityText.escapeSecurityText(title), options, answers.firstOrNull { it["questionId"]?.strOrNull() == "q$i" }?.let(::said))
      }
      if (rows.isEmpty()) return null
      return QuestionRecord(messageId, if (declined(result)) State.SKIPPED else if (rows.any { it.answer != null }) State.ANSWERED else State.OPEN, rows)
    }

    /**
     * The row of a question once it was answered (`QuestionResult` in the protocol). Null while it is open, and when it
     * closed without an answer: that row has words of its own.
     */
    fun asked(message: JsonObject, messageId: String): QuestionRecord? {
      if (message["toolName"]?.strOrNull() != "ask_user" || message["state"]?.strOrNull() != "completed") return null
      val text = message["text"]?.strOrNull()?.takeIf { it.startsWith("{\"kind\":\"latch.question-result\"") } ?: return null
      // The Host keeps up to 100,000 characters of a result. One that came cut says only that there was an answer.
      val result = try { NativeJson.decodeString(text, 400_000) as? JsonObject } catch (_: Exception) { null }
        ?: return QuestionRecord(messageId, State.ANSWERED, emptyList(), waited = true)
      if (declined(result)) return QuestionRecord(messageId, State.SKIPPED, emptyList(), waited = true)
      val rows = answers(result).mapNotNull { answer ->
        answer["label"]?.strOrNull()?.let { Row(SecurityText.escapeSecurityText(it), emptyList(), said(answer)) }
      }
      return QuestionRecord(messageId, if (rows.isEmpty()) State.SKIPPED else State.ANSWERED, rows, waited = true)
    }

    private fun answers(result: JsonObject?) = (result?.get("answers") as? JsonArray).orEmpty().take(50).filterIsInstance<JsonObject>()

    private fun declined(result: JsonObject?) = (result?.get("declined") as? JsonPrimitive)?.booleanOrNull == true

    private fun said(answer: JsonObject): String? {
      val chosen = (answer["choices"] as? JsonArray).orEmpty().mapNotNull { it.strOrNull() }
      return (chosen + listOfNotNull(answer["other"]?.strOrNull())).joinToString(", ").takeIf { it.isNotBlank() }?.let(SecurityText::escapeSecurityText)
    }
  }
}

/** Why a Harness began a turn that nobody wrote a message for (`Message.ownTurn`). A cause this version does not know is `OTHER`. */
enum class OwnTurnCause(val key: String) {
  TIMER("timer"), BACKGROUND("background"), GOAL("goal"), OTHER("other"),
  ;

  companion object {
    fun of(message: JsonObject): OwnTurnCause? {
      val own = message["ownTurn"] as? JsonObject ?: return null
      val cause = own["cause"]?.strOrNull()
      return entries.firstOrNull { it.key == cause } ?: OTHER
    }
  }
}

/**
 * Structured conversation turn grouping 1 user prompt + any steered follow-ups + reasoning + tool segments + assistant replies.
 * Uses a process-wide atomic `contentVersion` (`PhoneTurn.contentVersion` in `PhoneConversation.swift`) so Compose
 * equality checks short-circuit in **O(1)** (`a.contentVersion == b.contentVersion`)!
 */
class ProjectedTurn internal constructor(
  val id: String,
  val contentVersion: Long,
  val turnRecordId: String?,
  val userMessageId: String?,
  val userText: String,
  val userAttachments: List<AttachmentLabel>,
  val userTimestamp: String?,
  val steeredNotes: List<SteeredPromptNote>,
  val reasoning: String?,
  val toolCalls: List<ProjectedToolCall>,
  val uiCards: List<ProjectedUiCard> = emptyList(),
  val sessionEvidence: List<SessionEvidence> = emptyList(),
  val questionRecords: List<QuestionRecord> = emptyList(),
  val proposedPlan: Boolean = false,
  /** Set when the Harness opened the turn by itself: there are no words of the person's then. */
  val ownTurn: OwnTurnCause? = null,
  /** The person's message started on an empty context. */
  val freshContext: Boolean = false,
  val subagentLinks: List<Pair<String, String>>, // sessionId to title
  val assistantText: String,
  val assistantBlocks: List<RichBlock>,
  val assistantFileCandidates: List<String>,
  val assistantAttachments: List<AttachmentLabel>,
  val changedFilePaths: List<String>,
  val outcome: String, // "completed" | "failed" | "stopped" | "running"
  internal val fingerprint: TurnFingerprint,
) {
  override fun equals(other: Any?): Boolean =
    this === other || (other is ProjectedTurn && this.id == other.id && this.contentVersion == other.contentVersion)

  override fun hashCode(): Int = 31 * id.hashCode() + contentVersion.hashCode()
}

internal data class TurnFingerprint(
  val id: String,
  val turnRecordId: String?,
  val userText: String,
  val userAttachments: List<AttachmentLabel>,
  val steeredCount: Int,
  val steeredTextHash: Int,
  val reasoning: String?,
  val toolFingerprint: Int,
  val uiCardFingerprint: Int = 0,
  val sessionEvidence: List<SessionEvidence> = emptyList(),
  val questionRecords: List<QuestionRecord> = emptyList(),
  val proposedPlan: Boolean = false,
  val ownTurn: OwnTurnCause? = null,
  val freshContext: Boolean = false,
  val subagentLinks: List<Pair<String, String>>,
  val assistantText: String,
  val assistantAttachments: List<AttachmentLabel>,
  val changedFilePaths: List<String>,
  val outcome: String,
)

/** A new delivery, approval or question invalidates an in-flight projection even when every list kept its length. */
class ConversationProjectionGate {
  class Ticket internal constructor(internal val fields: List<JsonElement?>, internal val cached: Boolean)
  private var current: Ticket? = null

  fun begin(detail: JsonObject, force: Boolean = false, cached: Boolean = false): Ticket? {
    val summary = detail["summary"] as? JsonObject
    // A body delta shares these arrays with the preceding detail. Neither cursor nor live text changes the cards.
    val fields = listOf(
      summary?.get("id"), summary?.get("status"),
      summary?.get("runId") ?: (summary?.get("live") as? JsonObject)?.get("runId"), detail["liveMessageId"],
      detail["messages"] ?: detail["rows"], detail["messageWindow"],
      detail["approvals"], detail["questions"], detail["queue"], detail["queueRevision"],
      detail["commands"], detail["goal"], detail["clearContext"], detail["contextCleared"],
    )
    if (!force && current?.cached == cached && current?.fields == fields) return null
    return Ticket(fields, cached).also { current = it }
  }

  fun isCurrent(ticket: Ticket): Boolean = current === ticket

  fun clear() {
    current = null
  }
}

/**
 * Off-main-thread turn grouping & structural-sharing projector (`TranscriptTurnProjector` matching `PhoneTranscriptTurns`):
 * - Groups `earlierMessages + messages` into `[ProjectedTurn]`.
 * - Preserves attachment-only messages (`AttachmentLabel.fromMessage`, never auto-fetching attachment bytes!).
 * - Reuses unchanged `ProjectedTurn` instances verbatim (keeping identical `contentVersion` and pre-parsed `RichBlock` ASTs!).
 */
object TranscriptTurnProjector {
  private val versionCounter = AtomicLong(1L)

  fun nextVersion(): Long = versionCounter.getAndIncrement()

  fun projectMessages(
    rawMessages: List<JsonObject>,
    previousTurns: List<ProjectedTurn> = emptyList(),
  ): List<ProjectedTurn> {
    if (rawMessages.isEmpty()) return emptyList()
    val prevById = previousTurns.associateBy { it.id }

    // Partition raw messages into logical turn buckets: a non-steered `role == "user"` message opens a turn, and so does
    // the row of a turn the Harness began by itself (`opensTurn` in `packages/protocol`).
    val buckets = ArrayList<MutableList<JsonObject>>()
    for (msg in rawMessages) {
      val role = msg["role"]?.strOrNull() ?: "assistant"
      val steered = (msg["steered"] as? JsonPrimitive)?.booleanOrNull == true
      if (role == "user" && !steered || OwnTurnCause.of(msg) != null) {
        buckets.add(mutableListOf(msg))
      } else if (buckets.isEmpty()) {
        buckets.add(mutableListOf(msg))
      } else {
        buckets.last().add(msg)
      }
    }

    val result = ArrayList<ProjectedTurn>(buckets.size)
    for (bucket in buckets) {
      buildTurn(bucket, prevById)?.let(result::add)
    }
    return result
  }

  /** The runtime's codes are part of a stored output and not for a person. */
  private val codes = Regex("(^|\\n\\n)(?:TOOL_[A-Z_]+|QUESTION_CLOSED):[^\\S\\n]*")

  private fun withoutCode(text: String): String = if ("TOOL_" in text || "QUESTION_CLOSED" in text) text.replace(codes, "$1") else text

  private fun buildTurn(
    bucket: List<JsonObject>,
    prevById: Map<String, ProjectedTurn>,
  ): ProjectedTurn? {
    val first = bucket.firstOrNull() ?: return null
    val firstRole = first["role"]?.strOrNull() ?: "assistant"
    val firstSteered = (first["steered"] as? JsonPrimitive)?.booleanOrNull == true
    val ownTurn = OwnTurnCause.of(first)
    val asked = ownTurn == null && firstRole == "user" && !firstSteered
    val hasOpener = ownTurn != null || asked

    val turnId = (if (hasOpener) first["id"]?.strOrNull() else bucket.first()["id"]?.strOrNull()) ?: return null
    val turnRecordId = if (hasOpener) first["turnId"]?.strOrNull() else null
    val userMessageId = if (asked) turnId else null
    val userText = if (asked) (first["text"]?.strOrNull() ?: first["content"]?.strOrNull() ?: "") else ""
    val userAttachments = if (asked) AttachmentLabel.fromMessage(first) else emptyList()
    val userTimestamp = if (asked) (first["createdAt"]?.strOrNull() ?: first["timestamp"]?.strOrNull()) else null
    val freshContext = asked && (first["freshContext"] as? JsonPrimitive)?.booleanOrNull == true

    val steeredNotes = ArrayList<SteeredPromptNote>()
    val reasoningParts = ArrayList<String>()
    val toolCalls = ArrayList<ProjectedToolCall>()
    val uiCards = ArrayList<ProjectedUiCard>()
    val questions = ArrayList<QuestionRecord>()
    var proposedPlan = false
    val subagents = ArrayList<Pair<String, String>>()
    val proseParts = ArrayList<String>()
    val assistantAttachments = ArrayList<AttachmentLabel>()
    val changedFiles = LinkedHashSet<String>()
    var outcome = "completed"

    val replySlice = if (hasOpener) bucket.subList(1, bucket.size) else bucket
    for (m in replySlice) {
      val mid = m["id"]?.strOrNull() ?: continue
      val rawRole = m["role"]?.strOrNull() ?: "assistant"
      val steered = (m["steered"] as? JsonPrimitive)?.booleanOrNull == true
      val rawText = m["text"]?.strOrNull() ?: m["content"]?.strOrNull() ?: ""
      val msgState = m["state"]?.strOrNull()
      var repeatsQuestions = false
      if (rawRole == "assistant") {
        if ((m["proposedPlan"] as? JsonPrimitive)?.booleanOrNull == true) proposedPlan = true
        QuestionRecord.beside(m, mid)?.let { record ->
          questions.add(record)
          repeatsQuestions = rawText == record.rows.joinToString("\n") { it.title } ||
            rawText == record.rows.joinToString("\n\n") { it.title + it.options.joinToString("") { option -> "\n- $option" } }
        }
      }
      if (msgState == "failed") outcome = "failed"
      else if (msgState == "cancelled" || msgState == "stopped") outcome = "stopped"

      if (rawRole == "user" && steered) {
        steeredNotes.add(SteeredPromptNote(mid, rawText, AttachmentLabel.fromMessage(m), m["steerDelivery"]?.strOrNull()))
        continue
      }

      m["reasoning"]?.strOrNull()?.takeIf { it.isNotBlank() }?.let(reasoningParts::add)
      m["subagentSessionId"]?.strOrNull()?.let { subId ->
        val subTitle = m["subagentTitle"]?.strOrNull() ?: subId
        if ((subId to subTitle) !in subagents) subagents.add(subId to subTitle)
      }

      // Extract tool steps
      val singleToolObj = m["tool"] as? JsonObject
      val toolsArr = (m["toolCalls"] as? JsonArray) ?: (m["steps"] as? JsonArray)
      var extractedTools = 0
      if (toolsArr != null) {
        for (tel in toolsArr) {
          val to = tel as? JsonObject ?: continue
          val tname = to["name"]?.strOrNull() ?: to["tool"]?.strOrNull() ?: "tool"
          if (tname == "ask_user") continue
          val tid = to["id"]?.strOrNull() ?: "$mid:${toolCalls.size}"
          val rawCmd = to["command"]?.strOrNull() ?: to["title"]?.strOrNull() ?: tname
          val unwrapped = ShellUnwrap.unwrap(rawCmd)
          val outPreview = (to["output"]?.strOrNull() ?: to["result"]?.strOrNull() ?: "").take(2400)
          val path = to["path"]?.strOrNull()
          if (path != null) changedFiles.add(path)
          toolCalls.add(
            ProjectedToolCall(
              id = tid,
              name = tname,
              displayCommand = unwrapped.command,
              commandSpans = SyntaxHighlighter.tokenizeShell(unwrapped.command),
              shellWrapper = unwrapped.shell,
              status = to["status"]?.strOrNull() ?: "done",
              outputPreview = outPreview,
              ansiOutput = AnsiParser.parse(outPreview.take(800)),
              filePath = path,
              additions = (to["additions"] as? JsonPrimitive)?.intOrNull ?: 0,
              deletions = (to["deletions"] as? JsonPrimitive)?.intOrNull ?: 0,
            ),
          )
          extractedTools++
        }
      } else if (rawRole == "tool" || singleToolObj != null) {
        val uiObj = singleToolObj?.get("ui") as? JsonObject
        val mcpObj = singleToolObj?.get("mcpApp") as? JsonObject
        val decodedDoc = LatchUiParser.decodeDocument(uiObj)
        val decodedMcp = LatchUiParser.decodeMcpApp(mcpObj)
        if (decodedDoc != null || decodedMcp != null) {
          uiCards.add(
            ProjectedUiCard(
              id = mid,
              document = decodedDoc,
              mcpApp = decodedMcp,
              rawSource = uiObj?.toString() ?: singleToolObj?.get("output")?.strOrNull(),
            ),
          )
          extractedTools++
          continue
        }
        val tname = m["toolName"]?.strOrNull() ?: singleToolObj?.get("name")?.strOrNull() ?: "tool"
        val answered = QuestionRecord.asked(m, mid)
        if (answered != null) questions.add(answered)
        // While it is open its card stands below the conversation; one that closed without an answer stays a step that says so.
        if (tname != "ask_user" || answered == null && msgState in setOf("cancelled", "failed")) {
          val rawCmd = singleToolObj?.get("command")?.strOrNull() ?: singleToolObj?.get("title")?.strOrNull() ?: tname
          val unwrapped = ShellUnwrap.unwrap(rawCmd)
          val outPreview = withoutCode(singleToolObj?.get("output")?.strOrNull() ?: rawText).take(2400)
          val path = singleToolObj?.get("path")?.strOrNull()
          if (path != null) changedFiles.add(path)
          (singleToolObj?.get("diffs") as? JsonArray)?.forEach { dEl ->
            (dEl as? JsonObject)?.get("path")?.strOrNull()?.let(changedFiles::add)
          }
          toolCalls.add(
            ProjectedToolCall(
              id = singleToolObj?.get("id")?.strOrNull() ?: mid,
              name = tname,
              displayCommand = unwrapped.command,
              commandSpans = SyntaxHighlighter.tokenizeShell(unwrapped.command),
              shellWrapper = unwrapped.shell,
              status = singleToolObj?.get("status")?.strOrNull() ?: "done",
              outputPreview = outPreview,
              ansiOutput = AnsiParser.parse(outPreview.take(800)),
              filePath = path,
            ),
          )
          extractedTools++
        } else {
          continue
        }
      }

      (m["outputs"] as? JsonArray)?.forEach { outEl ->
        (outEl as? JsonObject)?.get("path")?.strOrNull()?.let(changedFiles::add)
      }

      val suppressToolJsonEcho = rawRole == "tool" || (extractedTools > 0 && (rawText.trim() == "{}" || rawText.trim().startsWith("{\n  \"prompt\"")))
      if (!suppressToolJsonEcho && !repeatsQuestions && rawText.isNotBlank()) {
        proseParts.add(rawText)
      }
      assistantAttachments.addAll(AttachmentLabel.fromMessage(m))
    }

    val combinedReasoning = reasoningParts.joinToString("\n\n").takeIf { it.isNotBlank() }
    val combinedProse = proseParts.joinToString("\n\n")

    // Preserve attachment-only user OR assistant messages! Skip completely empty orphan assistant rows.
    if (
      !hasOpener &&
      combinedProse.isBlank() &&
      combinedReasoning == null &&
      toolCalls.isEmpty() &&
      uiCards.isEmpty() &&
      questions.isEmpty() &&
      steeredNotes.isEmpty() &&
      assistantAttachments.isEmpty() &&
      subagents.isEmpty()
    ) {
      return null
    }

    val evidence = SessionEvidence.collect(bucket)
    val toolFp = toolCalls.fold(1) { acc, tc ->
      31 * acc + tc.id.hashCode() + tc.status.hashCode() + tc.outputPreview.length + tc.displayCommand.hashCode()
    }
    val uiFp = uiCards.fold(1) { acc, card -> 31 * acc + card.hashCode() }
    val fp = TurnFingerprint(
      id = turnId,
      turnRecordId = turnRecordId,
      userText = userText,
      userAttachments = userAttachments,
      steeredCount = steeredNotes.size,
      steeredTextHash = steeredNotes.hashCode(),
      reasoning = combinedReasoning,
      toolFingerprint = toolFp,
      uiCardFingerprint = uiFp,
      sessionEvidence = evidence,
      questionRecords = questions,
      proposedPlan = proposedPlan,
      ownTurn = ownTurn,
      freshContext = freshContext,
      subagentLinks = subagents,
      assistantText = combinedProse,
      assistantAttachments = assistantAttachments,
      changedFilePaths = changedFiles.toList(),
      outcome = outcome,
    )

    val prev = prevById[turnId]
    if (prev != null && prev.fingerprint == fp) {
      return prev
    }

    val blocks = RichMarkdownEngine.parseSettled(combinedProse, turnId = turnId)
    val candidates = RichMarkdownEngine.collectFileCandidates(blocks)
    return ProjectedTurn(
      id = turnId,
      contentVersion = nextVersion(),
      turnRecordId = turnRecordId,
      userMessageId = userMessageId,
      userText = userText,
      userAttachments = userAttachments,
      userTimestamp = userTimestamp,
      steeredNotes = steeredNotes,
      reasoning = combinedReasoning,
      toolCalls = toolCalls,
      uiCards = uiCards,
      sessionEvidence = evidence,
      questionRecords = questions,
      proposedPlan = proposedPlan,
      ownTurn = ownTurn,
      freshContext = freshContext,
      subagentLinks = subagents,
      assistantText = combinedProse,
      assistantBlocks = blocks,
      assistantFileCandidates = candidates,
      assistantAttachments = assistantAttachments,
      changedFilePaths = changedFiles.toList(),
      outcome = outcome,
      fingerprint = fp,
    )
  }

  /** Helper for unit benchmarks & `ScreensEdition` stage turns without constructing full raw JSON. */
  fun fromSimpleTurn(
    id: String,
    role: String,
    text: String,
    reasoning: String? = null,
    toolCalls: List<ProjectedToolCall> = emptyList(),
    attachments: List<AttachmentLabel> = emptyList(),
  ): ProjectedTurn {
    val isUser = role == "user"
    val blocks = if (isUser) emptyList() else RichMarkdownEngine.parseSettled(text, turnId = id)
    val candidates = if (isUser) emptyList() else RichMarkdownEngine.collectFileCandidates(blocks)
    val fp = TurnFingerprint(
      id = id,
      turnRecordId = id,
      userText = if (isUser) text else "",
      userAttachments = if (isUser) attachments else emptyList(),
      steeredCount = 0,
      steeredTextHash = 0,
      reasoning = reasoning,
      toolFingerprint = toolCalls.hashCode(),
      subagentLinks = emptyList(),
      assistantText = if (isUser) "" else text,
      assistantAttachments = if (isUser) emptyList() else attachments,
      changedFilePaths = emptyList(),
      outcome = "completed",
    )
    return ProjectedTurn(
      id = id,
      contentVersion = nextVersion(),
      turnRecordId = id,
      userMessageId = if (isUser) id else null,
      userText = if (isUser) text else "",
      userAttachments = if (isUser) attachments else emptyList(),
      userTimestamp = null,
      steeredNotes = emptyList(),
      reasoning = reasoning,
      toolCalls = toolCalls,
      subagentLinks = emptyList(),
      assistantText = if (isUser) "" else text,
      assistantBlocks = blocks,
      assistantFileCandidates = candidates,
      assistantAttachments = if (isUser) emptyList() else attachments,
      changedFilePaths = emptyList(),
      outcome = "completed",
      fingerprint = fp,
    )
  }
}
