package codes.latch.android

import codes.latch.android.model.ApprovalOptionItem
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.ProjectAccess
import codes.latch.android.model.QuestionCardItem
import codes.latch.android.model.QuestionPromptItem
import codes.latch.android.model.SessionFacts
import codes.latch.android.model.SlashHarnesses
import codes.latch.core.ProjectedTurn
import codes.latch.core.PromptTemplate
import codes.latch.core.QuestionLimits
import codes.latch.core.SessionCommand
import codes.latch.core.SessionGoal
import codes.latch.core.SessionSkill
import codes.latch.core.TranscriptTurnProjector
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** Scenes of what a session's Harness offers: its commands, its goal, a new context and the limits of its questions. */
internal object HarnessStage {
  private const val SESSION = "sess-approval"

  private val commands = listOf(
    SessionCommand("goal", "设定并持续推进一个目标", "目标内容"),
    SessionCommand("review", "审阅当前改动", "范围（可选）"),
    SessionCommand("compact", "压缩较早的上下文"),
    SessionCommand("clear", "清空对话并开始新的上下文"),
    SessionCommand("model", "查看或更换模型", "模型"),
    SessionCommand("release-notes", "从提交整理更新说明", scope = SessionCommand.Scope.PROJECT),
    SessionCommand("context", "查看上下文占用", aliases = listOf("usage")),
    SessionCommand("figma:export", "导出选中的画板", "节点链接", scope = SessionCommand.Scope.PLUGIN),
  )
  private val templates = listOf(
    PromptTemplate("handoff", "交接说明", "整理这次会话的结论与待办：\$ARGUMENTS"),
    PromptTemplate("0f0f0f0f-0000-4000-8000-000000000001", "回归清单", "列出需要回归的流程。", harnessId = "codex"),
  )
  private val facts = SessionFacts(commands = commands, clearContext = true)
  private const val OBJECTIVE = "把离线重试的回归用例补齐，直到三个断点都通过，并在每一步留下可以核对的记录"
  private fun goal(status: SessionGoal.Status, reason: String? = null) = SessionGoal(
    OBJECTIVE, status, reason,
    listOf(
      if (status == SessionGoal.Status.ACTIVE) SessionGoal.Action(SessionGoal.Kind.PAUSE, "/goal pause")
      else SessionGoal.Action(SessionGoal.Kind.RESUME, "/goal resume"),
      SessionGoal.Action(SessionGoal.Kind.CLEAR, "/goal clear"),
    ),
  )

  fun apply(scene: String, state: LatchUiState): LatchUiState = when (scene) {
    "slash-draft" -> {
      val device = requireNotNull(state.activeDevice)
      state.copy(
        projectAccess = ProjectAccess(device.hostId, device.deviceId, "sample", true, true, true, true, "codex", false, false),
        slashHarnesses = SlashHarnesses(catalogues = mapOf("codex" to "v1")),
      )
    }
    "session-config", "session-config-readonly", "session-config-saving" -> {
      val settings = SessionFacts.read(Json.parseToJsonElement(settingsDetail).jsonObject, emptyList())
      val device = requireNotNull(state.activeDevice)
      state.open("codex", settings).copy(
        features = setOf("configReceipts", "configCheck"),
        projectAccess = ProjectAccess(device.hostId, device.deviceId, "sample", true, true, scene != "session-config-readonly",
          true, "codex", false, false),
        accountNames = mapOf("work" to "工作账号"),
        configFlight = if (scene == "session-config-saving") settings.config?.choose("model", "small") else null,
      )
    }
    "slash-harness" -> state.open("codex", facts, draft = "/")
    "slash-skills" -> state.open("codex", facts.copy(
      commands = listOf(SessionCommand("skill:notes", "读取项目说明")),
      skills = listOf(SessionSkill("audit", "\$audit", "核对提交记录", "project"), SessionSkill("notes", "/skill:notes", null, "user")),
    ), draft = "/")
    "slash-search" -> state.open("codex", facts, draft = "/re")
    "slash-unlisted" -> state.open("cursor", facts.copy(commands = null), draft = "/")
    "slash-built-in" -> state.open("standard", facts.copy(commands = null), draft = "/")
    "goal" -> state.open("codex", facts.copy(goal = goal(SessionGoal.Status.ACTIVE)), running = true)
    "goal-blocked" -> state.open("claude-agent", facts.copy(goal = goal(SessionGoal.Status.BLOCKED, "测试设备离线，需要你重新连接。")))
    "context-clearing" -> state.open("codex", facts).copy(clearingSessions = setOf(SESSION))
    "context-cleared" -> state.open("codex", facts.copy(contextCleared = true))
    "question-limits" -> state.open("qwen-code", facts, running = true).copy(activeQuestions = listOf(limited))
    else -> state
  }

  private const val settingsDetail = """{"summary":{"id":"$SESSION","harnessId":"codex","level":"L3","mode":"agent","account":"work"},
    "config":[
      {"category":"model","id":"model","currentValue":"large","options":[
        {"value":"large","name":"GPT Example","group":"常用模型"},{"value":"small","name":"GPT Mini","group":"常用模型"},
        {"value":"older","name":"Previous","group":"其他模型","unavailable":"这个账号不能使用这个模型。"}]},
      {"category":"thought_level","id":"thinking","currentValue":"medium","source":"launch","options":[
        {"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"}]},
      {"category":"mode","id":"mode","currentValue":"ask","options":[
        {"value":"plan","name":"Read Only"},{"value":"ask","name":"Default"},
        {"value":"review","name":"Auto Review"},{"value":"full","name":"Full Access"},{"value":"other","name":"Custom"}]}],
    "permission":{"knownModes":["plan","ask","review","full"],"modeTiers":{
      "plan":{"tier":"plan","line":"只读取项目文件。"},"ask":{"tier":"ask","line":"越过项目边界前先问你。"},
      "review":{"tier":"model","line":"由模型判断要不要批准。"},"full":{"tier":"never","line":"可修改电脑上的文件，不再询问。"}}}}"""

  fun LatchUiState.open(harness: String, facts: SessionFacts, draft: String = "", running: Boolean = false) = copy(
    selectedSessionId = SESSION,
    sessions = sessions.map {
      if (it.id != SESSION) it
      else it.copy(title = "补齐离线重试的回归用例", harnessId = harness, status = if (running) "running" else "idle", waitKind = null)
    },
    slashHarnesses = SlashHarnesses(builtIn = setOf("standard"), unlisted = setOf("standard", "cursor")),
    promptTemplates = templates,
    sessionFacts = facts,
    drafts = if (draft.isEmpty()) emptyMap() else mapOf(SESSION to draft),
    projectedTurns = turns,
  )

  private val turns: List<ProjectedTurn> = TranscriptTurnProjector.projectMessages(listOf(
    row("ask", "user", "/goal $OBJECTIVE"),
    row("first", "assistant", "先补 320 宽度下的两条用例。已经通过，接着看平板宽度。"),
    own("timer", "timer"),
    row("second", "assistant", "定时检查完成：夜间构建是绿的，没有新的失败。"),
    own("goal", "goal"),
    row("third", "assistant", "平板宽度的三条用例已经补上，正在核对桌面宽度。"),
    buildJsonObject { put("id", "fresh"); put("role", "user"); put("text", "只看桌面宽度，还差哪一条？"); put("freshContext", true) },
    row("fourth", "assistant", "还差恢复草稿之后再次断线的用例。"),
  ))

  private fun row(id: String, role: String, text: String) = buildJsonObject { put("id", id); put("role", role); put("text", text) }
  private fun own(id: String, cause: String) = buildJsonObject {
    put("id", id); put("role", "system"); put("text", "")
    putJsonObject("ownTurn") { put("cause", cause) }
  }

  private val limited = QuestionCardItem(
    id = "q-limits", sessionId = SESSION, title = "发布前确认", canDecline = true,
    prompts = listOf(
      QuestionPromptItem(
        "devices", "在哪些设备上核对？", true,
        listOf(ApprovalOptionItem("phone", "手机"), ApprovalOptionItem("tablet", "平板"), ApprovalOptionItem("desktop", "电脑")),
        input = "options", initialOptionIds = listOf("phone"), limits = QuestionLimits(minAnswers = 2, maxAnswers = 2),
      ),
      QuestionPromptItem("contact", "结果发到哪个邮箱？", false, emptyList(), limits = QuestionLimits(format = QuestionLimits.Format.EMAIL)),
      QuestionPromptItem("note", "更新说明", false, emptyList(), optional = true, limits = QuestionLimits(minLength = 10, maxLength = 200)),
    ),
  )
}
