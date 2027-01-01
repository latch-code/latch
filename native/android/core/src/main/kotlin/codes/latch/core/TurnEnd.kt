package codes.latch.core

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/**
 * How the latest turn of a session at rest ended, and what leads on from it. The one place that decides, by the rules of
 * the web (`canPickUp`, `runEndLine`, `failureAction`, `resendWarning`).
 */
data class TurnEnd(
  /** The `Message.id` that opened the turn. */
  val turn: String,
  val interrupted: Boolean,
  /** The run took more than a plain answer. What it says stands in place of the turn's own failure. */
  val run: Run?,
  val code: String?,
  /** When the limit behind a failure ends. */
  val resetsAt: Long?,
  /** The turn was cut off or failed with something to go on from. */
  val pickUp: Boolean,
  /** The person's words of the turn. Null: nobody wrote any, and nothing can be sent from here. */
  val resend: String?,
  val effects: Effects,
  /** The last message, up to which a new session takes the conversation along. */
  val upTo: String,
) {
  enum class Reason(val key: String) {
    EXITED("process-exited"), FORCED("forced-stop"), RESTARTED("host-stopped"), TURN_ENDED("turn-ended"), LOGIN("login-required")
  }

  data class Run(val reason: Reason, val unknown: Int, val checked: Boolean) {
    val retry: Boolean get() = when (reason) {
      Reason.EXITED, Reason.RESTARTED, Reason.LOGIN -> true
      Reason.FORCED -> unknown > 0 && checked
      Reason.TURN_ENDED -> false
    }

    fun words(harness: String, isZh: Boolean): String {
      val uncertain = when {
        unknown == 0 -> ""
        isZh -> " · 这 $unknown 条命令结果未知" + if (checked) " · 已核对" else "，请核对"
        else -> " · " + count(unknown, "command with unknown outcome", "commands with unknown outcomes") +
          if (checked) " · Reviewed" else ". Review the results"
      }
      return when (reason) {
        Reason.EXITED -> if (isZh) "$harness 已退出 · 这一轮没有完成$uncertain" else "$harness exited · This turn didn’t finish$uncertain"
        Reason.FORCED -> if (isZh) "已强制停止$uncertain" else "Force stopped$uncertain"
        Reason.RESTARTED -> if (isZh) "Latch 重启时中断$uncertain" else "Interrupted when Latch restarted$uncertain"
        Reason.TURN_ENDED -> if (isZh) "$harness 结束了这一轮$uncertain" else "$harness ended this turn$uncertain"
        Reason.LOGIN -> if (isZh) "$harness 还没登录 · 登录后重试" else "$harness isn’t signed in · Sign in and retry"
      }
    }
  }

  /** What sending the turn again may repeat. */
  data class Effects(val edits: Int = 0, val commands: Int = 0, val others: Int = 0, val unknown: Int = 0) {
    fun warning(isZh: Boolean): String? {
      val done = edits + commands + others
      if (done == 0 && unknown == 0) return null
      val parts = listOfNotNull(
        if (done == 0) null else listOfNotNull(
          if (edits == 0) null else if (isZh) "修改 $edits 个文件" else "Changed " + count(edits, "file", "files"),
          if (commands == 0) null else if (isZh) "运行 $commands 条命令" else "Ran " + count(commands, "command", "commands"),
          if (others == 0) null else if (isZh) "调用 $others 次其他工具" else "Called " + count(others, "other tool", "other tools"),
        ).let {
          if (isZh) "上一次已经执行了 $done 个操作：${it.joinToString("、")}。"
          else "Last time, ${count(done, "action", "actions")} ran: ${if (it.size < 3) it.joinToString(" and ") else it.dropLast(1).joinToString(", ") + ", and " + it.last()}."
        },
        if (unknown == 0) null
        else if (isZh) "上一次有 $unknown 个操作结果未知，可能已经执行。"
        else "Last time, ${count(unknown, "action had an unknown outcome", "actions had unknown outcomes")} and may have run.",
        if (isZh) "重新发送后，Harness 可能再次执行它们。" else "The Harness may run them again if you resend.",
      )
      return parts.joinToString(if (isZh) "" else " ")
    }
  }

  /** What this device and its Host can do from here. */
  data class Can(
    val send: Boolean,
    /** Another model can be chosen here. */
    val choose: Boolean = false,
    /** A new session may take the conversation along. */
    val fork: Boolean = false,
    /** A message may wait for a time, and none does yet. */
    val later: Boolean = false,
  )

  enum class Step { CHOOSE, PICK_UP, RETRY, NEW_SESSION, GO_ON }

  /** `at`: sent then, not now. */
  data class Way(val step: Step, val at: Long? = null)

  fun ways(can: Can, now: Long): List<Way> {
    val again = if (can.send && resend != null) Step.RETRY else null
    val onward = if (again != null && pickUp) Step.PICK_UP else null
    if (run != null) {
      val login = run.reason == Reason.LOGIN
      return listOfNotNull(onward.takeIf { run.retry && !login }, again.takeIf { run.retry }, Step.NEW_SESSION.takeIf { can.fork && !login })
        .map { Way(it) }
    }
    return when {
      code in settledElsewhere -> emptyList()
      code in needNewSession && can.fork -> listOf(Way(Step.NEW_SESSION))
      code == "model-incomplete" && again != null -> listOf(Way(Step.GO_ON))
      code == "usage-limited" -> listOfNotNull(
        if (can.choose) Way(Step.CHOOSE) else null,
        resetsAt?.takeIf { can.later && it > now }?.let { at -> (onward ?: again)?.let { Way(it, at) } },
        onward?.let { Way(it) },
        again?.takeIf { !can.choose || onward == null }?.let { Way(it) },
      )
      else -> listOfNotNull(onward, again).map { Way(it) }
    }
  }

  fun label(way: Way, now: Long, isZh: Boolean, zone: ZoneId = ZoneId.systemDefault()): String {
    val words = when (way.step) {
      Step.CHOOSE -> if (isZh) "换个模型" else "Choose another model"
      Step.PICK_UP -> if (isZh) "继续" else "Continue"
      Step.RETRY -> if (isZh) "重试" else "Retry"
      Step.NEW_SESSION -> if (isZh) "在新会话中继续" else "Continue in new session"
      Step.GO_ON -> if (isZh) "继续生成" else "Continue generating"
    }
    val at = way.at ?: return words
    return if (isZh) LimitTime.clock(at, now, true, zone) + " " + words else words + " " + LimitTime.clock(at, now, false, zone)
  }

  /** The words a way sends, if it sends any. */
  fun prompt(step: Step, isZh: Boolean): String? = when (step) {
    Step.PICK_UP -> if (isZh) "接着做刚才被打断的这一轮。先核对已经做完的部分，再做剩下的，不要重复已经做过的操作。"
      else "Pick up the turn that was cut off. First check what is already done, then do what is left, without repeating any of it."
    Step.RETRY -> resend
    Step.GO_ON -> "请紧接上一条输出截断处继续完成，不要重复已经输出的内容。"
    Step.CHOOSE, Step.NEW_SESSION -> null
  }

  companion object {
    /** These name their own way on elsewhere, or nothing can be sent here. */
    private val settledElsewhere = setOf("workspace-changed", "session-read-only", "agent-deleted")
    private val needNewSession =
      setOf("context-full", "harness-session-lost", "permission-drift", "project-config-changed", "l3-confirmation-missing")
    private val harmless = setOf("read", "search", "think", "fetch")
    private const val CHANGE_NOTE = "[Latch] "

    /** `messages`: the rows at hand, oldest first. Null while the session runs, after a plain answer, or without the turn's beginning. */
    fun read(detail: JsonObject, messages: List<JsonObject>): TurnEnd? {
      val summary = detail["summary"] as? JsonObject ?: return null
      val status = summary["status"]?.strOrNull()
      if (status == "running" || status == "waiting-approval") return null
      val start = messages.indexOfLast(::opensTurn)
      val opener = messages.getOrNull(start) ?: return null
      val replies = messages.subList(start + 1, messages.size)
      val run = readRun(summary)
      val note = replies.lastOrNull(::isFailureNote)
      val ended = summary["runOutcome"]?.strOrNull() ?: status
      val interrupted = ended == "interrupted"
      // What the person stopped has come to its end, and a plain answer too.
      if (run == null && !interrupted && ended != "failed" && (note == null || ended == "cancelled")) return null
      return TurnEnd(
        turn = opener["id"]?.strOrNull() ?: return null,
        interrupted = interrupted,
        run = run,
        code = note?.get("errorCode")?.strOrNull(),
        resetsAt = FastTime.parseIsoEpochMs(note?.get("resetsAt")?.strOrNull()),
        pickUp = ("runEnd" in summary || ended == "failed" || interrupted) && replies.any {
          val role = it["role"]?.strOrNull()
          role == "tool" || role == "assistant" && !it["text"]?.strOrNull().isNullOrBlank()
        },
        resend = if (OwnTurnCause.of(opener) != null) null else resendText(opener).takeIf { it.isNotBlank() },
        effects = effects(replies),
        upTo = (replies.lastOrNull() ?: opener)["id"]?.strOrNull() ?: return null,
      )
    }

    /** A failure the Host noted in the conversation, not one of a tool. */
    fun isFailureNote(message: JsonObject): Boolean =
      message["role"] == JsonPrimitive("system") && message["state"] == JsonPrimitive("failed")

    private fun opensTurn(message: JsonObject) =
      OwnTurnCause.of(message) != null || message["role"] == JsonPrimitive("user") && message["steered"] != JsonPrimitive(true)

    private fun readRun(summary: JsonObject): Run? {
      val end = summary["runEnd"] as? JsonObject ?: return null
      val reason = end["reason"]?.strOrNull()?.let { key -> Reason.entries.firstOrNull { it.key == key } } ?: return null
      val unknown = (end["unknownResultCount"] as? JsonPrimitive)?.intOrNull
        ?: (end["unknownResults"] as? JsonArray)?.size ?: 0
      if (reason == Reason.TURN_ENDED && unknown == 0) return null
      val board = summary["board"] as? JsonObject
      return Run(reason, unknown, checked = board != null && board["reason"] != JsonPrimitive("unknown"))
    }

    /** The person's words, without the conversation or the note the Host put in front of them. */
    private fun resendText(message: JsonObject): String {
      val fork = message["forkContext"] as? JsonObject
      // What a text fork carried along stays: the Harness may never have received it.
      val carried = if (fork != null && message["nativeFork"] == JsonPrimitive(true) && fork["moved"] != JsonPrimitive(true)) fork
        else message["importContext"] as? JsonObject
      val text = message["text"]?.strOrNull().orEmpty()
      val own = text.substring(((carried?.get("prefixLength") as? JsonPrimitive)?.intOrNull ?: 0).coerceIn(0, text.length))
      return if (own.startsWith(CHANGE_NOTE)) own.substringAfter("\n\n", "") else own
    }

    private fun effects(replies: List<JsonObject>): Effects {
      var edits = 0
      var commands = 0
      var others = 0
      var unknown = 0
      for (message in replies) {
        if (message["role"] != JsonPrimitive("tool")) continue
        val tool = message["tool"] as? JsonObject
        val kind = tool?.get("kind")?.strOrNull()
        val state = message["state"]?.strOrNull()
        if (kind in harmless || state == null || state == "queued" || state == "awaiting-approval") continue
        val output = tool?.get("output")?.strOrNull() ?: message["text"]?.strOrNull().orEmpty()
        if (neverRan(message, tool, state, output)) continue
        when {
          state == "running" || "TOOL_OUTCOME_UNKNOWN" in output -> unknown++
          state == "cancelled" && "TOOL_NOT_STARTED" in output -> Unit
          kind == "edit" || kind == "delete" || kind == "move" -> edits++
          kind == "execute" -> commands++
          else -> others++
        }
      }
      return Effects(edits, commands, others, unknown)
    }

    /** Its approval or the Harness itself kept it from running. One that started counts whatever its record says. */
    private fun neverRan(message: JsonObject, tool: JsonObject?, state: String, output: String): Boolean {
      if (state != "failed" && state != "cancelled" || !message["startedAt"]?.strOrNull().isNullOrEmpty()) return false
      if (state == "failed" && (tool?.get("blocked") ?: JsonNull) != JsonNull) return true
      val decision = (tool?.get("decision") as? JsonObject)?.get("outcome")?.strOrNull()
      return if (decision != null) decision != "allowed" else state == "failed" && output.startsWith("APPROVAL_REJECTED:")
    }
  }
}

private fun count(n: Int, one: String, other: String) = "$n ${if (n == 1) one else other}"

/** When a limit ends, in the words of the usage page and on the clock. */
object LimitTime {
  private const val MINUTE = 60_000L

  /** 「3 小时 5 分钟后重置」: two units at most, down to the minute. */
  fun left(at: Long, now: Long, isZh: Boolean): String {
    val minutes = (at - now) / MINUTE
    if (minutes < 1) return if (isZh) "即将重置" else "Resets soon"
    val days = (minutes / 1440).toInt()
    val hours = (minutes / 60 % 24).toInt()
    val rest = (minutes % 60).toInt()
    fun unit(n: Int, zh: String, en: String) = if (n == 0) null else if (isZh) "$n $zh" else count(n, en, en + "s")
    val span = listOfNotNull(unit(days, "天", "day"), unit(hours, "小时", "hour"), if (days > 0) null else unit(rest, "分钟", "minute"))
      .joinToString(" ")
    return if (isZh) "${span}后重置" else "Resets in $span"
  }

  /** What a message that waits for a time says in the queue. */
  fun sends(at: Long, now: Long, isZh: Boolean, zone: ZoneId = ZoneId.systemDefault()): String =
    if (isZh) clock(at, now, true, zone) + " 发送" else "Sends " + clock(at, now, false, zone)

  /** 「14:31」 today, 「明天 03:00」, 「1月6日 09:00」. */
  fun clock(at: Long, now: Long, isZh: Boolean, zone: ZoneId = ZoneId.systemDefault()): String {
    val then = Instant.ofEpochMilli(at).atZone(zone)
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    val time = then.format(DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT))
    return when (then.toLocalDate()) {
      today -> if (isZh) time else "at $time"
      today.plusDays(1) -> if (isZh) "明天 $time" else "tomorrow $time"
      else -> then.format(DateTimeFormatter.ofPattern(if (isZh) "M月d日 HH:mm" else "'on' MMM d 'at' HH:mm", Locale.ENGLISH))
    }
  }
}
