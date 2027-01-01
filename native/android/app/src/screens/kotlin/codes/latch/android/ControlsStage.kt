package codes.latch.android

import codes.latch.android.model.ApprovalCardItem
import codes.latch.android.model.ApprovalOptionItem
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.QueuedPromptItem
import codes.latch.android.model.SessionFacts
import codes.latch.core.TranscriptTurnProjector
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import java.time.Instant

/** Scenes of what can be done around a turn: after it, beside it, and to end it. Read from what a Host would send. */
internal object ControlsStage {
  private fun hoursOn(hours: Long) = Instant.now().plusSeconds(hours * 3600).toString()
  private const val ASKED = """{"id":"u1","role":"user","text":"把离线重试的回归用例补齐"}"""
  private const val ANSWER = """{"id":"a1","role":"assistant","text":"三条用例已经补上，正在核对桌面宽度。"}"""
  private const val TEST = """{"id":"c1","role":"tool","toolName":"run_command","state":"completed","startedAt":"2027-01-01T08:00:00Z",
    "tool":{"id":"c1","title":"pnpm test offline","kind":"execute"}}"""
  private val limit get() = """{"id":"n1","role":"system","state":"failed","text":"Claude Code 的用量已用完。",
    "errorCode":"usage-limited","resetsAt":"${hoursOn(3)}"}"""
  private val server get() = """{"id":"b1","kind":"command","label":"pnpm dev --port 4173","since":"${hoursOn(-1)}","stoppable":true}"""
  private val others get() = """{"id":"b2","kind":"agent","label":"核对平板宽度的截图，并把每一处差异写进验收记录","since":"${hoursOn(0)}","stoppable":true},
    {"id":"b3","kind":"timer","label":"每天 09:00 检查夜间构建","stoppable":false}"""
  private val before = (1..20).map { "line $it" }
  private val diff = """```latch-ui
{"title":"改动","blocks":[{"type":"diff","path":"src/retry.ts","oldText":"${before.joinToString("\\n")}",
"newText":"${(listOf("first") + before.drop(1).dropLast(1) + "last").joinToString("\\n")}"}]}
```"""

  fun apply(scene: String, state: LatchUiState): LatchUiState = when (scene) {
    "turn-limit" -> state.show("""{"summary":{"status":"failed"}}""", ASKED, TEST, ANSWER, limit)
    "turn-exited" -> state.show("""{"summary":{"status":"failed","runEnd":{"reason":"process-exited","unknownResultCount":1}}}""", ASKED, TEST, ANSWER)
      .copy(queuedPrompts = queue("""{"id":"q3","text":"接着做完剩下的用例","state":"waiting","sendAt":"${hoursOn(3)}"}"""))
    "background" -> state.show("""{"summary":{"status":"idle"},"background":[$server]}""", ASKED, ANSWER)
    "background-several" -> state.show("""{"summary":{"status":"idle"},"background":[$server,$others]}""", ASKED, ANSWER)
    "background-rows" -> state.copy(sessions = state.sessions.map { if (it.status == "idle") it.copy(background = 2) else it })
    "stop-now" -> state.show("""{"summary":{"status":"running"},"activity":{"phase":"cancelling"}}""", ASKED, TEST, ANSWER, running = true)
    "queue-interrupt" -> state.show("""{"summary":{"status":"running"}}""", ASKED, ANSWER, running = true).copy(
      queuedPrompts = queue("""{"id":"q1","text":"先别改桌面宽度，只补 320 的那一条","state":"waiting"}""",
        """{"id":"q2","text":"再核对深色模式","state":"waiting"}"""),
      unsentAfterInterrupt = "q1",
    )
    "message-delivery" -> state.show("""{"summary":{"status":"running"}}""", ASKED.replace("}", ""","steerDelivery":"not-delivered"}"""), ANSWER,
      """{"id":"u2","role":"user","steered":true,"text":"顺便看一下平板","steerDelivery":"pending","steerWaitsFor":"command"}""", running = true)
    "approval-warning" -> state.show("""{"summary":{"status":"waiting-approval"}}""", ASKED, running = true).copy(activeApprovals = listOf(
      ApprovalCardItem("ap-1", SESSION, "运行命令", "清理上一次的构建结果", "R1", null, "rm -rf dist", listOf(
        ApprovalOptionItem("once", "仅批准这一次", "allow_once", "This command removes files outside version control and cannot be undone."))),
    ))
    "line-diff" -> state.show("""{"summary":{"status":"idle"}}""", ASKED,
      """{"id":"a2","role":"assistant","text":${Json.encodeToString(diff)}}""")
    else -> state
  }

  private const val SESSION = "sess-approval"

  private fun LatchUiState.show(detail: String, vararg rows: String, running: Boolean = false): LatchUiState {
    val messages = Json.parseToJsonElement(rows.joinToString(",", "[", "]")).jsonArray.map { it.jsonObject }
    val open = with(HarnessStage) { open("claude-agent", SessionFacts.read(Json.parseToJsonElement(detail).jsonObject, messages), running = running) }
    return open.copy(
      sessions = open.sessions.map { if (it.id == SESSION) it.copy(runId = "run-1", workspaceId = "latch") else it },
      features = setOf("backgroundWork", "moveToBackground", "forceStop", "queueInterrupt", "sendLater", "fork"),
      queuedPrompts = emptyList(),
      projectedTurns = TranscriptTurnProjector.projectMessages(messages),
    )
  }

  private fun queue(vararg rows: String) = rows.mapNotNull { QueuedPromptItem.fromJson(Json.parseToJsonElement(it).jsonObject) }
}
