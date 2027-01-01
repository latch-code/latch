package codes.latch.android

import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.LatchUiState
import codes.latch.core.TranscriptTurnProjector
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** Scenes of a conversation's text: a long reply while it is written, and a tool row in every state. */
internal object TextStage {
  private const val SESSION = "sess-approval"
  private const val REPLY = "reply"
  private val ask = row("ask", "user", "把重试的等待时间改成逐次加倍，并说明每一步。")

  private val code = (1..40).joinToString("\n") { step ->
    if (step % 10 == 0) "  // 第 $step 次之后不再加长，等待时间停在上限，直到网络恢复或用户自己停止这一轮重试" else "  wait(attempt = $step, seconds = ${minOf(60, 1 shl minOf(step, 6))})"
  }
  private val parts = listOf(
    "先看现在的等待时间，再改成逐次加倍。\n\n" to 60,
    "```kotlin\nfun retry() {\n$code\n}\n" to 30,
    "```\n\n" to 30,
    "| 次数 | 等待 | 说明 |\n| --- | --- | --- |\n| 1 | 2 秒 | 网络抖动 |\n| 2 | 4 秒 | 换到中继 |\n| 6 | 60 秒 | 上限 |\n\n" to 60,
    "- 草稿保留\n- 已发出的消息不重发\n- 恢复后从断开的位置继续\n\n改动只影响重试，正常发送不受影响。" to 60,
  )

  fun apply(scene: String, state: LatchUiState): LatchUiState = when (scene) {
    "reply-written" -> state.open(listOf(ask), running = true).copy(liveMessageId = REPLY)
    "tool-rows" -> state.open(listOf(ask) + tools, running = true)
    else -> state
  }

  /** Writes the reply at a readable pace, waits at the end of every part, and settles it. */
  suspend fun write(viewModel: LatchAppViewModel) {
    var text = ""
    for ((part, pace) in parts) {
      for (piece in part.chunked(6)) {
        text += piece
        viewModel.updateLiveStreamOnly(SESSION, REPLY, text)
        delay(pace.toLong())
      }
      delay(6_000)
    }
    viewModel.hydrateStageState { it.open(listOf(ask, row(REPLY, "assistant", text)), running = false).copy(liveMessageId = null) }
  }

  private fun LatchUiState.open(messages: List<JsonObject>, running: Boolean) = copy(
    selectedSessionId = SESSION,
    sessions = sessions.map { if (it.id == SESSION) it.copy(title = "重试的等待时间", status = if (running) "running" else "idle", waitKind = null) else it },
    projectedTurns = TranscriptTurnProjector.projectMessages(messages),
  )

  private val tools = listOf(
    tool("done", "./gradlew :core:test", "completed", "\u001B[32mBUILD SUCCESSFUL\u001B[0m in 12s"),
    tool("long", "./gradlew :app:lint --info", "completed", (1..1_200).joinToString("\n") { "\u001B[36mlint\u001B[0m $it 检查 app/src/main/kotlin/Retry$it.kt 的未使用资源、缺少的说明与过长的方法" }),
    tool("failed", "pnpm test retry", "failed", "TOOL_ERROR: 1 个用例失败\nexpected 4 but got 2"),
    tool("cancelled", "pnpm build", "cancelled", "building…"),
    tool("unknown", "git push", "failed", "TOOL_OUTCOME_UNKNOWN: 结果未知，请先核对它做了什么。"),
    tool("rejected", "rm -r build", "failed", "", started = false) { putJsonObject("decision") { put("outcome", "rejected") } },
    tool("running", "pnpm dev", "running", "ready on port 5173"),
  )

  private fun row(id: String, role: String, text: String) = buildJsonObject { put("id", id); put("role", role); put("text", text) }

  private fun tool(id: String, title: String, state: String, output: String, started: Boolean = true, more: JsonObjectBuilder.() -> Unit = {}) =
    buildJsonObject {
      put("id", id); put("role", "tool"); put("toolName", "run_command"); put("state", state); put("text", title)
      if (started) put("startedAt", "2027-01-01T10:00:00Z")
      if (state != "running") put("completedAt", "2027-01-01T10:00:12Z")
      putJsonObject("tool") { put("title", title); put("output", output); more() }
    }
}
