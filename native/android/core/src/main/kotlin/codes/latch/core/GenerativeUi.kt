package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import java.net.URI
import java.text.DecimalFormat
import java.text.DecimalFormatSymbols
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.pow
import kotlin.math.round

sealed interface LatchUiStateValue {
  data class Str(val value: String) : LatchUiStateValue
  data class Num(val value: Double) : LatchUiStateValue
  data class Bool(val value: Boolean) : LatchUiStateValue

  fun asDouble(): Double? = when (this) {
    is Num -> value.takeIf { it.isFinite() }
    is Bool -> if (value) 1.0 else 0.0
    is Str -> null
  }

  fun asBool(): Boolean = when (this) {
    is Bool -> value
    is Num -> value != 0.0 && !value.isNaN()
    is Str -> value.isNotEmpty()
  }

  fun displayString(): String = when (this) {
    is Str -> value
    is Bool -> if (value) "true" else "false"
    is Num -> if (!value.isFinite()) "0"
    else if (value == floor(value) && abs(value) < 1e15) value.toLong().toString()
    else String.format(Locale.US, "%.2f", value)
  }
}

enum class LatchUiTone { NEUTRAL, OK, WARN, ERROR }
enum class LatchUiTrend { UP, DOWN, NEUTRAL }

data class LatchUiMetricItem(
  val label: String,
  val value: String,
  val delta: String? = null,
  val trend: LatchUiTrend? = null,
  val detail: String? = null,
)

data class LatchUiFactItem(
  val label: String,
  val value: String,
  val mono: Boolean = false,
  val tone: LatchUiTone? = null,
)

data class LatchUiOption(val value: String, val label: String)

sealed interface LatchUiControlItem {
  val bind: String
  val label: String

  data class Slider(
    override val bind: String,
    override val label: String,
    val min: Double,
    val max: Double,
    val step: Double = 1.0,
    val unit: String? = null,
  ) : LatchUiControlItem

  data class Toggle(
    override val bind: String,
    override val label: String,
    val description: String? = null,
  ) : LatchUiControlItem

  data class Segmented(
    override val bind: String,
    override val label: String,
    val options: List<LatchUiOption>,
  ) : LatchUiControlItem

  data class Select(
    override val bind: String,
    override val label: String,
    val options: List<LatchUiOption>,
  ) : LatchUiControlItem
}

data class LatchUiTableColumn(
  val key: String,
  val label: String,
  val align: String? = null,
  val numeric: Boolean = false,
)

sealed interface LatchUiTableCell {
  data class Str(val value: String) : LatchUiTableCell
  data class Num(val value: Double) : LatchUiTableCell
  data class Bool(val value: Boolean) : LatchUiTableCell
  data object Empty : LatchUiTableCell

  fun sortText(): String = when (this) {
    is Str -> value
    is Num -> value.toString()
    is Bool -> if (value) "true" else "false"
    Empty -> ""
  }

  fun numericValue(): Double? = when (this) {
    is Num -> value
    is Str -> value.toDoubleOrNull()
    else -> null
  }
}

data class LatchUiBarColumn(val key: String?, val label: String, val title: String?, val values: List<Double>, val valuesExpr: List<String>? = null)
data class LatchUiBarRow(val label: String, val value: Double, val detail: String?, val valueExpr: String? = null)
data class LatchUiLinePoint(val label: String, val title: String?, val values: List<Double>, val valuesExpr: List<String>? = null)
data class LatchUiSharePart(val label: String, val value: Double, val valueExpr: String? = null)
data class LatchUiHeatRow(val label: String, val cells: List<Double>, val cellsExpr: List<String>? = null)

sealed interface LatchUiChart {
  val title: String?
  val unit: String?

  data class Bar(
    override val title: String?,
    override val unit: String?,
    val series: List<String>,
    val columns: List<LatchUiBarColumn>,
    val height: Double? = null,
  ) : LatchUiChart

  data class BarRows(
    override val title: String?,
    override val unit: String?,
    val rows: List<LatchUiBarRow>,
  ) : LatchUiChart

  data class Line(
    override val title: String?,
    override val unit: String?,
    val series: List<String>,
    val points: List<LatchUiLinePoint>,
    val height: Double? = null,
  ) : LatchUiChart

  data class Share(
    override val title: String?,
    override val unit: String?,
    val parts: List<LatchUiSharePart>,
  ) : LatchUiChart

  data class Heat(
    override val title: String?,
    override val unit: String?,
    val columns: List<String>,
    val rows: List<LatchUiHeatRow>,
  ) : LatchUiChart
}

data class LatchUiProgressItem(
  val label: String,
  val value: Double,
  val valueExpr: String? = null,
  val max: Double = 100.0,
  val detail: String? = null,
  val tone: LatchUiTone? = null,
)

data class LatchUiListItem(
  val title: String,
  val detail: String? = null,
  val badge: String? = null,
  val tone: LatchUiTone? = null,
)

data class LatchUiTabItem(val id: String, val label: String, val blocks: List<LatchUiBlock>)

sealed interface LatchUiAction {
  data class FillPrompt(val prompt: String) : LatchUiAction
  data class SendPrompt(val prompt: String) : LatchUiAction
  data class Copy(val text: String) : LatchUiAction
  data class OpenFile(val path: String) : LatchUiAction
  data class OpenUrl(val url: String) : LatchUiAction
}

data class LatchUiActionItem(
  val id: String,
  val label: String,
  val variant: String = "secondary",
  val action: LatchUiAction,
)

enum class LatchUiFormFieldKind { TEXT, TEXTAREA, NUMBER, RANGE, BOOLEAN, SELECT, MULTISELECT }

data class LatchUiFormField(
  val id: String,
  val label: String,
  val kind: LatchUiFormFieldKind,
  val placeholder: String? = null,
  val description: String? = null,
  val required: Boolean = false,
  val defaultString: String? = null,
  val defaultNumber: Double? = null,
  val defaultBool: Boolean? = null,
  val defaultList: List<String>? = null,
  val min: Double? = null,
  val max: Double? = null,
  val step: Double? = null,
  val options: List<LatchUiOption> = emptyList(),
)

data class LatchUiFormBlock(
  val title: String? = null,
  val submitLabel: String? = null,
  val submitMode: String = "fill-prompt",
  val promptPrefix: String? = null,
  val fields: List<LatchUiFormField>,
)

sealed interface LatchUiBlock {
  val whenExpr: String?

  data class Text(val text: String, override val whenExpr: String? = null) : LatchUiBlock
  data class Callout(val title: String?, val text: String, val tone: LatchUiTone, override val whenExpr: String? = null) : LatchUiBlock
  data class Metrics(val items: List<LatchUiMetricItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class Facts(val items: List<LatchUiFactItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class Controls(val items: List<LatchUiControlItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class Table(
    val caption: String?,
    val columns: List<LatchUiTableColumn>,
    val rows: List<Map<String, LatchUiTableCell>>,
    val sortable: Boolean,
    val searchable: Boolean,
    val selectBind: String? = null,
    val selectKey: String? = null,
    override val whenExpr: String? = null,
  ) : LatchUiBlock
  data class Chart(val chart: LatchUiChart, override val whenExpr: String? = null) : LatchUiBlock
  data class Progress(val items: List<LatchUiProgressItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class ListBlock(val items: List<LatchUiListItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class Code(val language: String?, val text: String, override val whenExpr: String? = null) : LatchUiBlock
  data class Diff(val path: String?, val oldText: String?, val newText: String, override val whenExpr: String? = null) : LatchUiBlock
  data class Tabs(val items: List<LatchUiTabItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class Collapse(val title: String, val defaultOpen: Boolean, val blocks: List<LatchUiBlock>, override val whenExpr: String? = null) : LatchUiBlock
  data class Actions(val items: List<LatchUiActionItem>, override val whenExpr: String? = null) : LatchUiBlock
  data class Form(val form: LatchUiFormBlock, override val whenExpr: String? = null) : LatchUiBlock
}

sealed interface LatchUiDocument {
  val title: String?

  data class Declarative(
    val id: String?,
    override val title: String?,
    val subtitle: String?,
    val state: Map<String, LatchUiStateValue>,
    val blocks: List<LatchUiBlock>,
  ) : LatchUiDocument

  data class Widget(
    val id: String?,
    override val title: String,
    val summary: String,
    val html: String,
    val height: Double? = null,
  ) : LatchUiDocument
}

data class LatchUiMcpApp(
  val serverId: String,
  val serverName: String,
  val toolName: String,
  val resourceUri: String,
  val title: String? = null,
)

data class LatchUiStreamResult(val document: LatchUiDocument?, val title: String?)

data class ProjectedUiCard(
  val id: String,
  val document: LatchUiDocument? = null,
  val mcpApp: LatchUiMcpApp? = null,
  val rawSource: String? = null,
)

/**
 * Pure Kotlin Generative UI parser, O(n) streaming partial JSON auto-closer, strict validator, and zero-`eval`
 * expression evaluator matching `packages/protocol/src/generative-ui.ts`.
 */
object LatchUiParser {
  private const val MAX_DECLARATIVE_BYTES = 128 * 1024
  private const val MAX_WIDGET_BYTES = 256 * 1024
  private const val MAX_BLOCKS = 48
  private const val MAX_DEPTH = 4
  private const val MAX_STATE_KEYS = 32
  private const val MAX_TABLE_ROWS = 200
  private const val MAX_TABLE_COLUMNS = 16

  private val FORBIDDEN_KEYS = setOf("__proto__", "prototype", "constructor")
  private val JSON_PARSER = Json { ignoreUnknownKeys = true; isLenient = false }
  private val SECRET_PATTERNS = listOf(
    Regex("sk-[A-Za-z0-9_-]{16,}"),
    Regex("gh[pousr]_[A-Za-z0-9]{20,}"),
    Regex("glpat-[A-Za-z0-9_-]{16,}"),
    Regex("xox[baprs]-[A-Za-z0-9-]{16,}"),
    Regex("AIza[0-9A-Za-z_-]{20,}"),
    Regex("AKIA[0-9A-Z]{16}"),
    Regex("lmg1\\.[A-Za-z0-9_-]{12,}"),
    Regex("lbt1\\.[A-Za-z0-9_-]{12,}"),
    Regex("lst1\\.[A-Za-z0-9_-]{12,}"),
    Regex("-----BEGIN [A-Z ]*PRIVATE KEY-----"),
  )
  private val TITLE_JSON_REGEX = Regex("\"title\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"")
  private val TITLE_HTML_REGEX = Regex("<title[^>]*>([^<]{1,120})</title>", RegexOption.IGNORE_CASE)

  fun isFenceLanguage(language: String?): Boolean {
    val lowered = language?.trim()?.lowercase(Locale.ROOT) ?: return false
    return lowered == "latch-ui" || lowered == "latch-widget"
  }

  fun containsSecret(text: String): Boolean = text.isNotEmpty() && SECRET_PATTERNS.any { it.containsMatchIn(text) }

  fun isSafeExternalUrl(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed.length > 2048) return false
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
    if (scheme != "http" && scheme != "https") return false
    if (uri.host.isNullOrBlank()) return false
    return uri.userInfo == null
  }

  fun isSafeRelativePath(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed.length > 512) return false
    if (trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.contains('\\') || trimmed.contains('\u0000')) {
      return false
    }
    return trimmed.split('/').none { it == ".." }
  }

  fun peekTitle(language: String, source: String): String? {
    TITLE_JSON_REGEX.find(source)?.groupValues?.getOrNull(1)?.let { raw ->
      val decoded = runCatching {
        (JSON_PARSER.parseToJsonElement("\"$raw\"") as? JsonPrimitive)?.content
      }.getOrNull()
      if (!decoded.isNullOrBlank()) return decoded.trim()
    }
    if (language.equals("latch-widget", ignoreCase = true)) {
      TITLE_HTML_REGEX.find(source)?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    }
    return null
  }

  fun autoClosePartialJson(input: String): String? {
    val trimmed = input.trim()
    if (!trimmed.startsWith('{')) return null
    val stack = ArrayList<Char>()
    var inString = false
    var escaped = false
    for (ch in trimmed) {
      if (inString) {
        if (escaped) escaped = false
        else if (ch == '\\') escaped = true
        else if (ch == '"') inString = false
        continue
      }
      when (ch) {
        '"' -> inString = true
        '{' -> stack.add('}')
        '[' -> stack.add(']')
        '}', ']' -> {
          if (stack.isEmpty() || stack.last() != ch) return null
          stack.removeAt(stack.lastIndex)
        }
      }
    }
    val out = StringBuilder(trimmed)
    if (inString) {
      if (escaped && out.isNotEmpty()) out.deleteCharAt(out.lastIndex)
      out.append('"')
    }
    while (out.isNotEmpty() && (out.last() == ',' || out.last() == ':' || out.last().isWhitespace())) {
      out.deleteCharAt(out.lastIndex)
    }
    if (out.isNotEmpty() && out.last() == '"' && stack.lastOrNull() == '}') {
      var idx = out.lastIndex - 1
      var openQuote = -1
      while (idx >= 0) {
        if (out[idx] == '"') {
          var slashes = 0
          var s = idx - 1
          while (s >= 0 && out[s] == '\\') {
            slashes++
            s--
          }
          if (slashes % 2 == 0) {
            openQuote = idx
            break
          }
        }
        idx--
      }
      if (openQuote > 0) {
        var before = openQuote - 1
        while (before >= 0 && out[before].isWhitespace()) before--
        if (before >= 0 && (out[before] == ',' || out[before] == '{')) {
          out.setLength(openQuote)
          while (out.isNotEmpty() && (out.last() == ',' || out.last().isWhitespace())) {
            out.deleteCharAt(out.lastIndex)
          }
        }
      }
    }
    for (i in stack.lastIndex downTo 0) out.append(stack[i])
    return out.toString()
  }

  fun parseFence(language: String, source: String): LatchUiDocument? {
    val lower = language.trim().lowercase(Locale.ROOT)
    val trimmed = source.trim()
    if (trimmed.isEmpty()) return null
    if (lower == "latch-widget") {
      if (source.toByteArray(Charsets.UTF_8).size > MAX_WIDGET_BYTES) return null
      if (trimmed.startsWith('{')) {
        val el = runCatching { JSON_PARSER.parseToJsonElement(trimmed) }.getOrNull() as? JsonObject ?: return null
        return decodeDocument(el, defaultKind = "widget")
      }
      val title = peekTitle(lower, trimmed) ?: "交互画布"
      return LatchUiDocument.Widget(id = null, title = title, summary = title, html = trimmed)
    }
    if (lower != "latch-ui" || source.toByteArray(Charsets.UTF_8).size > MAX_DECLARATIVE_BYTES) return null
    val el = runCatching { JSON_PARSER.parseToJsonElement(trimmed) }.getOrNull() as? JsonObject ?: return null
    return decodeDocument(el, defaultKind = "declarative")
  }

  fun parseStreaming(language: String, partialSource: String): LatchUiStreamResult {
    val lower = language.trim().lowercase(Locale.ROOT)
    val title = peekTitle(lower, partialSource)
    if (lower == "latch-widget") return LatchUiStreamResult(null, title)
    if (lower != "latch-ui" || partialSource.toByteArray(Charsets.UTF_8).size > MAX_DECLARATIVE_BYTES) {
      return LatchUiStreamResult(null, title)
    }
    val closed = autoClosePartialJson(partialSource) ?: return LatchUiStreamResult(null, title)
    val obj = runCatching { JSON_PARSER.parseToJsonElement(closed) }.getOrNull() as? JsonObject
      ?: return LatchUiStreamResult(null, title)
    val doc = decodeDocument(obj, defaultKind = "declarative", tolerateInvalidTail = true)
    return LatchUiStreamResult(doc, doc?.title ?: title)
  }

  fun decodeMcpApp(obj: JsonObject?): LatchUiMcpApp? {
    if (obj == null) return null
    val serverId = nonEmpty(obj["serverId"]) ?: return null
    val serverName = nonEmpty(obj["serverName"]) ?: return null
    val toolName = nonEmpty(obj["toolName"]) ?: return null
    val resourceUri = nonEmpty(obj["resourceUri"]) ?: return null
    if (!resourceUri.startsWith("ui://")) return null
    return LatchUiMcpApp(serverId, serverName, toolName, resourceUri, nonEmpty(obj["title"]))
  }

  fun decodeDocument(
    obj: JsonObject?,
    defaultKind: String = "declarative",
    tolerateInvalidTail: Boolean = false,
  ): LatchUiDocument? {
    if (obj == null) return null
    val kind = nonEmpty(obj["kind"]) ?: defaultKind
    obj["version"]?.let { v ->
      if (v !is JsonNull) {
        val num = (v as? JsonPrimitive)?.doubleOrNull
        if (num == null || num != 1.0) return null
      }
    }
    val id = nonEmpty(obj["id"])
    if (kind == "widget") {
      val title = nonEmpty(obj["title"]) ?: return null
      val html = nonEmpty(obj["html"]) ?: return null
      if (html.toByteArray(Charsets.UTF_8).size > MAX_WIDGET_BYTES) return null
      val summary = nonEmpty(obj["summary"]) ?: title
      val height = numOf(obj["height"])?.coerceIn(120.0, 720.0)
      return LatchUiDocument.Widget(id, title, summary, html, height)
    }
    if (kind != "declarative") return null
    val title = nonEmpty(obj["title"])
    val rawBlocks = obj["blocks"] as? JsonArray ?: return null
    val subtitle = nonEmpty(obj["subtitle"])
    val state = LinkedHashMap<String, LatchUiStateValue>()
    (obj["state"] as? JsonObject)?.let { rawState ->
      if (rawState.size > MAX_STATE_KEYS) return null
      for ((k, v) in rawState) {
        if (k in FORBIDDEN_KEYS || k.length > 64) return null
        val prim = v as? JsonPrimitive
        when {
          prim == null || v is JsonNull -> if (!tolerateInvalidTail) return null
          prim.isString -> state[k] = LatchUiStateValue.Str(prim.content)
          prim.booleanOrNull != null -> state[k] = LatchUiStateValue.Bool(prim.booleanOrNull!!)
          prim.doubleOrNull != null && prim.doubleOrNull!!.isFinite() -> state[k] = LatchUiStateValue.Num(prim.doubleOrNull!!)
          else -> if (!tolerateInvalidTail) return null
        }
      }
    }
    val total = intArrayOf(0)
    val blocks = decodeBlocks(rawBlocks, depth = 0, total = total, tolerateInvalidTail = tolerateInvalidTail) ?: return null
    if (blocks.isEmpty()) return null
    return LatchUiDocument.Declarative(id, title, subtitle, state, blocks)
  }

  private fun decodeBlocks(
    raw: JsonArray,
    depth: Int,
    total: IntArray,
    tolerateInvalidTail: Boolean,
  ): List<LatchUiBlock>? {
    if (depth > MAX_DEPTH) return null
    val out = ArrayList<LatchUiBlock>()
    for ((idx, el) in raw.withIndex()) {
      total[0]++
      if (total[0] > MAX_BLOCKS) return null
      val decoded = (el as? JsonObject)?.let { decodeBlock(it, depth, total) }
      if (decoded != null) {
        if (tolerateInvalidTail && idx == raw.lastIndex && decoded is LatchUiBlock.Table && decoded.rows.size >= 2 && decoded.rows.last().values.all { it == LatchUiTableCell.Empty }) {
          out.add(decoded.copy(rows = decoded.rows.dropLast(1)))
        } else {
          out.add(decoded)
        }
      } else if (tolerateInvalidTail && idx == raw.lastIndex) {
        (el as? JsonObject)?.let { salvageTailBlock(it, depth, total) }?.let(out::add)
        break
      } else {
        return null
      }
    }
    return out
  }

  /** Salvages completed leading rows/items/points inside a still-streaming tail block. */
  private fun salvageTailBlock(obj: JsonObject, depth: Int, total: IntArray): LatchUiBlock? {
    val type = nonEmpty(obj["type"]) ?: return null
    val listKeys = when (type) {
      "table" -> listOf("rows")
      "metrics", "facts", "list", "progress", "controls", "actions" -> listOf("items")
      "chart" -> listOf("columns", "rows", "points", "parts")
      else -> return null
    }
    for (key in listKeys) {
      val arr = obj[key] as? JsonArray ?: continue
      if (arr.size < 2) continue
      val patched = JsonObject(obj.toMutableMap().apply { put(key, JsonArray(arr.dropLast(1))) })
      val probe = intArrayOf(total[0])
      val decoded = decodeBlock(patched, depth, probe)
      if (decoded != null) {
        total[0] = probe[0]
        return decoded
      }
    }
    return null
  }

  private fun decodeBlock(obj: JsonObject, depth: Int, total: IntArray): LatchUiBlock? {
    val type = nonEmpty(obj["type"]) ?: return null
    val whenExpr = nonEmpty(obj["when"])
    return when (type) {
      "text" -> {
        val text = strOf(obj["text"]) ?: return null
        LatchUiBlock.Text(text, whenExpr)
      }
      "callout" -> {
        val text = strOf(obj["text"]) ?: return null
        LatchUiBlock.Callout(nonEmpty(obj["title"]), text, toneOf(obj["tone"]) ?: LatchUiTone.NEUTRAL, whenExpr)
      }
      "metrics" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 12) return null
        val items = arr.map { el ->
          val o = el as? JsonObject ?: return null
          LatchUiMetricItem(
            label = nonEmpty(o["label"]) ?: return null,
            value = nonEmpty(o["value"]) ?: return null,
            delta = nonEmpty(o["delta"]),
            trend = trendOf(o["trend"]),
            detail = nonEmpty(o["detail"]),
          )
        }
        LatchUiBlock.Metrics(items, whenExpr)
      }
      "facts" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 32) return null
        val items = arr.map { el ->
          val o = el as? JsonObject ?: return null
          LatchUiFactItem(
            label = nonEmpty(o["label"]) ?: return null,
            value = strOf(o["value"]) ?: return null,
            mono = boolOf(o["mono"]) == true,
            tone = toneOf(o["tone"]),
          )
        }
        LatchUiBlock.Facts(items, whenExpr)
      }
      "controls" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 12) return null
        val items = arr.map { el ->
          val o = el as? JsonObject ?: return null
          val ctype = nonEmpty(o["type"]) ?: return null
          val bind = nonEmpty(o["bind"]) ?: return null
          if (bind in FORBIDDEN_KEYS) return null
          val label = nonEmpty(o["label"]) ?: return null
          when (ctype) {
            "slider" -> {
              val min = numOf(o["min"]) ?: return null
              val max = numOf(o["max"]) ?: return null
              if (max <= min) return null
              val step = (numOf(o["step"]) ?: 1.0).coerceAtLeast(0.0001)
              LatchUiControlItem.Slider(bind, label, min, max, step, nonEmpty(o["unit"]))
            }
            "switch" -> LatchUiControlItem.Toggle(bind, label, nonEmpty(o["description"]))
            "segmented" -> {
              val opts = decodeOptions(o["options"] as? JsonArray) ?: return null
              if (opts.size < 2) return null
              LatchUiControlItem.Segmented(bind, label, opts)
            }
            "select" -> {
              val opts = decodeOptions(o["options"] as? JsonArray) ?: return null
              if (opts.isEmpty()) return null
              LatchUiControlItem.Select(bind, label, opts)
            }
            else -> return null
          }
        }
        LatchUiBlock.Controls(items, whenExpr)
      }
      "table" -> {
        val rawCols = obj["columns"] as? JsonArray ?: return null
        val rawRows = obj["rows"] as? JsonArray ?: return null
        if (rawCols.isEmpty() || rawCols.size > MAX_TABLE_COLUMNS || rawRows.size > MAX_TABLE_ROWS) return null
        val cols = rawCols.map { el ->
          val o = el as? JsonObject ?: return null
          LatchUiTableColumn(
            key = nonEmpty(o["key"]) ?: return null,
            label = nonEmpty(o["label"]) ?: return null,
            align = nonEmpty(o["align"]),
            numeric = boolOf(o["numeric"]) == true,
          )
        }
        val rows = rawRows.map { rowEl ->
          val ro = rowEl as? JsonObject ?: return null
          val map = LinkedHashMap<String, LatchUiTableCell>()
          for (col in cols) {
            val v = ro[col.key]
            val p = v as? JsonPrimitive
            map[col.key] = when {
              p == null || v is JsonNull -> LatchUiTableCell.Empty
              p.isString -> LatchUiTableCell.Str(p.content)
              p.booleanOrNull != null -> LatchUiTableCell.Bool(p.booleanOrNull!!)
              p.doubleOrNull != null -> LatchUiTableCell.Num(p.doubleOrNull!!)
              else -> LatchUiTableCell.Empty
            }
          }
          map
        }
        val sortable = boolOf(obj["sortable"]) != false
        val searchable = boolOf(obj["searchable"]) == true
        val selectBind = nonEmpty(obj["selectBind"])?.takeUnless { it in FORBIDDEN_KEYS }
        val selectKey = nonEmpty(obj["selectKey"])
        LatchUiBlock.Table(nonEmpty(obj["caption"]), cols, rows, sortable, searchable, selectBind, selectKey, whenExpr)
      }
      "chart" -> decodeChart(obj)?.let { LatchUiBlock.Chart(it, whenExpr) }
      "progress" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 16) return null
        val items = arr.map { el ->
          val o = el as? JsonObject ?: return null
          LatchUiProgressItem(
            label = nonEmpty(o["label"]) ?: return null,
            value = numOf(o["value"]) ?: return null,
            valueExpr = nonEmpty(o["valueExpr"]),
            max = (numOf(o["max"]) ?: 100.0).coerceAtLeast(0.0001),
            detail = nonEmpty(o["detail"]),
            tone = toneOf(o["tone"]),
          )
        }
        LatchUiBlock.Progress(items, whenExpr)
      }
      "list" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 64) return null
        val items = arr.map { el ->
          val o = el as? JsonObject ?: return null
          LatchUiListItem(
            title = nonEmpty(o["title"]) ?: return null,
            detail = nonEmpty(o["detail"]),
            badge = nonEmpty(o["badge"]),
            tone = toneOf(o["tone"]),
          )
        }
        LatchUiBlock.ListBlock(items, whenExpr)
      }
      "code" -> {
        val text = strOf(obj["text"]) ?: return null
        LatchUiBlock.Code(nonEmpty(obj["language"]), text, whenExpr)
      }
      "diff" -> {
        val newText = strOf(obj["newText"]) ?: return null
        val path = nonEmpty(obj["path"])
        if (path != null && !isSafeRelativePath(path)) return null
        LatchUiBlock.Diff(path, strOf(obj["oldText"]), newText, whenExpr)
      }
      "tabs" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 8) return null
        val items = arr.mapIndexed { idx, el ->
          val o = el as? JsonObject ?: return null
          val label = nonEmpty(o["label"]) ?: return null
          val sub = decodeBlocks(o["blocks"] as? JsonArray ?: return null, depth + 1, total, false) ?: return null
          LatchUiTabItem(nonEmpty(o["id"]) ?: "tab-$idx", label, sub)
        }
        LatchUiBlock.Tabs(items, whenExpr)
      }
      "collapse" -> {
        val title = nonEmpty(obj["title"]) ?: return null
        val sub = decodeBlocks(obj["blocks"] as? JsonArray ?: return null, depth + 1, total, false) ?: return null
        LatchUiBlock.Collapse(title, boolOf(obj["defaultOpen"]) == true, sub, whenExpr)
      }
      "actions" -> {
        val arr = obj["items"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 8) return null
        var primaries = 0
        val items = arr.mapIndexed { idx, el ->
          val o = el as? JsonObject ?: return null
          val label = nonEmpty(o["label"]) ?: return null
          val action = decodeAction(o["action"] as? JsonObject) ?: return null
          val variant = nonEmpty(o["variant"]) ?: "secondary"
          if (variant == "primary") primaries++
          if (primaries > 1) return null
          LatchUiActionItem(nonEmpty(o["id"]) ?: "act-$idx", label, variant, action)
        }
        LatchUiBlock.Actions(items, whenExpr)
      }
      "form" -> {
        val arr = obj["fields"] as? JsonArray ?: return null
        if (arr.isEmpty() || arr.size > 16) return null
        val fields = arr.mapIndexed { idx, el ->
          val o = el as? JsonObject ?: return null
          val label = nonEmpty(o["label"]) ?: return null
          val kind = when (nonEmpty(o["type"])) {
            "text" -> LatchUiFormFieldKind.TEXT
            "textarea" -> LatchUiFormFieldKind.TEXTAREA
            "number" -> LatchUiFormFieldKind.NUMBER
            "range" -> LatchUiFormFieldKind.RANGE
            "boolean" -> LatchUiFormFieldKind.BOOLEAN
            "select" -> LatchUiFormFieldKind.SELECT
            "multiselect" -> LatchUiFormFieldKind.MULTISELECT
            else -> return null
          }
          val opts = decodeOptions(o["options"] as? JsonArray).orEmpty()
          if ((kind == LatchUiFormFieldKind.SELECT || kind == LatchUiFormFieldKind.MULTISELECT) && opts.isEmpty()) return null
          val def = o["defaultValue"]
          LatchUiFormField(
            id = nonEmpty(o["id"]) ?: "field-$idx",
            label = label,
            kind = kind,
            placeholder = nonEmpty(o["placeholder"]),
            description = nonEmpty(o["description"]),
            required = boolOf(o["required"]) == true,
            defaultString = strOf(def),
            defaultNumber = numOf(def),
            defaultBool = boolOf(def),
            defaultList = (def as? JsonArray)?.mapNotNull(::strOf),
            min = numOf(o["min"]),
            max = numOf(o["max"]),
            step = numOf(o["step"]),
            options = opts,
          )
        }
        LatchUiBlock.Form(
          LatchUiFormBlock(
            title = nonEmpty(obj["title"]),
            submitLabel = nonEmpty(obj["submitLabel"]),
            submitMode = nonEmpty(obj["submitMode"]) ?: "fill-prompt",
            promptPrefix = nonEmpty(obj["promptPrefix"]),
            fields = fields,
          ),
          whenExpr,
        )
      }
      else -> null
    }
  }

  private fun decodeAction(obj: JsonObject?): LatchUiAction? {
    if (obj == null) return null
    return when (nonEmpty(obj["type"])) {
      "fill-prompt" -> nonEmpty(obj["prompt"])?.let(LatchUiAction::FillPrompt)
      "send-prompt" -> nonEmpty(obj["prompt"])?.let(LatchUiAction::SendPrompt)
      "copy" -> strOf(obj["text"])?.let(LatchUiAction::Copy)
      "open-file" -> nonEmpty(obj["path"])?.takeIf(::isSafeRelativePath)?.let(LatchUiAction::OpenFile)
      "open-url" -> nonEmpty(obj["url"])?.takeIf(::isSafeExternalUrl)?.let(LatchUiAction::OpenUrl)
      else -> null
    }
  }

  private fun decodeOptions(arr: JsonArray?): List<LatchUiOption>? {
    if (arr == null) return null
    return arr.map { el ->
      val p = el as? JsonPrimitive
      if (p != null && p.isString && p.content.isNotBlank()) {
        LatchUiOption(p.content, p.content)
      } else {
        val o = el as? JsonObject ?: return null
        LatchUiOption(nonEmpty(o["value"]) ?: return null, nonEmpty(o["label"]) ?: return null)
      }
    }
  }

  private fun decodeChart(obj: JsonObject): LatchUiChart? {
    val variant = nonEmpty(obj["variant"]) ?: return null
    val title = nonEmpty(obj["title"])
    val unit = nonEmpty(obj["unit"])
    val height = numOf(obj["height"])
    return when (variant) {
      "bar" -> {
        val series = (obj["series"] as? JsonArray)?.mapNotNull(::strOf).orEmpty()
        val rawCols = obj["columns"] as? JsonArray ?: return null
        if (series.isEmpty() || rawCols.isEmpty() || rawCols.size > 60) return null
        val cols = rawCols.map { el ->
          val o = el as? JsonObject ?: return null
          val exprs = decodeExprArray(o["valuesExpr"], series.size)
          val rawVals = (o["values"] as? JsonArray)?.mapNotNull(::numOf).orEmpty()
          val vals = when {
            rawVals.size == series.size -> rawVals
            exprs != null -> List(series.size) { 0.0 }
            else -> return null
          }
          LatchUiBarColumn(nonEmpty(o["key"]), nonEmpty(o["label"]) ?: return null, nonEmpty(o["title"]), vals, exprs)
        }
        LatchUiChart.Bar(title, unit, series, cols, height)
      }
      "bar-rows" -> {
        val rawRows = obj["rows"] as? JsonArray ?: return null
        if (rawRows.isEmpty() || rawRows.size > 40) return null
        val rows = rawRows.map { el ->
          val o = el as? JsonObject ?: return null
          val expr = nonEmpty(o["valueExpr"])
          val v = numOf(o["value"]) ?: if (expr != null) 0.0 else return null
          LatchUiBarRow(nonEmpty(o["label"]) ?: return null, v, nonEmpty(o["detail"]), expr)
        }
        LatchUiChart.BarRows(title, unit, rows)
      }
      "line" -> {
        val series = (obj["series"] as? JsonArray)?.mapNotNull(::strOf).orEmpty()
        val rawPts = obj["points"] as? JsonArray ?: return null
        if (series.isEmpty() || rawPts.isEmpty() || rawPts.size > 120) return null
        val pts = rawPts.map { el ->
          val o = el as? JsonObject ?: return null
          val exprs = decodeExprArray(o["valuesExpr"], series.size)
          val rawVals = (o["values"] as? JsonArray)?.mapNotNull(::numOf).orEmpty()
          val vals = when {
            rawVals.size == series.size -> rawVals
            exprs != null -> List(series.size) { 0.0 }
            else -> return null
          }
          LatchUiLinePoint(nonEmpty(o["label"]) ?: return null, nonEmpty(o["title"]), vals, exprs)
        }
        LatchUiChart.Line(title, unit, series, pts, height)
      }
      "share" -> {
        val rawParts = obj["parts"] as? JsonArray ?: return null
        if (rawParts.isEmpty() || rawParts.size > 24) return null
        val parts = rawParts.map { el ->
          val o = el as? JsonObject ?: return null
          val expr = nonEmpty(o["valueExpr"])
          val v = numOf(o["value"]) ?: if (expr != null) 0.0 else return null
          if (v < 0) return null
          LatchUiSharePart(nonEmpty(o["label"]) ?: return null, v, expr)
        }
        LatchUiChart.Share(title, unit, parts)
      }
      "heat" -> {
        val cols = (obj["columns"] as? JsonArray)?.mapNotNull(::strOf).orEmpty()
        val rawRows = obj["rows"] as? JsonArray ?: return null
        if (cols.isEmpty() || cols.size > 24 || rawRows.isEmpty() || rawRows.size > 24) return null
        val rows = rawRows.map { el ->
          val o = el as? JsonObject ?: return null
          val exprs = decodeExprArray(o["cellsExpr"], cols.size)
          val rawCells = (o["cells"] as? JsonArray)?.mapNotNull(::numOf).orEmpty()
          val cells = when {
            rawCells.size == cols.size -> rawCells
            exprs != null -> List(cols.size) { 0.0 }
            else -> return null
          }
          LatchUiHeatRow(nonEmpty(o["label"]) ?: return null, cells, exprs)
        }
        LatchUiChart.Heat(title, unit, cols, rows)
      }
      else -> null
    }
  }

  private fun decodeExprArray(el: JsonElement?, expectedSize: Int): List<String>? {
    val arr = el as? JsonArray ?: return null
    if (arr.size != expectedSize) return null
    return arr.map { item -> nonEmpty(item) ?: return null }
  }

  private fun strOf(el: JsonElement?): String? {
    val p = el as? JsonPrimitive ?: return null
    return if (p.isString) p.content else null
  }

  private fun nonEmpty(el: JsonElement?): String? = strOf(el)?.trim()?.takeIf { it.isNotEmpty() }

  private fun numOf(el: JsonElement?): Double? {
    val p = el as? JsonPrimitive ?: return null
    if (p.isString) return null
    return p.doubleOrNull?.takeIf { it.isFinite() }
  }

  private fun boolOf(el: JsonElement?): Boolean? {
    val p = el as? JsonPrimitive ?: return null
    if (p.isString) return null
    return p.booleanOrNull
  }

  private fun toneOf(el: JsonElement?): LatchUiTone? = when (nonEmpty(el)) {
    "neutral" -> LatchUiTone.NEUTRAL
    "ok" -> LatchUiTone.OK
    "warn" -> LatchUiTone.WARN
    "error" -> LatchUiTone.ERROR
    else -> null
  }

  private fun trendOf(el: JsonElement?): LatchUiTrend? = when (nonEmpty(el)) {
    "up" -> LatchUiTrend.UP
    "down" -> LatchUiTrend.DOWN
    "neutral" -> LatchUiTrend.NEUTRAL
    else -> null
  }
}

/** Pure zero-`eval` recursive-descent expression engine matching `@latch-code/protocol`. */
object LatchUiExpression {
  private const val MAX_LEN = 256
  private const val MAX_STEPS = 256
  private val FORBIDDEN = setOf("__proto__", "prototype", "constructor")

  fun evaluate(expression: String, state: Map<String, LatchUiStateValue>): LatchUiStateValue? {
    if (expression.length > MAX_LEN) return null
    val tokens = tokenize(expression.trim().removeSurrounding("{{", "}}")) ?: return null
    if (tokens.isEmpty()) return null
    val parser = Parser(tokens, state)
    val value = parser.parseTernary() ?: return null
    return if (parser.isAtEnd) value else null
  }

  fun evaluateCondition(condition: String?, state: Map<String, LatchUiStateValue>): Boolean {
    if (condition.isNullOrBlank()) return true
    return evaluate(condition, state)?.asBool() == true
  }

  fun resolveChartNumber(
    fallback: Double,
    expr: String?,
    state: Map<String, LatchUiStateValue>,
    allowNegative: Boolean = false,
  ): Double {
    val n = expr?.let { evaluate(it, state)?.asDouble() }
    if (n != null && n.isFinite()) return if (allowNegative) n else n.coerceAtLeast(0.0)
    return if (allowNegative) fallback else fallback.coerceAtLeast(0.0)
  }

  fun resolveChartNumbers(
    fallback: List<Double>,
    exprs: List<String>?,
    state: Map<String, LatchUiStateValue>,
    allowNegative: Boolean = false,
  ): List<Double> {
    if (exprs.isNullOrEmpty()) return fallback
    return exprs.mapIndexed { idx, expr ->
      val fb = fallback.getOrElse(idx) { 0.0 }
      resolveChartNumber(fb, expr, state, allowNegative)
    }
  }

  fun resolveTemplate(template: String, state: Map<String, LatchUiStateValue>): String {
    if (!template.contains("{{")) return template
    val out = StringBuilder(template.length)
    var pos = 0
    var count = 0
    while (pos < template.length && count < 32) {
      val open = template.indexOf("{{", pos)
      if (open < 0) {
        out.append(template, pos, template.length)
        return out.toString()
      }
      out.append(template, pos, open)
      val close = template.indexOf("}}", open + 2)
      if (close < 0) {
        out.append(template, open, template.length)
        return out.toString()
      }
      val expr = template.substring(open + 2, close).trim()
      evaluate(expr, state)?.let { out.append(it.displayString()) }
      pos = close + 2
      count++
    }
    if (pos < template.length) out.append(template, pos, template.length)
    return out.toString()
  }

  private sealed interface Token {
    data class Num(val v: Double) : Token
    data class Str(val v: String) : Token
    data class Ident(val v: String) : Token
    data class Op(val v: String) : Token
    data object LParen : Token
    data object RParen : Token
    data object Comma : Token
    data object Question : Token
    data object Colon : Token
  }

  private fun tokenize(src: String): List<Token>? {
    val tokens = ArrayList<Token>()
    var i = 0
    val n = src.length
    while (i < n) {
      val c = src[i]
      if (c.isWhitespace()) { i++; continue }
      when (c) {
        '(' -> { tokens.add(Token.LParen); i++; continue }
        ')' -> { tokens.add(Token.RParen); i++; continue }
        ',' -> { tokens.add(Token.Comma); i++; continue }
        '?' -> { tokens.add(Token.Question); i++; continue }
        ':' -> { tokens.add(Token.Colon); i++; continue }
      }
      if (c == '"' || c == '\'') {
        val quote = c
        i++
        val buf = StringBuilder()
        var closed = false
        while (i < n) {
          if (src[i] == '\\' && i + 1 < n) {
            buf.append(src[i + 1]); i += 2
          } else if (src[i] == quote) {
            closed = true; i++; break
          } else {
            buf.append(src[i]); i++
          }
        }
        if (!closed) return null
        tokens.add(Token.Str(buf.toString()))
        continue
      }
      if (c.isDigit() || (c == '.' && i + 1 < n && src[i + 1].isDigit())) {
        val start = i
        var dot = false
        while (i < n && (src[i].isDigit() || (!dot && src[i] == '.'))) {
          if (src[i] == '.') dot = true
          i++
        }
        val num = src.substring(start, i).toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
        tokens.add(Token.Num(num))
        continue
      }
      if (c.isLetter() || c == '_') {
        val start = i
        while (i < n && (src[i].isLetterOrDigit() || src[i] == '_')) i++
        tokens.add(Token.Ident(src.substring(start, i)))
        continue
      }
      if (i + 1 < n) {
        val two = src.substring(i, i + 2)
        if (two == "==" || two == "!=" || two == "<=" || two == ">=" || two == "&&" || two == "||") {
          tokens.add(Token.Op(two)); i += 2; continue
        }
      }
      if (c in "+-*/%<>!") {
        tokens.add(Token.Op(c.toString())); i++; continue
      }
      return null
    }
    return tokens
  }

  private class Parser(private val tokens: List<Token>, private val state: Map<String, LatchUiStateValue>) {
    private var idx = 0
    private var steps = 0

    val isAtEnd: Boolean get() = idx >= tokens.size
    private val current: Token? get() = if (idx < tokens.size) tokens[idx] else null

    private fun tick(): Boolean {
      steps++
      return steps <= MAX_STEPS
    }

    fun parseTernary(): LatchUiStateValue? {
      if (!tick()) return null
      val cond = parseOr() ?: return null
      if (current == Token.Question) {
        idx++
        val t = parseTernary() ?: return null
        if (current != Token.Colon) return null
        idx++
        val f = parseTernary() ?: return null
        return if (cond.asBool()) t else f
      }
      return cond
    }

    private fun parseOr(): LatchUiStateValue? {
      var left = parseAnd() ?: return null
      while (current == Token.Op("||")) {
        if (!tick()) return null
        idx++
        val right = parseAnd() ?: return null
        left = LatchUiStateValue.Bool(left.asBool() || right.asBool())
      }
      return left
    }

    private fun parseAnd(): LatchUiStateValue? {
      var left = parseEq() ?: return null
      while (current == Token.Op("&&")) {
        if (!tick()) return null
        idx++
        val right = parseEq() ?: return null
        left = LatchUiStateValue.Bool(left.asBool() && right.asBool())
      }
      return left
    }

    private fun parseEq(): LatchUiStateValue? {
      var left = parseCmp() ?: return null
      while (current == Token.Op("==") || current == Token.Op("!=")) {
        if (!tick()) return null
        val isEq = current == Token.Op("==")
        idx++
        val right = parseCmp() ?: return null
        val eq = left == right
        left = LatchUiStateValue.Bool(if (isEq) eq else !eq)
      }
      return left
    }

    private fun parseCmp(): LatchUiStateValue? {
      var left = parseAdd() ?: return null
      while (true) {
        val op = (current as? Token.Op)?.v ?: break
        if (op != "<" && op != "<=" && op != ">" && op != ">=") break
        if (!tick()) return null
        idx++
        val right = parseAdd() ?: return null
        val a = left.asDouble() ?: return null
        val b = right.asDouble() ?: return null
        left = LatchUiStateValue.Bool(
          when (op) {
            "<" -> a < b
            "<=" -> a <= b
            ">" -> a > b
            else -> a >= b
          },
        )
      }
      return left
    }

    private fun parseAdd(): LatchUiStateValue? {
      var left = parseMul() ?: return null
      while (current == Token.Op("+") || current == Token.Op("-")) {
        if (!tick()) return null
        val isAdd = current == Token.Op("+")
        idx++
        val right = parseMul() ?: return null
        left = if (isAdd && (left is LatchUiStateValue.Str || right is LatchUiStateValue.Str)) {
          LatchUiStateValue.Str(left.displayString() + right.displayString())
        } else {
          val a = left.asDouble() ?: return null
          val b = right.asDouble() ?: return null
          val res = if (isAdd) a + b else a - b
          if (!res.isFinite()) return null
          LatchUiStateValue.Num(res)
        }
      }
      return left
    }

    private fun parseMul(): LatchUiStateValue? {
      var left = parseUnary() ?: return null
      while (true) {
        val op = (current as? Token.Op)?.v ?: break
        if (op != "*" && op != "/" && op != "%") break
        if (!tick()) return null
        idx++
        val right = parseUnary() ?: return null
        val a = left.asDouble() ?: return null
        val b = right.asDouble() ?: return null
        val res = when (op) {
          "*" -> a * b
          "/" -> if (b == 0.0) 0.0 else a / b
          else -> if (b == 0.0) 0.0 else a % b
        }
        if (!res.isFinite()) return null
        left = LatchUiStateValue.Num(res)
      }
      return left
    }

    private fun parseUnary(): LatchUiStateValue? {
      if (!tick()) return null
      if (current == Token.Op("!")) {
        idx++
        return parseUnary()?.let { LatchUiStateValue.Bool(!it.asBool()) }
      }
      if (current == Token.Op("-")) {
        idx++
        return parseUnary()?.asDouble()?.let { LatchUiStateValue.Num(-it) }
      }
      if (current == Token.Op("+")) {
        idx++
        return parseUnary()?.asDouble()?.let { LatchUiStateValue.Num(it) }
      }
      return parsePrimary()
    }

    private fun parsePrimary(): LatchUiStateValue? {
      if (!tick()) return null
      return when (val tok = current) {
        is Token.Num -> { idx++; LatchUiStateValue.Num(tok.v) }
        is Token.Str -> { idx++; LatchUiStateValue.Str(tok.v) }
        Token.LParen -> {
          idx++
          val inner = parseTernary() ?: return null
          if (current != Token.RParen) return null
          idx++
          inner
        }
        is Token.Ident -> {
          idx++
          when (tok.v) {
            "true" -> LatchUiStateValue.Bool(true)
            "false" -> LatchUiStateValue.Bool(false)
            in FORBIDDEN -> null
            else -> if (current == Token.LParen) {
              idx++
              val args = ArrayList<LatchUiStateValue>()
              if (current != Token.RParen) {
                while (true) {
                  val arg = parseTernary() ?: return null
                  args.add(arg)
                  if (current == Token.Comma) idx++ else break
                  if (args.size > 8) return null
                }
              }
              if (current != Token.RParen) return null
              idx++
              callBuiltin(tok.v, args)
            } else {
              state[tok.v]
            }
          }
        }
        else -> null
      }
    }

    private fun callBuiltin(name: String, args: List<LatchUiStateValue>): LatchUiStateValue? {
      val nums = args.mapNotNull { it.asDouble() }
      return when (name) {
        "min" -> if (nums.size == args.size) nums.minOrNull()?.let(LatchUiStateValue::Num) else null
        "max" -> if (nums.size == args.size) nums.maxOrNull()?.let(LatchUiStateValue::Num) else null
        "round" -> nums.firstOrNull()?.let { v ->
          val digits = (nums.getOrNull(1)?.toInt() ?: 0).coerceIn(0, 6)
          val factor = 10.0.pow(digits)
          LatchUiStateValue.Num(round(v * factor) / factor)
        }
        "floor" -> nums.firstOrNull()?.let { LatchUiStateValue.Num(floor(it)) }
        "ceil" -> nums.firstOrNull()?.let { LatchUiStateValue.Num(ceil(it)) }
        "abs" -> nums.firstOrNull()?.let { LatchUiStateValue.Num(abs(it)) }
        "clamp" -> if (nums.size == 3) LatchUiStateValue.Num(nums[0].coerceIn(nums[1], nums[2])) else null
        "pow" -> if (nums.size == 2) {
          val r = nums[0].pow(nums[1].coerceIn(-100.0, 100.0))
          if (r.isFinite()) LatchUiStateValue.Num(r) else null
        } else null
        "fmt" -> nums.firstOrNull()?.let { v ->
          val digits = nums.getOrNull(1)?.toInt()?.coerceIn(0, 4) ?: if (v == floor(v)) 0 else 2
          val pattern = if (digits == 0) "#,##0" else "#,##0." + "0".repeat(digits)
          val df = DecimalFormat(pattern, DecimalFormatSymbols(Locale.US))
          LatchUiStateValue.Str(df.format(v))
        }
        else -> null
      }
    }
  }
}
