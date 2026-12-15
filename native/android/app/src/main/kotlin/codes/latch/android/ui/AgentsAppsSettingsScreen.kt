package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.PersonalAgentItem
import codes.latch.android.theme.AccentChoice
import codes.latch.android.theme.AgentAvatarPalette
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.theme.MotionChoice
import codes.latch.android.theme.SurfacePaletteChoice
import codes.latch.android.theme.ThemeModeChoice

private data class AgentTemplatePreset(
  val titleZh: String,
  val descZh: String,
  val instructionsZh: String,
)

private val AGENT_TEMPLATES = listOf(
  AgentTemplatePreset("代码审查官", "按仓库安全与边界不变量审查改动", "只报告可复现的 P0/P1 缺陷，附具体文件与行号建议。"),
  AgentTemplatePreset("架构顾问", "梳理模块依赖、状态机与重构切口", "先给简洁结论与权衡对比，再列分步落地方案。"),
  AgentTemplatePreset("性能诊断师", "定位渲染掉帧、流式吞吐与内存瓶颈", "基于量化指标（p50/p95、吞吐、重排次数）定位瓶颈。"),
  AgentTemplatePreset("发布巡检员", "核对构建检查、测试计划与文档同步", "严格区分已执行与未执行的检查项，如实汇报。"),
  AgentTemplatePreset("通用工作助手", "日常问答、总结与跨项目协调", "先说结论，回答简洁准确。"),
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PersonalAgentsScreen(
  state: LatchUiState,
  onCreateAgent: (name: String, description: String, instructions: String, harnessId: String) -> Unit,
  onStartAgentChat: (PersonalAgentItem, String) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var creatorOpen by rememberSaveable { mutableStateOf(false) }
  var chatTarget by remember { mutableStateOf<PersonalAgentItem?>(null) }

  Column(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.sidebar)
      .testTag("personal_agents_screen"),
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Column(modifier = Modifier.weight(1f)) {
        Text(if (isZh) "我的 Agent" else "My Agents", style = MaterialTheme.typography.headlineSmall, color = colors.ink)
        Text(
          text = if (isZh) "持久对话、专属指令与私有记忆均保存在你的 Mac 上" else "Persistent chats & memories stored on your Mac",
          style = MaterialTheme.typography.bodySmall,
          color = colors.muted,
        )
      }
      Button(
        onClick = { creatorOpen = true },
        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
        modifier = Modifier
          .heightIn(min = 44.dp)
          .testTag("create_agent_btn"),
      ) {
        Text(if (isZh) "+ 新建" else "+ New")
      }
    }

    HorizontalDivider(color = colors.line)

    LazyColumn(
      modifier = Modifier.fillMaxSize(),
      contentPadding = PaddingValues(14.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      if (state.personalAgents.isEmpty()) {
        item {
          Column(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(12.dp))
              .background(colors.card)
              .border(1.dp, colors.line, RoundedCornerShape(12.dp))
              .padding(20.dp),
          ) {
            Text(
              text = if (isZh) "尚未创建个人 Agent" else "No Personal Agents Yet",
              style = MaterialTheme.typography.titleMedium,
              color = colors.ink,
            )
            Spacer(Modifier.height(6.dp))
            Text(
              text = if (isZh) "可从内置 5 套角色模板一键创建，随时从手机发起持久对话或派发代码任务。" else "Create one from 5 built-in templates.",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.muted,
            )
          }
        }
      }

      items(state.personalAgents, key = { it.id }) { agent ->
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.card)
            .border(1.dp, colors.line, RoundedCornerShape(12.dp))
            .clickable { chatTarget = agent }
            .padding(14.dp)
            .testTag("agent_card_${agent.id}"),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Box(
            modifier = Modifier
              .size(44.dp)
              .clip(CircleShape)
              .background(AgentAvatarPalette.plate(agent.hue, colors.isDark))
              .border(1.dp, AgentAvatarPalette.stroke(agent.hue, colors.isDark), CircleShape),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = "[·_·]",
              fontFamily = FontFamily.Monospace,
              fontSize = 11.sp,
              fontWeight = FontWeight.Bold,
              color = AgentAvatarPalette.stroke(agent.hue, colors.isDark),
            )
          }
          Spacer(Modifier.width(12.dp))
          Column(modifier = Modifier.weight(1f)) {
            Text(agent.name, style = MaterialTheme.typography.titleSmall, color = colors.ink)
            if (agent.description.isNotBlank()) {
              Text(agent.description, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 2)
            }
            Spacer(Modifier.height(4.dp))
            Text(
              text = "${agent.harnessId} · ${if (isZh) "记忆 ${agent.memoryCount}" else "${agent.memoryCount} memories"}",
              style = MaterialTheme.typography.labelMedium,
              color = colors.faint,
            )
          }
          OutlinedButton(
            onClick = {
              if (agent.chatSessionId != null) onStartAgentChat(agent, "")
              else chatTarget = agent
            },
            modifier = Modifier.heightIn(min = 40.dp),
          ) {
            Text(if (isZh) "对话" else "Chat", color = colors.accentInk)
          }
        }
      }
    }
  }

  if (creatorOpen) {
    var name by rememberSaveable { mutableStateOf("") }
    var desc by rememberSaveable { mutableStateOf("") }
    var instructions by rememberSaveable { mutableStateOf("先说结论，保持简洁清晰。") }
    val harness = state.availableHarnesses.firstOrNull() ?: "standard"

    ModalBottomSheet(onDismissRequest = { creatorOpen = false }, containerColor = colors.raised) {
      Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) {
        Text(if (isZh) "创建我的 Agent" else "Create Personal Agent", style = MaterialTheme.typography.titleMedium, color = colors.ink)
        Spacer(Modifier.height(10.dp))
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          AGENT_TEMPLATES.forEach { tpl ->
            OutlinedButton(
              onClick = {
                name = tpl.titleZh
                desc = tpl.descZh
                instructions = tpl.instructionsZh
              },
              modifier = Modifier.heightIn(min = 40.dp),
            ) {
              Text(tpl.titleZh, color = colors.ink2)
            }
          }
        }
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
          value = name,
          onValueChange = { name = it },
          label = { Text(if (isZh) "名称" else "Name") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth().testTag("agent_name_input"),
        )
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
          value = desc,
          onValueChange = { desc = it },
          label = { Text(if (isZh) "职责简介" else "Description") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(
          value = instructions,
          onValueChange = { instructions = it },
          label = { Text(if (isZh) "系统指令 (Instructions)" else "Instructions") },
          minLines = 3,
          maxLines = 5,
          modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(14.dp))
        Button(
          onClick = {
            creatorOpen = false
            onCreateAgent(name, desc, instructions, harness)
          },
          enabled = name.isNotBlank(),
          colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("agent_create_submit_btn"),
        ) {
          Text(if (isZh) "保存 Agent" else "Create Agent")
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }

  chatTarget?.let { target ->
    var firstPrompt by rememberSaveable(target.id) { mutableStateOf("") }
    ModalBottomSheet(onDismissRequest = { chatTarget = null }, containerColor = colors.raised) {
      Column(modifier = Modifier.fillMaxWidth().padding(20.dp)) {
        Text("向「${target.name}」发消息", style = MaterialTheme.typography.titleMedium, color = colors.ink)
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
          value = firstPrompt,
          onValueChange = { firstPrompt = it },
          label = { Text(if (isZh) "输入你的问题或待派发任务" else "Message") },
          minLines = 2,
          modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        Button(
          onClick = {
            val p = firstPrompt
            chatTarget = null
            onStartAgentChat(target, p)
          },
          enabled = firstPrompt.isNotBlank(),
          colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) {
          Text(if (isZh) "进入对话" else "Send")
        }
        Spacer(Modifier.height(16.dp))
      }
    }
  }
}

@Composable
fun AppsCatalogScreen(state: LatchUiState) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  Column(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.sidebar)
      .testTag("apps_catalog_screen"),
  ) {
    Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
      Text(if (isZh) "应用与插件面板" else "Apps & Panels", style = MaterialTheme.typography.headlineSmall, color = colors.ink)
      Text(
        text = if (isZh) "运行在已配对 Mac 上的受控扩展应用面板" else "Sandboxed plugin panels hosted on your Mac",
        style = MaterialTheme.typography.bodySmall,
        color = colors.muted,
      )
    }
    HorizontalDivider(color = colors.line)
    LazyColumn(contentPadding = PaddingValues(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
      if (state.appsCatalog.isEmpty()) {
        item {
          Box(
            modifier = Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(12.dp))
              .background(colors.card)
              .border(1.dp, colors.line, RoundedCornerShape(12.dp))
              .padding(20.dp),
          ) {
            Text(
              text = if (isZh) "当前连接的 Mac 尚未安装带应用页的插件。可在 Mac 桌面端「设置 › 插件」中添加。" else "No plugin app pages installed on this Mac yet.",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.muted,
            )
          }
        }
      }
      items(state.appsCatalog, key = { it.id }) { app ->
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.card)
            .border(1.dp, colors.line, RoundedCornerShape(12.dp))
            .padding(14.dp),
        ) {
          Text(app.title, style = MaterialTheme.typography.titleSmall, color = colors.ink)
          Spacer(Modifier.height(4.dp))
          Text(app.summary, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
  state: LatchUiState,
  onSelectUsageRange: (String) -> Unit,
  onOpenAddComputer: () -> Unit,
  onReconnectComputer: () -> Unit,
  onRemoveComputer: (String) -> Unit,
  onUpdateAppearance: (
    ThemeModeChoice,
    SurfacePaletteChoice,
    AccentChoice,
    MotionChoice,
    LanguageChoice,
    Boolean,
  ) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  val context = LocalContext.current
  var licensesOpen by rememberSaveable { mutableStateOf(false) }

  LazyColumn(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.sidebar)
      .testTag("settings_screen"),
    contentPadding = PaddingValues(16.dp),
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    item {
      Text(if (isZh) "设置" else "Settings", style = MaterialTheme.typography.headlineSmall, color = colors.ink)
    }

    // 1. Paired Computers
    item {
      SettingsCard(title = if (isZh) "已配对电脑" else "Paired Computers") {
        state.pairedDevices.forEach { dev ->
          Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Column(modifier = Modifier.weight(1f)) {
              Text(dev.hostName, style = MaterialTheme.typography.titleSmall, color = colors.ink)
              Text(
                text = "Host ID: ${dev.hostId.take(12)}… · ${state.connectionState}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.muted,
              )
            }
            TextButton(onClick = onReconnectComputer, modifier = Modifier.heightIn(min = 44.dp)) {
              Text(if (isZh) "重连" else "Reconnect", color = colors.accentInk)
            }
            TextButton(
              onClick = { onRemoveComputer(dev.hostId) },
              modifier = Modifier.heightIn(min = 44.dp),
            ) {
              Text(if (isZh) "移除" else "Remove", color = colors.red)
            }
          }
        }
        Spacer(Modifier.height(6.dp))
        OutlinedButton(
          onClick = onOpenAddComputer,
          modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
        ) {
          Text(if (isZh) "+ 配对新电脑" else "+ Pair Another Mac", color = colors.ink)
        }
      }
    }

    // 2. Quota & Usage (注意：模型密钥只在本机 Mac 填写，不返回任何设备 `AGENTS.md`)
    item {
      SettingsCard(title = if (isZh) "额度与用量" else "Quota & Token Usage") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf("24h", "7d", "30d", "90d").forEach { r ->
            val sel = state.usageRange == r
            OutlinedButton(
              onClick = { onSelectUsageRange(r) },
              modifier = Modifier.heightIn(min = 40.dp),
            ) {
              Text(r, color = if (sel) colors.accentInk else colors.muted)
            }
          }
        }
        Spacer(Modifier.height(8.dp))
        Text(
          text = if (isZh) "区间累计用量：${state.usageTotalTokensText}" else "Total Usage: ${state.usageTotalTokensText}",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
        state.quotaRows.forEach { q ->
          Spacer(Modifier.height(10.dp))
          Row(verticalAlignment = Alignment.CenterVertically) {
            Text(q.label, style = MaterialTheme.typography.bodySmall, color = colors.ink, modifier = Modifier.weight(1f))
            Text("${q.usedPercent}% · ${q.windowText}", style = MaterialTheme.typography.labelSmall, color = colors.muted)
          }
          Spacer(Modifier.height(4.dp))
          LinearProgressIndicator(
            progress = { q.usedPercent / 100f },
            color = when (q.state) {
              "exhausted" -> colors.red
              "warning" -> colors.amber
              else -> colors.accent
            },
            trackColor = colors.sunken,
            modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
          )
        }
        Spacer(Modifier.height(8.dp))
        Text(
          text = if (isZh) "模型 API 密钥仅在 Mac 本机填写与保存，不会传输到移动设备。" else "Model API keys stay exclusively on your Mac.",
          style = MaterialTheme.typography.bodySmall,
          color = colors.faint,
        )
      }
    }

    // 3. Security & Biometric Lock
    item {
      SettingsCard(title = if (isZh) "安全与正文验证窗口" else "Security & Content Window") {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(modifier = Modifier.weight(1f)) {
            Text(
              text = if (isZh) "开启正文前要求生物识别验证" else "Require Biometrics for Content Window",
              style = MaterialTheme.typography.bodyMedium,
              color = colors.ink,
            )
            Text(
              text = if (isZh) "每次开启 10 分钟会话正文窗口时调用系统指纹/面容验证；进后台立即撤下私有正文。" else "Prompt Android BiometricPrompt when opening a 10-min content lease.",
              style = MaterialTheme.typography.bodySmall,
              color = colors.muted,
            )
          }
          Switch(
            checked = state.biometricLockEnabled,
            onCheckedChange = { enabled ->
              onUpdateAppearance(
                state.themeMode, state.surfacePalette, state.accentChoice,
                state.motionChoice, state.languageChoice, enabled,
              )
            },
          )
        }
      }
    }

    // 4. Appearance & Language
    item {
      SettingsCard(title = if (isZh) "外观、动效与语言" else "Appearance & Language") {
        Text(if (isZh) "明暗模式" else "Theme Mode", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf(
            ThemeModeChoice.SYSTEM to (if (isZh) "跟随系统" else "System"),
            ThemeModeChoice.LIGHT to (if (isZh) "浅色" else "Light"),
            ThemeModeChoice.DARK to (if (isZh) "深色" else "Dark"),
          ).forEach { (choice, label) ->
            val sel = state.themeMode == choice
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  choice, state.surfacePalette, state.accentChoice,
                  state.motionChoice, state.languageChoice, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 40.dp).testTag("theme_mode_${choice.name}"),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }

        Spacer(Modifier.height(10.dp))
        Text(if (isZh) "底色质感" else "Surface Palette", style = MaterialTheme.typography.labelMedium, color = colors.muted)
        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf(
            SurfacePaletteChoice.INK to (if (isZh) "墨黑/纯白" else "Ink"),
            SurfacePaletteChoice.MIST to (if (isZh) "冷雾" else "Mist"),
            SurfacePaletteChoice.WARM to (if (isZh) "暖纸" else "Warm"),
          ).forEach { (choice, label) ->
            val sel = state.surfacePalette == choice
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  state.themeMode, choice, state.accentChoice,
                  state.motionChoice, state.languageChoice, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 40.dp),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }

        Spacer(Modifier.height(10.dp))
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
        ) {
          Text(if (isZh) "减弱动态效果" else "Reduced Motion", style = MaterialTheme.typography.bodyMedium, color = colors.ink)
          Switch(
            checked = state.motionChoice == MotionChoice.REDUCED,
            onCheckedChange = { red ->
              onUpdateAppearance(
                state.themeMode, state.surfacePalette, state.accentChoice,
                if (red) MotionChoice.REDUCED else MotionChoice.SYSTEM,
                state.languageChoice, state.biometricLockEnabled,
              )
            },
          )
        }

        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          listOf(
            LanguageChoice.ZH_CN to "简体中文",
            LanguageChoice.EN to "English",
          ).forEach { (lang, label) ->
            val sel = state.languageChoice == lang
            OutlinedButton(
              onClick = {
                onUpdateAppearance(
                  state.themeMode, state.surfacePalette, state.accentChoice,
                  state.motionChoice, lang, state.biometricLockEnabled,
                )
              },
              modifier = Modifier.heightIn(min = 40.dp),
            ) {
              Text(label, color = if (sel) colors.accentInk else colors.ink2)
            }
          }
        }
      }
    }

    // 5. About & Bundled Open-Source Licenses
    item {
      SettingsCard(title = if (isZh) "关于 Latch Android" else "About Latch Android") {
        Text(
          text = "Latch Android 0.1.0 · Pure Kotlin & Jetpack Compose",
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
        Spacer(Modifier.height(8.dp))
        OutlinedButton(
          onClick = { licensesOpen = true },
          modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp).testTag("open_licenses_btn"),
        ) {
          Text(if (isZh) "查看开源许可与商标声明" else "Open-Source Licenses & Notices", color = colors.ink)
        }
      }
    }
  }

  if (licensesOpen) {
    val combinedText = remember {
      val files = listOf("NOTICE-android.txt", "SOURCES.txt", "NOTICE-brands.txt", "LICENSE-lobe-icons.txt", "LICENSE-Apache-2.0.txt")
      files.joinToString("\n\n" + "=".repeat(48) + "\n\n") { fname ->
        runCatching {
          context.assets.open("licenses/$fname").bufferedReader().use { it.readText() }
        }.getOrDefault("")
      }
    }
    ModalBottomSheet(onDismissRequest = { licensesOpen = false }, containerColor = colors.raised) {
      LazyColumn(
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 320.dp, max = 560.dp)
          .padding(16.dp),
      ) {
        item {
          Text(combinedText, fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = colors.ink2)
        }
      }
    }
  }
}

@Composable
private fun SettingsCard(
  title: String,
  content: @Composable () -> Unit,
) {
  val colors = LocalLatchColors.current
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(12.dp))
      .background(colors.card)
      .border(1.dp, colors.line, RoundedCornerShape(12.dp))
      .padding(16.dp),
  ) {
    Text(title, style = MaterialTheme.typography.titleMedium, color = colors.ink)
    Spacer(Modifier.height(10.dp))
    content()
  }
}
