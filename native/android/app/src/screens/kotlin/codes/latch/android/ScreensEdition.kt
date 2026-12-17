package codes.latch.android

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.fragment.app.FragmentActivity
import codes.latch.android.model.ApprovalCardItem
import codes.latch.android.model.ApprovalOptionItem
import codes.latch.android.model.CodeSubView
import codes.latch.android.model.LatchAppViewModel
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
import codes.latch.android.model.WorkProposalItem
import codes.latch.android.security.DeviceIdentityManager
import codes.latch.android.security.EditionBridge
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.android.ui.ConversationScreen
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
import kotlin.math.roundToLong

/**
 * Non-shipping visual verification & Compose streaming benchmark edition (`src/screens/`, `codes.latch.android.screens`).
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
    LaunchedEffect(scene, darkFlag) {
      if (darkFlag == "dark") viewModel.updateAppearance(themeMode = ThemeModeChoice.DARK)
      else if (darkFlag == "light") viewModel.updateAppearance(themeMode = ThemeModeChoice.LIGHT)
      if (!scene.isNullOrBlank()) {
        ScreensStage.applyCannedScene(scene, viewModel)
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
        if (index != 1) put("attachmentCount", if (index == 0) 2 else 1)
        if (paused) put("reason", if (index == 0) "请在原手机上核对后发送或引导" else "队列已暂停，请确认后发送")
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
    val sampleSessions = listOf(
      SessionSummaryItem(
        id = "sess-approval",
        title = "升级 Android TLS 1.3 握手与双向固定",
        status = "waiting-approval",
        harnessId = "codex",
        projectName = "latch",
        updatedAt = "2026-12-15T05:00:00Z",
        pinned = false,
        archived = false,
        waitKind = "approval",
        pendingQuestions = 0,
      ),
      SessionSummaryItem(
        id = "sess-running",
        title = "压测 delta-v2 流式帧率与中继吞吐",
        status = "running",
        harnessId = "claude-agent",
        projectName = "latch",
        updatedAt = "2026-12-15T05:01:00Z",
        pinned = true,
        archived = false,
        waitKind = null,
        pendingQuestions = 0,
      ),
      SessionSummaryItem(
        id = "sess-done",
        title = "核对共享安全向量 security-v1 与 link-v1",
        status = "idle",
        harnessId = "standard",
        projectName = "latch",
        updatedAt = "2026-12-15T04:50:00Z",
        pinned = false,
        archived = false,
        waitKind = null,
        pendingQuestions = 0,
      ),
    )
    val sampleTurns = listOf(
      SettledTurnItem(
        id = "t-1",
        role = "user",
        text = "帮我实现纯 Kotlin 的 Android 端增量流投影并核对全部共享向量",
      ),
      SettledTurnItem(
        id = "t-2",
        role = "assistant",
        reasoning = "先检查 task-delta-v1.json 中的 UTF-8 偏移与高低代理项边界，再构建单调版本闸门。",
        toolSteps = listOf(
          ToolStepItem(
            id = "step-1",
            name = "run_command",
            displayCommand = "./gradlew :core:test",
            shellWrapper = "/bin/zsh -lc",
            status = "done",
            outputPreview = "BUILD SUCCESSFUL in 2s · 5/5 vector suites passed",
          ),
        ),
        text = """
          已完成 `:core` 原生协议层并通过全部共享向量校验：
          - `security-v1` 与 `link-v1` 双向签名及地址簿校验通过
          - `delta-v2` 增量投影与 `NativeTaskPublicationGate` 版本闸门就绪

          ```kotlin
          val gate = NativeTaskPublicationGate(instanceId, sessionId)
          val accepted = gate.acceptStream(candidate, gate.capture())
          ```

          ```mermaid
          flowchart LR
            Android["Android Jetpack Compose"] --> Host["Latch Node Host"]
            Host --> Agent["ACP Harness"]
          ```
        """.trimIndent(),
      ),
    )

    viewModel.hydrateStageState { prev ->
      prev.copy(
        pairedDevices = listOf(fakeMac),
        activeHostId = fakeMac.hostId,
        connectionState = "direct",
        contentWindowOpen = true,
        availableHarnesses = listOf("standard", "codex", "claude-agent"),
        availableProjects = listOf("latch" to "latch", "plugins" to "latch-plugins"),
        sessions = sampleSessions,
        settledTurns = sampleTurns,
        quotaRows = listOf(
          QuotaMeterRow("codex", "Codex 5h 窗口", 42, "3h 18m 后重置", "normal"),
          QuotaMeterRow("claude-agent", "Claude 周额度", 84, "周四重置", "warning"),
        ),
        usageTotalTokensText = "1,284,600 tokens",
        workItems = listOf(
          WorkBoardItem("w-1", "验证 Android 实机模拟器配对与审批流", "连接临时 Host 跑通全链路", "", "running", "high", 2, listOf("sess-running"), listOf("android")),
          WorkBoardItem("w-2", "采集 Jetpack Compose 流式帧耗时指标", "运行 StreamBench 与 gfxinfo", "", "todo", "mid", 1, emptyList(), listOf("perf")),
          WorkBoardItem("w-3", "完成 :core 六套共享向量对齐", "", "JUnit 全部通过", "done", "high", 3, listOf("sess-done"), listOf("protocol")),
        ),
        workProposals = listOf(
          WorkProposalItem("wpp-1", "补充平板横屏双栏布局回归截图", "来自会话的布局覆盖建议", 1),
        ),
        personalAgents = listOf(
          PersonalAgentItem("agt-1", "安全审阅官", "按 Latch 安全不变量核查 P0/P1 风险", "只报告可复现的边界缺陷", "codex", "pine", 6, null),
          PersonalAgentItem("agt-2", "性能诊断师", "追踪流式重绘与中继吞吐表现", "输出 p50/p95 与分配指标", "standard", "slate", 3, null),
        ),
        topTab = when (scene) {
          "agents" -> TopTab.AGENTS
          "settings" -> TopTab.SETTINGS
          else -> TopTab.CODE
        },
        codeSubView = if (scene == "board") CodeSubView.BOARD else CodeSubView.SESSIONS,
        selectedSessionId = when (scene) {
          "conversation", "approval", "question" -> "sess-approval"
          "prompt-queue", "prompt-queue-paused" -> "sess-running"
          else -> null
        },
        queuedPrompts = promptQueue(scene),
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
        activeQuestions = if (scene == "question") {
          listOf(
            QuestionCardItem(
              id = "q-1",
              sessionId = "sess-approval",
              title = "请选择 Android 构建变体策略",
              prompts = listOf(
                QuestionPromptItem(
                  id = "flavor",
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
        } else emptyList(),
      )
    }
  }
}

/**
 * Mirrors iOS `StreamBench.swift` + `RenderProbe.swift`:
 * Hydrates 48 settled history turns + streams 80 live Markdown/code/table delta chunks at 10 Hz (~8 s),
 * counting Jetpack Compose recompositions on settled turns vs live tail and writing `cacheDir/render-<nonce>.json`.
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
              append("- 分段 $p：保持 `SettledTurnItem` 引用稳定，确保 `LazyColumn` 零历史重排。\n")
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
        sessions = listOf(
          SessionSummaryItem(
            id = "bench-session",
            title = if (longMode) "StreamBench (Long 48 Turns)" else "StreamBench (48 Turns)",
            status = "running",
            harnessId = "codex",
            projectName = "latch",
            updatedAt = "2026-12-15T05:30:00Z",
            pinned = false,
            archived = false,
            waitKind = null,
            pendingQuestions = 0,
          ),
        ),
        selectedSessionId = "bench-session",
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
      viewModel.hydrateStageState { it.copy(liveText = snapText) }
      delay(100L) // 10 Hz SSE delta cadence (80 chunks = ~8.0 s)
    }
    // Wait for PacedTextReveal tail to finish revealing
    delay(350L)
    val elapsedMs = (System.nanoTime() - startedNs) / 1_000_000.0

    val outFile = File(context.cacheDir, "render-$nonce.json")
    outFile.writeText(probe.toJsonReport(mode = if (longMode) "stream-bench-long" else "stream-bench", totalElapsedMs = elapsedMs, finalChars = sb.length))
  }

  ConversationScreen(
    state = state,
    showBackButton = false,
    onBack = {},
    onDraftChange = {},
    onSendPrompt = { _, _, _ -> },
    onCancelRun = {},
    onRetryPendingWrite = {},
    onAbandonPendingWrite = {},
    onDecideApproval = { _, _, _, _ -> },
    onAnswerQuestion = { _, _, _ -> },
    onAskSideQuestion = {},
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
