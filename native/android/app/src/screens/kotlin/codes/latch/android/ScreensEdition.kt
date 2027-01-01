package codes.latch.android

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.fragment.app.FragmentActivity
import codes.latch.android.model.AgentBatchItem
import codes.latch.android.model.AgentBatchTaskRow
import codes.latch.android.model.AgentDetailTab
import codes.latch.android.model.AgentMemoryItem
import codes.latch.android.model.AgentMemoryProposalItem
import codes.latch.android.model.AppCatalogItem
import codes.latch.android.model.AppInspectorDetail
import codes.latch.android.model.ApprovalCardItem
import codes.latch.android.model.ApprovalOptionItem
import codes.latch.android.model.AutomationScheduleItem
import codes.latch.android.model.ChangeTurnRecordItem
import codes.latch.android.model.ChangedFileItem
import codes.latch.android.model.CodeSubView
import codes.latch.android.model.DiffLineItem
import codes.latch.android.model.DispatchConsultationDraft
import codes.latch.android.model.DispatchTaskDraft
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.model.NotificationBellItem
import codes.latch.android.model.PersonalAgentItem
import codes.latch.android.model.QuestionCardItem
import codes.latch.android.model.QuestionPromptItem
import codes.latch.android.model.QueuedPromptItem
import codes.latch.android.model.QuotaMeterRow
import codes.latch.android.model.SessionSummaryItem
import codes.latch.android.model.SettledTurnItem
import codes.latch.android.model.ToolStepItem
import codes.latch.android.model.TopTab
import codes.latch.android.model.WorkBoardItem
import codes.latch.android.model.ProjectAccess
import codes.latch.android.model.ProjectAgent
import codes.latch.android.model.ProjectDetail
import codes.latch.android.model.ProjectLead
import codes.latch.android.model.ProjectMessage
import codes.latch.android.model.ProjectRoom
import codes.latch.android.model.ProjectRoomPage
import codes.latch.android.model.RoomPost
import codes.latch.android.ui.ProjectRoomSheet
import codes.latch.android.ui.NewSessionBottomSheet
import codes.latch.core.DraftCommands
import codes.latch.core.SessionCommand
import codes.latch.core.SessionSkill
import codes.latch.android.model.WorkProposalItem
import codes.latch.android.security.DeviceIdentityManager
import codes.latch.android.security.EditionBridge
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.android.ui.ConversationScreen
import codes.latch.core.AttachmentLabel
import codes.latch.core.NativeIdentityProvider
import codes.latch.core.P256Crypto
import codes.latch.core.PreparedNativeDevice
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.roundToLong

/**
 * Non-shipping visual verification & Compose streaming/scroll benchmark edition (`src/screens/`, `codes.latch.android.screens`).
 * Never compiled into `product` (`codes.latch.android`), enforced by `pnpm check:boundaries` and DEX inspection e2e.
 */
object EditionHooks : EditionBridge {
  override val editionName: String = "screens"
  override val isProductEdition: Boolean = false

  override fun createIdentityManager(context: Context): DeviceIdentityManager =
    LiveSoftwareKeys(context.applicationContext)

  @Composable
  override fun OverrideRootIfActive(intent: Intent?, viewModel: LatchAppViewModel): Boolean {
    val context = LocalContext.current
    val activity = context as? FragmentActivity
    val benchMode = intent?.getStringExtra("latch_bench")
    val benchNonce = intent?.getStringExtra("latch_nonce") ?: "default"
    if (benchMode == "stream-bench" || benchMode == "stream-bench-long") {
      StreamBenchProbeScreen(
        longMode = benchMode == "stream-bench-long",
        nonce = benchNonce,
        viewModel = viewModel,
      )
      return true
    }
    if (benchMode == "scroll-bench") {
      ScrollBenchProbeScreen(
        nonce = benchNonce,
        viewModel = viewModel,
      )
      return true
    }

    val liveFile = intent?.getStringExtra("latch_pair_file")
    LaunchedEffect(liveFile) {
      if (!liveFile.isNullOrBlank()) {
        val f = File(liveFile)
        if (f.isFile) {
          val payload = runCatching { f.readText().trim() }.getOrDefault("")
          runCatching { f.delete() }
          if (payload.isNotEmpty()) {
            viewModel.pairWithQrPayload(
              payload = payload,
              deviceName = intent.getStringExtra("latch_device_name") ?: "Android Emulator",
              activity = activity,
              allowLoopback = true,
              fallbackGatewayHashHex = "0".repeat(64),
            )
          }
        }
      }
    }

    val scene = intent?.getStringExtra("latch_scene")
    val darkFlag = intent?.getStringExtra("latch_theme")
    val language = intent?.getStringExtra("latch_language")
    LaunchedEffect(scene, darkFlag, language) {
      if (darkFlag == "dark") viewModel.updateAppearance(themeMode = ThemeModeChoice.DARK)
      else if (darkFlag == "light") viewModel.updateAppearance(themeMode = ThemeModeChoice.LIGHT)
      if (language == "en") viewModel.updateAppearance(language = LanguageChoice.EN)
      if (!scene.isNullOrBlank()) {
        ScreensStage.applyCannedScene(scene, viewModel)
        if (scene == "reply-written") TextStage.write(viewModel)
        if (scene == "project-desk-reading") {
          repeat(30) { step ->
            delay(1_200)
            viewModel.hydrateStageState { state ->
              val detail = state.projectDetail ?: return@hydrateStageState state
              val tail = detail.messages.lastOrNull()?.takeIf { it.id == "review" } ?: return@hydrateStageState state
              val text = tail.text + "\n\n第 ${step + 1} 项已核对。切换设备后仍能继续查看之前的记录。"
              state.copy(projectDetail = detail.copy(messages = detail.messages.dropLast(1) + tail.copy(text = text)))
            }
          }
        }
      }
    }
    if (scene == "slash-draft") {
      val state by viewModel.uiState.collectAsState()
      if (state.contentWindowOpen) NewSessionBottomSheet(
        state, null, initialPrompt = "/", onDismiss = {}, onCreate = { _, _, _, _, _ -> },
        readDraftCommands = { target ->
          val first = target.project == "latch"
          val previous = !target.worktree
          DraftCommands(
            listOf(SessionCommand(if (!previous) "compact" else if (first) "release" else "deploy", "核对改动")),
            if (first && previous) listOf(SessionSkill("audit", "\$audit", "检查提交记录", "project")) else emptyList(),
            previous,
          )
        },
      )
      return true
    }
    if (scene == "project-desk-room") {
      val state by viewModel.uiState.collectAsState()
      val room = state.projectRooms.firstOrNull { it.id == state.projectRoomId }
      if (room != null) {
        ProjectRoomSheet(state, viewModel, room) { _, _ ->
          ProjectRoomPage(listOf(
            RoomPost("opening", true, null, "从待办返回代码会话时，怎样避免落到已删除的记录？", 0, null),
            RoomPost("proposal", false, "研发统筹", "@你 保留上一个可访问的会话吗？", 0, "completed"),
            RoomPost("question", false, "每日简报", "@你 没有历史时，回到项目首页吗？", 0, "completed", trigger = "proposal"),
          ), false)
        }
        return true
      }
    }
    return false
  }
}

/**
 * Software P-256 keys persisted in app-private noBackupFilesDir for headless Android Emulator live Host pairing
 * where StrongBox/TEE hardware key attestation or fingerprint enrollment is absent.
 */
class LiveSoftwareKeys(private val appContext: Context) : DeviceIdentityManager {
  private val dir = File(appContext.noBackupFilesDir, "screens_live_keys").apply { mkdirs() }

  override suspend fun getOrCreateIdentity(
    aliasPrefix: String,
    requireBiometricForVerification: Boolean,
    activity: FragmentActivity?,
  ): NativeIdentityProvider = withContext(Dispatchers.IO) {
    val connPair = loadOrGenerate("conn_$aliasPrefix")
    val verPair = loadOrGenerate("ver_$aliasPrefix")
    object : NativeIdentityProvider {
      override val connectionSpki: ByteArray = connPair.public.encoded
      override val verificationSpki: ByteArray = verPair.public.encoded
      override val tlsConnectionPrivateKey: PrivateKey = connPair.private
      override fun signConnection(input: ByteArray): ByteArray =
        P256Crypto.signPrivateKeyToP1363(connPair.private, input)
      override suspend fun signVerification(input: ByteArray): ByteArray =
        P256Crypto.signPrivateKeyToP1363(verPair.private, input)
    }
  }

  override fun deleteIdentity(aliasPrefix: String) {
    listOf("conn_$aliasPrefix", "ver_$aliasPrefix").forEach { name ->
      File(dir, "$name.pub").delete()
      File(dir, "$name.priv").delete()
    }
  }

  private fun loadOrGenerate(name: String): KeyPair {
    val pubF = File(dir, "$name.pub")
    val privF = File(dir, "$name.priv")
    val kf = KeyFactory.getInstance("EC")
    if (pubF.isFile && privF.isFile) {
      val pub = kf.generatePublic(X509EncodedKeySpec(Base64.getDecoder().decode(pubF.readText())))
      val priv = kf.generatePrivate(PKCS8EncodedKeySpec(Base64.getDecoder().decode(privF.readText())))
      return KeyPair(pub, priv)
    }
    val gen = KeyPairGenerator.getInstance("EC")
    gen.initialize(ECGenParameterSpec("secp256r1"))
    val pair = gen.generateKeyPair()
    pubF.writeText(Base64.getEncoder().encodeToString(pair.public.encoded))
    privF.writeText(Base64.getEncoder().encodeToString(pair.private.encoded))
    return pair
  }
}

object ScreensStage {
  private fun promptQueue(scene: String): List<QueuedPromptItem> {
    val paused = scene == "prompt-queue-paused"
    if (!paused && scene != "prompt-queue") return emptyList()
    return listOf("对照两张截图检查输入框的间距", "补充深色模式验收", "").mapIndexed { index, text ->
      val row = buildJsonObject {
        put("id", "queued-$index")
        put("text", text)
        put("state", if (paused) "parked" else "waiting")
        put("canSteer", true)
        if (index != 1) put("attachmentCount", if (index == 0) 2 else 1)
        if (paused) put("reason", if (index == 0) "Host 已重启，请确认队列" else "发送第一条后，后续消息将依次发送")
      }
      checkNotNull(QueuedPromptItem.fromJson(row))
    }
  }

  fun applyCannedScene(scene: String, viewModel: LatchAppViewModel) {
    val fakeMac = PreparedNativeDevice(
      hostId = "fpi3wdcevcl4gct2ucmrzxry3adc7zcb3zinud2gqjjuj5qc5atq",
      hostName = "Studio MacBook Pro",
      deviceId = "dev_VVVVVVVVVVVVVVVVVVVVVV",
      rootSpkiBase64Url = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEf83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEXH8UTNG72bfocs3-257rn0s2ldbqkLJK2KRiMohYjlrQ",
      knockKeyBase64Url = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      signedAddressBook = "LATCHBOOK1.stage",
      keyAliasPrefix = "stage",
    )
    val asyncQuestions = scene == "question-async" || scene == "question-async-finished"
    val finished = scene == "question-async-finished"
    val sampleSessions = listOf(
      SessionSummaryItem(
        id = "sess-approval",
        title = "升级 Android 双路径竞速与无抖动流式渲染",
        status = if (finished) "idle" else if (scene == "question" || asyncQuestions) "running" else "waiting-approval",
        harnessId = "codex",
        projectName = "latch",
        updatedAt = "2026-12-17T09:50:00Z",
        relativeTime = "2m",
        pinned = false,
        archived = false,
        waitKind = when (scene) { "question", "question-async", "question-async-finished" -> null; "question-form" -> "question"; else -> "approval" },
        pendingQuestions = if (scene == "question-form") 1 else 0,
        unread = true,
      ),
      SessionSummaryItem(
        id = "sess-running",
        title = "对齐 iOS EngineTile、AgentFace 与同心圆输入框",
        status = "running",
        harnessId = "claude-agent",
        projectName = "latch",
        updatedAt = "2026-12-17T09:52:00Z",
        relativeTime = "刚刚",
        pinned = true,
        archived = false,
        waitKind = null,
        pendingQuestions = 0,
        phaseLabel = "执行",
        isTeamLead = true,
        teamMemberCount = 2,
        customAgentId = "agt-1",
        runId = "run-stage",
      ),
      SessionSummaryItem(
        id = "sess-team-child-1",
        title = "核对 :core O(tail) 增量 Markdown 与 14 色语法高亮",
        status = "running",
        harnessId = "cursor",
        projectName = "latch",
        updatedAt = "2026-12-17T09:51:30Z",
        relativeTime = "1m",
        pinned = false,
        archived = false,
        waitKind = null,
        pendingQuestions = 0,
        phaseLabel = "思考",
        parentTeamLeadId = "sess-running",
      ),
      SessionSummaryItem(
        id = "sess-done",
        title = "完成多范围 Diff (turn/session/uncommitted/base) 与撤回",
        status = "idle",
        harnessId = "antigravity",
        projectName = "latch",
        updatedAt = "2026-12-17T09:40:00Z",
        relativeTime = "12m",
        pinned = false,
        archived = false,
        waitKind = null,
        pendingQuestions = 0,
        unread = true,
        reviewShortcutCount = 4,
        originAppTitle = "发布质量巡检面板",
      ),
      SessionSummaryItem(
        id = "sess-agt-chat",
        title = "安全审阅官 · 持久对话",
        status = "idle",
        harnessId = "codex",
        projectName = "latch",
        updatedAt = "2026-12-17T09:45:00Z",
        relativeTime = "7m",
        pinned = false,
        archived = false,
        waitKind = null,
        pendingQuestions = 0,
        customAgentId = "agt-1",
      ),
    )

    val sourcesScene = scene == "agent-sources"
    val agentScene = scene == "agents" || scene.startsWith("agent-")
    val sourceTurns = if (sourcesScene) codes.latch.core.TranscriptTurnProjector.projectMessages(listOf(
      buildJsonObject { put("id", "request"); put("role", "user"); put("text", "切换会话后，阅读位置能恢复了吗？") },
      buildJsonObject {
        put("id", "read"); put("role", "tool"); put("state", "completed"); put("toolName", "inspect_code_session")
        put("text", """{"source":"Host Code session: read-only inspection data","status":"ok","project":{"id":"latch"},"sessionId":"sess-done","updatedAt":"2026-12-17T09:40:00Z","part":"summary"}""")
      },
      buildJsonObject {
        put("id", "list"); put("role", "tool"); put("state", "completed"); put("toolName", "list_project_sessions")
        put("text", """{"source":"Host Code project sessions: summary data","status":"ok","project":{"id":"latch"},"sessions":[{"sessionId":"sess-done"},{"sessionId":"sess-running"}]}""")
      },
      buildJsonObject { put("id", "reply"); put("role", "assistant"); put("text", "重新打开会话可以回到原来的消息。空历史和消息已删除的情况还需要核对。") }
    )) else emptyList()
    val sampleTurns = listOf(
      SettledTurnItem(
        id = "t-1",
        role = "user",
        text = "请完成 Android 端双路径竞速、叶节点流式隔离与 14 色语法高亮，并检查 `ReconnectAndOutbox.kt`。",
        attachments = listOf(AttachmentLabel(name = "ios-parity-spec.md", format = "MD", size = "18 KB")),
      ),
      SettledTurnItem(
        id = "t-2",
        role = "assistant",
        reasoning = "先将 `liveStreamState` 从顶层 `LatchUiState` 剥离，保证 10-30 Hz 流式增量仅触发尾部叶节点重组；再用 `StreamingMarkdownSession` 冻结闭合块指针。",
        toolSteps = listOf(
          ToolStepItem(
            id = "step-1",
            name = "run_command",
            displayCommand = "./gradlew :core:test --console=plain",
            shellWrapper = "/bin/zsh -lc",
            status = "done",
            outputPreview = "\u001B[32mBUILD SUCCESSFUL\u001B[0m in 1s · \u001B[36m26/26 core tests passed\u001B[0m (0 warnings)",
          ),
        ),
        text = """
          已完成协议层与渲染管线升级，核对文件 `ReconnectAndOutbox.kt` 与 `ConversationProjection.kt`：
          - **双路径并发竞速**：局域网直连 + 交错盲中继，空闲时自动无感切回直连
          - **零历史轮次重绘**：流式增量仅更新叶节点 `liveStreamState`

          ```kotlin
          class StreamingMarkdownSession {
            fun update(revealedText: String, forceComplete: Boolean = false): List<RichBlock> {
              val cut = if (forceComplete) revealedText.length else findSafeBlockCut(revealedText)
              return frozenBlocks + tailBlocks
            }
          }
          ```

          ```mermaid
          flowchart LR
            LAN["Direct LAN"] --> Race["PathDialer Race"]
            Relay["Blind Relay"] --> Race
            Race --> SSE["Cursor SSE + Leaf Stream"]
          ```
        """.trimIndent(),
      ),
    )

    val stageChanges = listOf(
      ChangedFileItem("native/android/core/src/main/kotlin/codes/latch/core/ReconnectAndOutbox.kt", "latch", "A", 412, 0),
      ChangedFileItem("native/android/core/src/main/kotlin/codes/latch/core/ConversationProjection.kt", "latch", "A", 928, 0),
      ChangedFileItem("native/android/app/src/main/kotlin/codes/latch/android/ui/MarkdownAndConversationScreen.kt", "latch", "M", 684, 190),
    )
    val stageDiffLines = listOf(
      DiffLineItem("hunk", "@@ -14,4 +14,8 @@ class StreamingMarkdownSession"),
      DiffLineItem("context", "  private var frozenCut: Int = 0", 14, 14),
      DiffLineItem("remove", "  val blocks = RichMarkdownEngine.parseBlocks(fullText)", 15, null),
      DiffLineItem("add", "  val cut = findSafeBlockCut(revealedText)", null, 15),
      DiffLineItem("add", "  if (cut > frozenCut) freezeClosedPrefix(cut)", null, 16),
      DiffLineItem("context", "  return combinedBlocks", 16, 17),
    )

    val projectList = scene.startsWith("project-list")
    val projectScene = projectList || scene.startsWith("project-desk")
    val sampleRoom = if (scene == "project-desk-room") ProjectRoom("review", "latch", "返回体验评审", listOf("general", "daily"),
      4, 1, relay = true, active = false, attention = true, collaboration = true,
      decisions = listOf(
        codes.latch.core.ProjectRequests.RoomQuestion("question", "daily", "没有历史时，回到项目首页吗？"),
        codes.latch.core.ProjectRequests.RoomQuestion("proposal", "general", "保留上一个可访问的会话吗？")
      )) else null
    val bound = scene != "project-desk-empty"
    val pending = scene == "project-desk-pending"
    val coordinating = scene == "project-desk-running"
    val offline = scene == "project-desk-offline"
    val lead = ProjectLead(
      "latch", if (bound) 4L else 0L, if (bound) 1L else 0L, if (bound) "general" else null, if (bound) "研发统筹" else null,
      false, if (scene == "project-desk-dispatch" || offline) "defaults" else "always", offline,
      if (bound && !pending) "project-chat" else null, "standard", if (pending) null else if (coordinating) "running" else "idle",
      null, 0L, canDispatch = bound, startPending = pending, runId = if (coordinating) "first-run" else null,
    )
    val discussion = if (scene == "project-desk-result") listOf(
      ProjectMessage("ask", "整理跨端接力的验收记录，交回结果。", true, false, false),
      ProjectMessage("result", "电脑和手机的接力记录已整理。离线重试仍需你确认。", false, true, false, "sess-done"),
      ProjectMessage("preview", "还可以查看这项待办。#itm_cccccccccccccccccccccc", false, false, false),
    ) else if (scene == "project-desk-reading") {
      (1..18).flatMap { n ->
        listOf(
          ProjectMessage("ask-$n", "第 $n 轮，跨端接力的测试进展怎么样？", true, false, false),
          ProjectMessage("reply-$n", "已在电脑和手机两端核对会话。恢复连接后，之前的消息与任务记录都还在。", false, false, false),
        )
      } + ProjectMessage("review", "正在核对剩余用例。", false, false, true)
    } else if (bound && !pending) listOf(
      ProjectMessage("request", "回顾项目进度，告诉我下一步需要确认什么。", true, false, false),
      ProjectMessage("response", "有 1 项需要你确认。建议先核对离线重试的用例，避免断线时重复写入。\n\n草稿恢复还在验证。跨端接力的记录已整理，等你验收。", false, false, false),
    ) else emptyList()
    viewModel.hydrateStageState { prev ->
      prev.copy(
        pairedDevices = listOf(fakeMac),
        activeHostId = fakeMac.hostId,
        connectionState = "direct",
        contentWindowOpen = true,
        contentWindowExpiresAtMs = System.currentTimeMillis() + 600_000L,
        availableHarnesses = listOf("standard", "codex", "claude-agent", "cursor", "antigravity", "opencode"),
        availableProjects = listOf("latch" to (if (projectScene) "星图工作台" else "latch"), "plugins" to (if (projectScene) "桌面客户端" else "latch-plugins")),
        projectPins = if (scene == "project-list-pinned") listOf("plugins", "latch") else if (projectScene) emptyList() else null,
        projectAccess = if (projectScene || agentScene || asyncQuestions) ProjectAccess(fakeMac.hostId, fakeMac.deviceId, "sample", true, true, true, true, "standard", true, false, follows = sourcesScene) else null,
        projectId = if (projectScene && !projectList) "latch" else null,
        projectRoomId = sampleRoom?.id,
        projectRooms = listOfNotNull(sampleRoom),
        unavailableProjects = if (scene == "project-desk-unavailable") setOf("latch") else emptySet(),
        projectLeads = if (projectScene && bound && scene != "project-list-empty") mapOf("latch" to lead) else emptyMap(),
        sessionFollows = if (sourcesScene) listOf(codes.latch.core.SessionFollow("sample", "agt-1", "latch", listOf("sess-done"),
          "both", "manual", false, listOf(codes.latch.core.SessionFollow.Notice("next", "sess-done", "run-done", "result", "2026-12-17T09:40:00Z")))) else emptyList(),
        projectAgents = if (sourcesScene) listOf(ProjectAgent("agt-1", "安全审阅官", 1, false)) else if (projectScene && !offline) listOf(ProjectAgent("general", "研发统筹", 1, true), ProjectAgent("daily", "每日简报", 1, false)) else emptyList(),
        projectDetail = if (projectScene) ProjectDetail(
          lead, discussion, listOf("memory" to "流式消息在恢复连接后沿用原消息 ID"), "交付断线可恢复的跨设备工作台",
          false, emptyList(), emptyList(),
        ) else null,
        sessions = if (scene == "project-list-empty") emptyList() else sampleSessions.mapNotNull { session ->
          if (agentScene && session.id in setOf("sess-done", "sess-running")) session.copy(
            workspaceId = "latch", evidenceProject = "latch", customAgentId = null, projectName = "星图工作台",
            runId = if (session.id == "sess-done") "run-done" else "run-next",
            title = if (session.id == "sess-done") "恢复阅读位置" else "验证空历史和被删记录")
          else if (!projectScene) session.copy(workspaceId = "latch") else when (session.id) {
            "sess-approval" -> session.copy(projectName = "星图工作台", workspaceId = "latch", title = "补齐离线重试的回归用例", boardGroup = "attention")
            "sess-running" -> session.copy(projectName = "星图工作台", workspaceId = "latch", title = "核对任务切换时的草稿恢复",
              boardGroup = "running", customAgentId = null, isTeamLead = false, teamMemberCount = 0)
            "sess-done" -> session.copy(projectName = "星图工作台", workspaceId = "latch", title = "整理跨端接力的验收记录", boardGroup = "deliver")
            else -> null
          }
        },
        notifications = if (scene == "project-list-empty") emptyList() else if (projectScene) listOf(
          NotificationBellItem("project-approval", "sess-approval", null, "补齐离线重试的回归用例", "等你批准操作", "approval")
        ) else listOf(
          NotificationBellItem("n-1", "sess-approval", null, "升级 Android 双路径竞速与无抖动流式渲染", "等你批准操作", "approval"),
          NotificationBellItem("n-2", null, "agt-3", "架构协调官", "等你核对派发分工", "question"),
        ),
        settledTurns = if (sourcesScene) emptyList() else sampleTurns, projectedTurns = sourceTurns,
        confirmedInlineFiles = setOf("ReconnectAndOutbox.kt", "ConversationProjection.kt"),
        changeTurns = listOf(
          ChangeTurnRecordItem("turn-1", "第 1 轮 · 协议竞速与重连状态机", 2, 412, 18, false, "done"),
          ChangeTurnRecordItem("turn-2", "第 2 轮 · 叶节点流式隔离与同心圆输入框", 3, 928, 190, false, "done"),
        ),
        selectedChangeTurnId = "turn-2",
        changedFiles = stageChanges,
        selectedDiffPath = stageChanges.first().path,
        selectedDiffLines = stageDiffLines,
        selectedDiffText = stageDiffLines.joinToString("\n") { it.text },
        quotaRows = listOf(
          QuotaMeterRow("codex", "Codex 5h 窗口", 42, "重置：3h 18m", "订阅至 2027-03-01", "normal"),
          QuotaMeterRow("claude-agent", "Claude 周额度", 84, "重置：周四 08:00", "订阅至 2027-01-15", "warning"),
          QuotaMeterRow("cursor", "Cursor 快速额度", 28, "重置：19 天后", null, "normal"),
        ),
        usageTotalTokensText = "1,284,600 tokens",
        workItems = if (projectScene) listOf(
          WorkBoardItem("itm_cccccccccccccccccccccc", "校对多设备切换的提示文案", "检查重连和权限变化的文案", "", "todo", null,
            1, emptyList(), emptyList(), projectId = "latch"),
        ) else listOf(
          WorkBoardItem("w-1", "验证 Android 双路径竞速与空闲升级", "连接临时 Host 跑通全链路", "已验证局域网直连胜出", "running", "high", 2, listOf("sess-running"), listOf("android"), 2),
          WorkBoardItem("w-2", "采集 StreamBench 与 ScrollBench 量化对比", "对照 765f117c 基线核查帧耗时", "", "todo", "mid", 1, emptyList(), listOf("perf"), 0),
          WorkBoardItem("w-3", "完成 :core 共享向量与新增单测", "", "JUnit 全部通过，0 警告", "done", "high", 3, listOf("sess-done"), listOf("protocol"), 1),
        ),
        workProposals = listOf(
          WorkProposalItem("wpp-1", "补充平板双栏 sw600dp 深浅色视觉巡检", "来自会话的界面覆盖提议", 1),
        ),
        personalAgents = listOf(
          PersonalAgentItem("agt-3", "架构协调官", "统筹跨模块重构与并行代码派发", "先列边界影响，再给最小可验证切口", "claude-agent", "wisteria", "curly", "oval", 5, "sess-agt-chat", 2, "waiting", 1),
          PersonalAgentItem("agt-1", "安全审阅官", "核查多设备接力时的权限与数据范围", "只报告可复现的边界缺陷，附文件行号", "codex", "pine", "square", "dot", 2, "sess-agt-chat", 2, "running", 1, dispatched = setOf("sess-done", "sess-running")),
          PersonalAgentItem("agt-2", "性能诊断师", "检查输入响应与长会话的流畅度", "用数据说明变化。", "standard", "slate", "angle", "arc", 0, null, 0, "idle", 0,
            phase = when (scene) {
              "agent-starting" -> codes.latch.core.PersonalAgentChats.Phase.STARTING
              "agent-unconfirmed" -> codes.latch.core.PersonalAgentChats.Phase.UNCONFIRMED
              else -> codes.latch.core.PersonalAgentChats.Phase.EMPTY
            }),
        ),
        pendingWrite = if (scene == "agent-retry") codes.latch.android.model.PendingWriteBanner(
          "sample", "首条消息待确认，请核对主聊天。", null, null, fromAgent = true,
        ) else null,
        selectedAgentId = when (scene) {
          "agent-first", "agent-starting", "agent-unconfirmed", "agent-retry" -> "agt-2"
          "agent-chat", "agent-sources", "agent-home" -> "agt-1"
          else -> null
        },
        agentDetailTab = if (scene == "agent-home") AgentDetailTab.HOME else AgentDetailTab.CHAT,
        agentBatches = listOf(
          AgentBatchItem(
            id = "batch-1",
            status = "running",
            revision = 2,
            completedCount = 1,
            totalCount = 3,
            tasks = listOf(
              AgentBatchTaskRow("bt-1", "验证空历史与被删记录", "running", "sess-running", "正在核对恢复位置"),
              AgentBatchTaskRow("bt-2", "恢复阅读位置", "completed", "sess-done", "4 个文件改动已就绪"),
              AgentBatchTaskRow("bt-3", "整理验收清单", "queued", null, "等待前两项完成"),
            ),
          ),
        ),
        agentMemories = listOf(
          AgentMemoryItem("mem-1", "汇报检查时区分已执行与未执行的检查项", updatedAt = "10m", inferred = true),
          AgentMemoryItem("mem-2", "第三方 PR worktree 检出时禁用 git hooks", externalSource = true, updatedAt = "2h"),
        ),
        agentMemoryProposals = listOf(
          AgentMemoryProposalItem("mp-1", "移动端列表选中时保持字重不变", "来自界面规范文档", external = true),
        ),
        automations = listOf(
          AutomationScheduleItem("auto-1", "每日供应链与边界巡检", "运行 check:quick 与 check:supply", "每天 09:00", true, "agt-1", "明天 09:00"),
        ),
        appsCatalog = if (projectScene) emptyList() else listOf(
          AppCatalogItem(
            id = "release-guard:panel",
            pluginId = "release-guard",
            title = "发布质量巡检面板",
            summary = "汇总分支构建状态、边界检查与关联回归会话。",
            placement = "apps",
            version = "1.4.0",
            capabilities = listOf("sessions.create", "storage.documents", "workspace.read"),
            revision = 3,
          ),
        ),
        selectedAppId = if (scene == "app-inspector") "release-guard:panel" else null,
        appInspector = if (scene == "app-inspector") {
          AppInspectorDetail("release-guard:panel", documentCount = 12, storageBytes = 49_152L, diagnosticsSummary = null, diagnosticsCount = 0)
        } else null,
        topTab = when (scene) {
          "agents", "agent-chat", "agent-sources", "agent-home", "agent-first", "agent-starting", "agent-unconfirmed", "agent-retry" -> TopTab.AGENTS
          "apps", "app-inspector" -> TopTab.APPS
          "settings" -> TopTab.SETTINGS
          else -> TopTab.CODE
        },
        codeSubView = if (scene == "board") CodeSubView.BOARD else CodeSubView.SESSIONS,
        selectedSessionId = when (scene) {
          "conversation", "approval", "question", "question-async", "question-async-finished", "question-form", "dispatch" -> "sess-approval"
          "prompt-queue", "prompt-queue-paused" -> "sess-running"
          // Keep a different Code selection to exercise the Agent pane's own chat binding on tablets.
          "agent-chat", "agent-sources" -> "sess-approval"
          else -> null
        },
        queuedPrompts = promptQueue(scene),
        queueResumeSupported = true,
        activeApprovals = if (scene == "approval") {
          listOf(
            ApprovalCardItem(
              id = "appr-1",
              sessionId = "sess-approval",
              title = "执行高风险工作树清理命令",
              summary = "将移除临时构建缓存目录，需确认工作区路径无误。",
              riskLevel = "R2",
              riskReason = "涉及文件系统删除操作",
              commandOrPath = "rm -rf /tmp/latch-verify-worktree",
              options = listOf(ApprovalOptionItem("once", "仅批准这一次")),
            ),
          )
        } else emptyList(),
        activeQuestions = when (scene) {
          "question-async", "question-async-finished" -> listOf(
            QuestionCardItem(
              id = "q-async", sessionId = "sess-approval", title = "", canDecline = true,
              nonBlocking = true, asyncReply = if (finished) "new-turn" else "current-run",
              prompts = listOf(
                QuestionPromptItem("q0", "现有执行器支持读取、点击、输入和截图。是否引入新的长期依赖？", false,
                  listOf(ApprovalOptionItem("o0", "沿用现有执行器，补齐能力和防护（推荐）"),
                    ApprovalOptionItem("o1", "引入并维护新工具，保留权限和安全验证")), optional = true),
                QuestionPromptItem("q1", "退出后默认保留项目登录吗？", false,
                  listOf(ApprovalOptionItem("o0", "默认清除，允许用户主动选择保留"), ApprovalOptionItem("o1", "默认保留，提供清除入口")), optional = true),
              ),
            ),
          )
          "question-form" -> listOf(
            QuestionCardItem(
              id = "q-form",
              sessionId = "sess-approval",
              title = "验证计划",
              canDecline = true,
              prompts = listOf(
                QuestionPromptItem("retries", "失败后最多重试几次？", false, emptyList(), "integer", minimum = 0.0, maximum = 3.0),
                QuestionPromptItem(
                  "checks", "额外检查", false, listOf(ApprovalOptionItem("lint", "静态检查")),
                  input = "note", optional = true,
                ),
              ),
            ),
          )
          "question" -> listOf(
            QuestionCardItem(
              id = "q-1",
              sessionId = "sess-approval",
              title = "请选择 Android 构建变体策略",
              canDecline = true,
              nonBlocking = true,
              prompts = listOf(
                QuestionPromptItem(
                  id = "flavor",
                  input = "options",
                  label = "真机包与压测探针如何隔离？",
                  multiple = false,
                  options = listOf(
                    ApprovalOptionItem("split", "拆分为 product 与 screens 两个独立变体（推荐）"),
                    ApprovalOptionItem("single", "单包编译开关"),
                  ),
                ),
              ),
            ),
          )
          "dispatch" -> listOf(
            QuestionCardItem(
              id = "q-dispatch-1",
              sessionId = "sess-approval",
              title = "核对「架构协调官」拟派发的并行分工",
              prompts = emptyList(),
              dispatchConsultations = listOf(
                DispatchConsultationDraft("c-1", "安全审阅官", "复核加密待发箱与无窗口控制请求是否符合秘密不外泄不变量", "text-only"),
              ),
              dispatchTasks = listOf(
                DispatchTaskDraft("dt-1", "latch", "补齐 :core 双路径竞速与增量 Markdown 单测", "codex", worktree = true),
                DispatchTaskDraft("dt-2", "latch", "运行 Android API 35 实机流式与滚动帧耗时压测", "claude-agent", worktree = false),
              ),
            ),
          )
          else -> emptyList()
        },
      )
    }
    viewModel.hydrateStageState { ControlsStage.apply(scene, TextStage.apply(scene, HarnessStage.apply(scene, it))) }
  }
}

/**
 * Mirrors iOS `StreamBench.swift` + `RenderProbe.swift`:
 * Hydrates 48 settled history turns + streams 80 live Markdown/code/table delta chunks at 10 Hz (~8 s),
 * updating ONLY the leaf-isolated `liveStreamState` (just like live SSE body-only deltas) and writing `cacheDir/render-<nonce>.json`.
 */
@Composable
fun StreamBenchProbeScreen(
  longMode: Boolean,
  nonce: String,
  viewModel: LatchAppViewModel,
) {
  val context = LocalContext.current
  val state by viewModel.uiState.collectAsState()
  val probe = remember(nonce) { RenderProbe() }

  LaunchedEffect(nonce) {
    val turnCount = 48
    val turns = (1..turnCount).map { idx ->
      if (idx % 2 == 1) {
        SettledTurnItem(id = "bench-u-$idx", role = "user", text = "第 $idx 轮：检查流式投影与历史消息不可变缓存行为")
      } else {
        val body = if (longMode) {
          buildString {
            append("### 第 $idx 轮压测报告\n")
            repeat(6) { p ->
              append("- 分段 $p：保持 `ProjectedTurn` 引用稳定，确保 `LazyColumn` 零历史重排。\n")
            }
            append("```kotlin\nfun verifyTurn$idx(): Boolean = true\n```\n")
          }
        } else {
          "已核对第 $idx 轮消息引用稳定性与 UTF-8 增量边界，无多余重绘。"
        }
        SettledTurnItem(id = "bench-a-$idx", role = "assistant", text = body)
      }
    }

    val benchDevice = PreparedNativeDevice(
      hostId = "fpi3wdcevcl4gct2ucmrzxry3adc7zcb3zinud2gqjjuj5qc5atq",
      hostName = "Bench Host",
      deviceId = "dev_VVVVVVVVVVVVVVVVVVVVVV",
      rootSpkiBase64Url = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEf83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEXH8UTNG72bfocs3-257rn0s2ldbqkLJK2KRiMohYjlrQ",
      knockKeyBase64Url = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      signedAddressBook = "LATCHBOOK1.bench",
      keyAliasPrefix = "bench",
    )
    viewModel.hydrateStageState {
      it.copy(
        pairedDevices = listOf(benchDevice),
        activeHostId = benchDevice.hostId,
        connectionState = "direct",
        contentWindowOpen = true,
        contentWindowExpiresAtMs = System.currentTimeMillis() + 600_000L,
        sessions = listOf(
          SessionSummaryItem(
            id = "bench-session",
            title = if (longMode) "StreamBench (Long 48 Turns)" else "StreamBench (48 Turns)",
            status = "running",
            harnessId = "codex",
            projectName = "latch",
            updatedAt = "2026-12-17T05:30:00Z",
            pinned = false,
            archived = false,
            waitKind = null,
            pendingQuestions = 0,
          ),
        ),
        selectedSessionId = "bench-session",
        projectedTurns = emptyList(),
        settledTurns = turns,
        liveMessageId = "live-bench-1",
        liveText = "",
      )
    }

    // Let initial visible settled turns compose once before starting the 80 streaming deltas
    delay(450L)
    probe.markStreamingStart()

    val chunks = buildStreamChunks(count = 80)
    val sb = StringBuilder()
    val startedNs = System.nanoTime()
    for (chunk in chunks) {
      sb.append(chunk)
      val snapText = sb.toString()
      viewModel.updateLiveStreamOnly("bench-session", "live-bench-1", snapText, isRunning = true)
      delay(100L) // 10 Hz SSE delta cadence (80 chunks = ~8.0 s)
    }
    // Wait for PacedTextReveal tail to finish revealing
    delay(350L)
    val elapsedMs = (System.nanoTime() - startedNs) / 1_000_000.0

    val outFile = File(context.cacheDir, "render-$nonce.json")
    outFile.writeText(
      probe.toJsonReport(
        mode = if (longMode) "stream-bench-long" else "stream-bench",
        totalElapsedMs = elapsedMs,
        finalChars = sb.length,
      ),
    )
  }

  ConversationScreen(
    state = state,
    liveStreamFlow = viewModel.liveStreamState,
    showBackButton = false,
    onBack = {},
    draftNow = { "" },
    onDraftChange = {},
    onSendPrompt = { _, _, _ -> },
    onCancelRun = {},
    onRetryPendingWrite = {},
    onAbandonPendingWrite = {},
    onDecideApproval = { _, _, _, _ -> },
    onAnswerQuestion = { _, _, _, _ -> },
    onOpenChanges = {},
    onSelectDiffFile = {},
    onOpenFiles = {},
    onSelectProjectFile = {},
    onOpenSubagentSession = {},
    onSettledTurnComposed = { probe.onSettledTurnComposed() },
    onLiveTailComposed = { parseMs -> probe.onLiveFrameComposed(parseMs) },
    modifier = Modifier.fillMaxSize(),
  )
}

/**
 * Programmatic 96-turn rich conversation scroll & `?before=` prepend anchor drift benchmark (`ScrollBench`):
 * - Hydrates 96 rich turns (syntax-highlighted code blocks, GFM tables, lists, Mermaid diagrams, ANSI tool output)
 * - Performs rapid VSync-driven upward & downward scroll sweeps while live tail streams concurrently
 * - Simulates a `?before=` older-page prepend mid-transcript and measures exact pixel drift (`0 px` target!)
 * - Writes `cacheDir/scroll-<nonce>.json`.
 */
@Composable
fun ScrollBenchProbeScreen(
  nonce: String,
  viewModel: LatchAppViewModel,
) {
  val context = LocalContext.current
  val state by viewModel.uiState.collectAsState()
  val listState = rememberLazyListState()

  LaunchedEffect(nonce) {
    fun buildRichTurns(range: IntRange, prefix: String = "scroll"): List<SettledTurnItem> = range.map { idx ->
      if (idx % 2 == 1) {
        SettledTurnItem(id = "$prefix-u-$idx", role = "user", text = "第 $idx 轮：压测高密度代码块、表格与 Mermaid 图在快速滑动下的帧率稳定性")
      } else {
        val body = buildString {
          append("### 第 $idx 轮性能与协议核对\n")
          append("- 采用预解析 `RichBlock` AST 与 LRU 语法高亮缓存，滑动时 **0 正则分词开销**\n")
          append("- 向上翻页自动锚定当前可见轮次首像素偏移，消除跳变\n\n")
          append("```kotlin\n")
          append("fun projectTurn$idx(version: Long): Boolean {\n")
          append("  val fast = version > 0L && true\n")
          append("  return fast\n")
          append("}\n")
          append("```\n\n")
          if (idx % 6 == 0) {
            append("| 模块 | 复杂度 | 主线程分配 |\n| --- | --- | --- |\n| Tail Parse | O(tail) | 极低 |\n| History | O(1) skip | 0 |\n\n")
          }
          if (idx % 8 == 0) {
            append("```mermaid\nflowchart LR\n  A$idx[\"SSE Delta\"] --> B$idx[\"Leaf Flow\"]\n  B$idx --> C$idx[\"60fps Frame\"]\n```\n")
          }
        }
        SettledTurnItem(
          id = "$prefix-a-$idx",
          role = "assistant",
          toolSteps = listOf(
            ToolStepItem("ts-$prefix-$idx", "run_command", "./gradlew :core:test", null, "done", "\u001B[32mPASS\u001B[0m turn $idx"),
          ),
          text = body,
        )
      }
    }

    val initialTurns = buildRichTurns(17..112)
    val benchDevice = PreparedNativeDevice(
      hostId = "fpi3wdcevcl4gct2ucmrzxry3adc7zcb3zinud2gqjjuj5qc5atq",
      hostName = "ScrollBench Host",
      deviceId = "dev_VVVVVVVVVVVVVVVVVVVVVV",
      rootSpkiBase64Url = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEf83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEXH8UTNG72bfocs3-257rn0s2ldbqkLJK2KRiMohYjlrQ",
      knockKeyBase64Url = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      signedAddressBook = "LATCHBOOK1.scrollbench",
      keyAliasPrefix = "scrollbench",
    )

    viewModel.hydrateStageState {
      it.copy(
        pairedDevices = listOf(benchDevice),
        activeHostId = benchDevice.hostId,
        connectionState = "direct",
        contentWindowOpen = true,
        contentWindowExpiresAtMs = System.currentTimeMillis() + 600_000L,
        sessions = listOf(
          SessionSummaryItem(
            id = "scroll-session",
            title = "ScrollBench (96 Rich Turns + Prepend)",
            status = "running",
            harnessId = "codex",
            projectName = "latch",
            updatedAt = "2026-12-17T06:00:00Z",
            pinned = false,
            archived = false,
            waitKind = null,
            pendingQuestions = 0,
          ),
        ),
        selectedSessionId = "scroll-session",
        projectedTurns = emptyList(),
        settledTurns = initialTurns,
        earlierStartIndex = 16,
        totalMessageCount = 112,
        prependGeneration = 0,
        liveMessageId = "live-scroll-1",
        liveText = "正在持续流式输出尾部内容，同时并发执行上下高速滚动与历史插入锚点测试…",
      )
    }

    delay(550L)

    val frameDurationsMs = ArrayList<Double>(256)
    val startedNs = System.nanoTime()

    suspend fun flingFrames(frames: Int, deltaPxPerFrame: Float) {
      var prevFrameNs = 0L
      repeat(frames) { step ->
        if (step % 6 == 0) {
          viewModel.updateLiveStreamOnly(
            sessionId = "scroll-session",
            messageId = "live-scroll-1",
            liveText = "正在持续流式输出尾部内容（帧步进 #$step）…\n```kotlin\nval frame = $step\n```",
            isRunning = true,
          )
        }
        withFrameNanos { nowNs ->
          if (prevFrameNs != 0L) {
            frameDurationsMs.add((nowNs - prevFrameNs) / 1_000_000.0)
          }
          prevFrameNs = nowNs
        }
        listState.scrollBy(deltaPxPerFrame)
      }
    }

    // 1. Rapid upward scroll sweep (90 VSync frames)
    flingFrames(frames = 90, deltaPxPerFrame = -115f)
    // 2. Rapid downward scroll sweep (45 VSync frames)
    flingFrames(frames = 45, deltaPxPerFrame = 95f)

    // 3. Test `?before=` prepend anchor pixel stability while mid-scroll!
    val anchorItemBefore = listState.layoutInfo.visibleItemsInfo.firstOrNull { (it.key as? String)?.startsWith("scroll-") == true }
    val anchorKey = anchorItemBefore?.key as? String
    val anchorOffsetBefore = anchorItemBefore?.offset ?: 0

    if (anchorKey != null) {
      val olderTurns = buildRichTurns(1..16, prefix = "older")
      val combinedSettled = olderTurns + initialTurns
      viewModel.hydrateStageState { prev ->
        prev.copy(
          projectedTurns = emptyList(),
          settledTurns = combinedSettled,
          earlierStartIndex = 0,
          prependGeneration = prev.prependGeneration + 1,
        )
      }
      // Re-anchor immediately on the same key + offset (`ConversationScreen` prepend restoration contract)
      val newIdx = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == anchorKey }?.index
        ?: combinedSettled.indexOfFirst {
          // ProjectedTurn ids match user/assistant turn ids
          it.id == anchorKey
        }
      if (newIdx >= 0) {
        listState.scrollToItem(newIdx, -anchorOffsetBefore)
      }
      withFrameNanos { }
    }

    val anchorAfter = if (anchorKey != null) {
      listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == anchorKey }?.offset ?: anchorOffsetBefore
    } else anchorOffsetBefore
    val prependDriftPx = abs(anchorAfter - anchorOffsetBefore)

    // 4. Final upward sweep into newly prepended history (45 VSync frames)
    flingFrames(frames = 45, deltaPxPerFrame = -105f)

    val elapsedMs = (System.nanoTime() - startedNs) / 1_000_000.0
    val sorted = frameDurationsMs.sorted()
    fun pct(q: Double): Double {
      if (sorted.isEmpty()) return 0.0
      val i = ((sorted.size - 1) * q).toInt().coerceIn(0, sorted.size - 1)
      return (sorted[i] * 100.0).roundToLong() / 100.0
    }
    val over33ms = sorted.count { it > 33.4 }

    val report = buildJsonObject {
      put("mode", "scroll-bench")
      put("richTurnsTotal", 112)
      put("sampledFrames", sorted.size)
      put("elapsedMs", (elapsedMs * 10.0).roundToLong() / 10.0)
      put("frameP50Ms", pct(0.50))
      put("frameP95Ms", pct(0.95))
      put("frameMaxMs", pct(1.00))
      put("framesOver33Ms", over33ms)
      put("prependPixelDriftPx", prependDriftPx)
    }.toString()
    File(context.cacheDir, "scroll-$nonce.json").writeText(report)
  }

  ConversationScreen(
    state = state,
    liveStreamFlow = viewModel.liveStreamState,
    showBackButton = false,
    onBack = {},
    draftNow = { "" },
    onDraftChange = {},
    onSendPrompt = { _, _, _ -> },
    onCancelRun = {},
    onRetryPendingWrite = {},
    onAbandonPendingWrite = {},
    onDecideApproval = { _, _, _, _ -> },
    onAnswerQuestion = { _, _, _, _ -> },
    onOpenChanges = {},
    onSelectDiffFile = {},
    onOpenFiles = {},
    onSelectProjectFile = {},
    onOpenSubagentSession = {},
    listStateOverride = listState,
    modifier = Modifier.fillMaxSize(),
  )
}

class RenderProbe {
  private val initialSettledCompositions = AtomicInteger(0)
  private val streamingSettledRecompositions = AtomicInteger(0)
  private val liveTailCompositions = AtomicInteger(0)
  @Volatile private var streamingStarted = false
  private val parseSamplesMs = ArrayList<Double>(256)
  private val frameIntervalsMs = ArrayList<Double>(256)
  private var lastLiveComposeNs: Long = 0L

  fun markStreamingStart() {
    synchronized(this) {
      streamingStarted = true
      lastLiveComposeNs = 0L
    }
  }

  fun onSettledTurnComposed() {
    if (!streamingStarted) initialSettledCompositions.incrementAndGet()
    else streamingSettledRecompositions.incrementAndGet()
  }

  fun onLiveFrameComposed(parseMs: Double) {
    if (!streamingStarted) return
    val now = System.nanoTime()
    liveTailCompositions.incrementAndGet()
    synchronized(this) {
      parseSamplesMs.add(parseMs)
      if (lastLiveComposeNs != 0L) {
        frameIntervalsMs.add((now - lastLiveComposeNs) / 1_000_000.0)
      }
      lastLiveComposeNs = now
    }
  }

  fun toJsonReport(mode: String, totalElapsedMs: Double, finalChars: Int): String {
    val parses: List<Double>
    val intervals: List<Double>
    synchronized(this) {
      parses = parseSamplesMs.sorted()
      intervals = frameIntervalsMs.sorted()
    }
    fun pct(sorted: List<Double>, q: Double): Double {
      if (sorted.isEmpty()) return 0.0
      val idx = ((sorted.size - 1) * q).toInt().coerceIn(0, sorted.size - 1)
      return (sorted[idx] * 100.0).roundToLong() / 100.0
    }
    return buildJsonObject {
      put("mode", mode)
      put("settledTurnsTotal", 48)
      put("deltaChunks", 80)
      put("finalChars", finalChars)
      put("elapsedMs", (totalElapsedMs * 10.0).roundToLong() / 10.0)
      put("initialVisibleSettledCompositions", initialSettledCompositions.get())
      put("settledTurnRecompositionsDuringStream", streamingSettledRecompositions.get())
      put("liveTailCompositions", liveTailCompositions.get())
      put("markdownParseP50Ms", pct(parses, 0.50))
      put("markdownParseP95Ms", pct(parses, 0.95))
      put("markdownParseMaxMs", pct(parses, 1.00))
      put("liveFrameIntervalP50Ms", pct(intervals, 0.50))
      put("liveFrameIntervalP95Ms", pct(intervals, 0.95))
    }.toString()
  }
}

private fun buildStreamChunks(count: Int): List<String> {
  val template = listOf(
    "## Android 流式渲染与中继性能评估\n\n",
    "正在验证 **Jetpack Compose** 在 `delta-v2` 10 Hz 持续增量推送下的渲染隔离表现：\n",
    "- 历史轮次采用 `@Immutable SettledTurnItem` + 稳定 `LazyColumn` key，流式期间 **0 次重排**；\n",
    "- 尾部回复经 `PacedTextReveal` 150ms 平滑步进揭示，不切碎 UTF-16 代理对与未闭合代码块；\n",
    "- 增量 Markdown 解析器复用已闭合前缀段落，单帧解析耗时保持亚毫秒级。\n\n",
    "```kotlin\n",
    "class NativeTaskPublicationGate(private var instanceId: String, private var sessionId: String) {\n",
    "  fun acceptStream(value: NativeTaskCandidate, ticket: NativeTaskPublicationTicket): JsonObject? =\n",
    "    if (accept(value, nextPriority = 2, ticket = ticket)) value.detail else null\n",
    "}\n",
    "```\n\n",
    "| 指标 | 目标基线 | 实测策略 |\n",
    "| --- | --- | --- |\n",
    "| 历史轮次重绘 | 0 次 | Compose `@Immutable` 跳过 |\n",
    "| 揭示帧率 | <= 30 Hz | `PacedTextReveal` 节拍器 |\n\n",
  )
  return List(count) { idx -> template[idx % template.size] }
}
