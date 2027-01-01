package codes.latch.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** What became of a tool call, as its message says it and in the browser's words (`shownToolState` in `apps/web/src/conversation.ts`). */
enum class ToolState(private val zh: String, private val en: String) {
  QUEUED("排队中", "Queued"),
  WAITING("需要你", "Needs you"),
  RUNNING("运行中", "Running"),
  COMPLETED("完成", "Done"),
  FAILED("失败", "Failed"),
  CANCELLED("已取消", "Cancelled"),
  REJECTED("已拒绝", "Denied"),
  EXPIRED("已过期", "Expired"),
  BLOCKED("拦下", "Blocked"),
  INTERRUPTED("已中断", "Interrupted"),
  UNKNOWN("结果未知", "Outcome unknown"),
  ;

  fun words(isZh: Boolean): String = if (isZh) zh else en

  companion object {
    private const val REJECTED_CODE = "APPROVAL_REJECTED:"

    /** A state no version of the Host has named is not taken for done. */
    fun reported(word: String?): ToolState = when (word) {
      null, "completed", "done" -> COMPLETED
      "queued" -> QUEUED
      "awaiting-approval" -> WAITING
      "running" -> RUNNING
      "failed" -> FAILED
      "cancelled" -> CANCELLED
      else -> UNKNOWN
    }

    /** [report]: the call's output as it is stored, with the runtime's codes. */
    internal fun of(message: JsonObject, report: String): ToolState {
      val reported = reported(message["state"]?.strOrNull())
      if (reported != FAILED && reported != CANCELLED) return reported
      val tool = message["tool"] as? JsonObject
      val blocked = tool?.get("blocked") is JsonObject
      val judged = tool?.get("judged") as? JsonObject
      // A review that came to no or to a denying verdict reports itself failed: that is a verdict, not a failure.
      val review = judged != null && judged["outcome"]?.strOrNull() != "unasked" && !judged.says("own") && !blocked
      val decision = (tool?.get("decision") as? JsonObject)?.get("outcome")?.strOrNull()
      val kept = message["startedAt"]?.strOrNull() == null
      return when {
        reported == FAILED && review -> COMPLETED
        reported == FAILED && blocked -> BLOCKED
        message.says("interrupted") -> INTERRUPTED
        kept && decision == "rejected" -> REJECTED
        kept && decision == "expired" -> EXPIRED
        kept && decision == "cancelled" -> CANCELLED
        kept && decision == null && reported == FAILED && report.startsWith(REJECTED_CODE) -> REJECTED
        reported == FAILED && "TOOL_OUTCOME_UNKNOWN" in report -> UNKNOWN
        else -> reported
      }
    }

    private fun JsonObject.says(key: String) = (get(key) as? JsonPrimitive)?.booleanOrNull == true

    /** The runtime's codes are part of a stored output and not for a person. */
    private val codes = Regex("(^|\\n\\n)(?:TOOL_[A-Z_]+|QUESTION_CLOSED):[^\\S\\n]*")

    internal fun withoutCode(report: String): String = when {
      report.startsWith(REJECTED_CODE) -> withoutCode(report.removePrefix(REJECTED_CODE).trimStart())
      "TOOL_" in report || "QUESTION_CLOSED" in report -> report.replace(codes, "$1")
      else -> report
    }

    /** What the call reported. The text of a row that reports nothing only repeats what was called. */
    internal fun report(message: JsonObject, text: String): String {
      val tool = message["tool"] as? JsonObject
      tool?.get("output")?.strOrNull()?.let { return it }
      if (reported(message["state"]?.strOrNull()) in setOf(QUEUED, WAITING, RUNNING)) return ""
      val title = tool?.get("title")?.strOrNull()
      val input = tool?.get("input")?.strOrNull()
      return if (text == title || text == input || title != null && input != null && text == "$title · $input") "" else text
    }
  }
}

/** When a call ran, in epoch milliseconds: from its start, after any approval, to its end or still going. */
data class ToolTime(val start: Long, val end: Long?) {
  /** Under a second is not worth saying. A call that goes on counts whole seconds. */
  fun words(now: Long, isZh: Boolean): String? {
    val ms = (end ?: now) - start
    val seconds = ms / 1000
    return when {
      ms < 1000 -> null
      seconds < 60 -> {
        val tenth = ms / 100 % 10
        val shown = if (end != null && seconds < 10 && tenth > 0) "$seconds.$tenth" else "$seconds"
        if (isZh) "$shown 秒" else "$shown s"
      }
      seconds < 3600 -> if (isZh) "${seconds / 60} 分 ${seconds % 60} 秒" else "${seconds / 60} min ${seconds % 60} s"
      else -> if (isZh) "${seconds / 3600} 小时 ${seconds % 3600 / 60} 分" else "${seconds / 3600} h ${seconds % 3600 / 60} min"
    }
  }

  companion object {
    /** A call without a start is timed from its row, unless an approval was asked: that time is the wait for a person. */
    internal fun of(message: JsonObject, state: ToolState): ToolTime? {
      if (state == ToolState.QUEUED || state == ToolState.WAITING) return null
      val started = FastTime.parseIsoEpochMs(message["startedAt"]?.strOrNull())
      val asked = (message["tool"] as? JsonObject)?.get("decision") is JsonObject
      if (started == null && (asked || state == ToolState.REJECTED || state == ToolState.BLOCKED)) return null
      val start = started ?: FastTime.parseIsoEpochMs(message["createdAt"]?.strOrNull()) ?: return null
      val end = FastTime.parseIsoEpochMs(message["completedAt"]?.strOrNull())
      return if (end == null && state != ToolState.RUNNING) null else ToolTime(start, end)
    }
  }
}

/**
 * What a row shows of an output until it is opened: all of a short one, else its first two lines, how many follow and
 * its last six. Read from both ends, so a long output costs no more than a short one.
 */
data class OutputPreview(val head: String, val hidden: Int, val tail: String) {
  companion object {
    private const val HEAD_LINES = 2
    private const val TAIL_LINES = 6
    /** More than a phone shows of a line that does not wrap. */
    private const val LINE_CHARACTERS = 400

    fun of(output: String): OutputPreview {
      val text = output.trimEnd('\n')
      var headEnd = -1
      repeat(HEAD_LINES) {
        headEnd = text.indexOf('\n', headEnd + 1)
        if (headEnd < 0) return OutputPreview(short(text), 0, "")
      }
      var tailStart = text.length
      repeat(TAIL_LINES) {
        tailStart = text.lastIndexOf('\n', tailStart - 1)
        if (tailStart <= headEnd) return OutputPreview(short(text), 0, "")
      }
      val hidden = (headEnd + 1..tailStart).count { text[it] == '\n' }
      // The note about a single line would take that line's place.
      if (hidden == 1) return OutputPreview(short(text), 0, "")
      return OutputPreview(short(text.substring(0, headEnd)), hidden, short(text.substring(tailStart + 1)))
    }

    private fun short(lines: String) = lines.split('\n').joinToString("\n") { AnsiParser.lastWrite(it).take(LINE_CHARACTERS) }
  }
}
