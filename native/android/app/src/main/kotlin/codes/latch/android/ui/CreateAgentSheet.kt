package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.canEditAgent
import codes.latch.android.theme.AgentAvatarPalette
import codes.latch.android.theme.LocalLatchColors

private data class AgentTemplatePreset(
  val titleZh: String,
  val descZh: String,
  val instructionsZh: String,
  val hue: String,
  val bracket: String,
  val eyes: String,
)

private val AGENT_TEMPLATES = listOf(
  AgentTemplatePreset("代码审查官", "按仓库安全与边界不变量审查改动", "只报告可复现的 P0/P1 缺陷，附具体文件与行号建议。", "pine", "square", "dot"),
  AgentTemplatePreset("架构顾问", "梳理模块依赖、状态机与重构切口", "先给简洁结论与权衡对比，再列分步落地方案。", "slate", "curly", "oval"),
  AgentTemplatePreset("性能诊断师", "定位渲染掉帧、流式吞吐与内存瓶颈", "基于量化指标（p50/p95、吞吐、重排次数）定位瓶颈。", "wisteria", "angle", "dot"),
  AgentTemplatePreset("发布巡检员", "核对构建检查、测试计划与文档同步", "严格区分已执行与未执行的检查项，如实汇报。", "sand", "round", "arc"),
  AgentTemplatePreset("通用工作助手", "日常问答、总结与跨项目协调", "先说结论，回答简洁准确。", "moss", "round", "dot"),
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CreateAgentSheet(
  state: LatchUiState, onDismiss: () -> Unit, onRetry: () -> Unit, onAbandon: () -> Unit, onRefresh: () -> Unit,
  onCreateAgent: (String, String, String, String, String, String, String) -> Unit,
) {
  val colors = LocalLatchColors.current
  val isZh = state.isZh
  var name by remember { mutableStateOf("") }
  var desc by remember { mutableStateOf("") }
  var instructions by remember { mutableStateOf("先说结论，保持简洁清晰。") }
  var selectedHue by remember { mutableStateOf("pine") }
  var selectedBracket by remember { mutableStateOf("square") }
  var selectedEyes by remember { mutableStateOf("dot") }
  var selectedHarness by remember {
    mutableStateOf(state.availableHarnesses.firstOrNull() ?: "standard")
  }

  var colorsOpen by remember { mutableStateOf(false) }
  var edited by remember { mutableStateOf(false) }
  var replace by remember { mutableStateOf<AgentTemplatePreset?>(null) }
  fun applyTemplate(template: AgentTemplatePreset) {
    name = template.titleZh
    desc = template.descZh
    instructions = template.instructionsZh
    selectedHue = template.hue
    selectedBracket = template.bracket
    selectedEyes = template.eyes
    edited = false
  }
  replace?.let { template ->
    AgentConfirm(isZh, if (isZh) "切换到${template.titleZh}？" else "Apply ${template.titleZh}?",
      if (isZh) "将覆盖已填的名称、简介、角色指令和头像。" else "This replaces the name, description, instructions and avatar.",
      if (isZh) "使用模板" else "Apply", { replace = null }, { applyTemplate(template) })
  }
  val startedAt = remember { state.agentsCreated }
  val saving = state.agentRequest != null || state.pendingWrite?.fromAgent == true
  val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
  LaunchedEffect(state.agentsCreated) { if (state.agentsCreated != startedAt) onDismiss() }
  ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, containerColor = colors.raised, dragHandle = {
    Box(Modifier.padding(vertical = 8.dp).size(32.dp, 4.dp).background(colors.lineStrong, CircleShape))
  }) {
    Column(Modifier.fillMaxWidth().imePadding()) {
      Column(
        modifier = Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState())
          .padding(horizontal = 18.dp, vertical = 8.dp),
      ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          AgentFace(
            hue = selectedHue,
            bracket = selectedBracket,
            eyes = selectedEyes,
            size = 42.dp,
          )
          Spacer(Modifier.width(12.dp))
          Column(modifier = Modifier.weight(1f)) {
            Text(
              text = if (isZh) "新建 Agent" else "New Agent",
              style = MaterialTheme.typography.titleMedium,
              color = colors.ink,
            )
            Text(
              text = if (isZh) "对话与记忆保存在配对电脑上" else "Stored on your paired Mac",
              style = MaterialTheme.typography.bodySmall,
              color = colors.muted,
            )
          }
          TextButton(enabled = !saving, onClick = { colorsOpen = !colorsOpen }, modifier = Modifier.semantics { selected = colorsOpen }) {
            Text(if (isZh) "换色" else "Color", color = colors.accentInk)
          }
        }

        Spacer(Modifier.height(6.dp))
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          AGENT_TEMPLATES.forEach { tpl ->
            OutlinedButton(
              enabled = !saving,
              onClick = {
                if (edited) replace = tpl else applyTemplate(tpl)
              },
              contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 6.dp),
              modifier = Modifier.heightIn(min = 38.dp),
            ) {
              Text(tpl.titleZh, color = colors.ink2, style = MaterialTheme.typography.labelLarge)
            }
          }
        }

        if (colorsOpen) {
          Spacer(Modifier.height(6.dp))
          Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            AgentAvatarPalette.allHueNames.filterNot { it == "neutral" }.forEach { hueName ->
              val sel = hueName == selectedHue
              Box(
                modifier = Modifier
                  .size(36.dp)
                  .clip(CircleShape)
                  .background(AgentAvatarPalette.plate(hueName, colors.isDark))
                  .border(
                    width = if (sel) 2.dp else 1.dp,
                    color = if (sel) colors.ink else AgentAvatarPalette.stroke(hueName, colors.isDark),
                    shape = CircleShape,
                  )
                  .semantics { contentDescription = if (isZh) "头像颜色 $hueName" else "Avatar color $hueName"
                    selected = sel }
                  .clickable(enabled = !saving) { selectedHue = hueName },
                contentAlignment = Alignment.Center,
              ) {
                Box(
                  modifier = Modifier
                    .size(10.dp)
                    .clip(CircleShape)
                    .background(AgentAvatarPalette.stroke(hueName, colors.isDark)),
                )
              }
            }
          }
        }

        if (state.availableHarnesses.size > 1) {
          Spacer(Modifier.height(6.dp))
          Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            state.availableHarnesses.forEach { hid ->
              val sel = selectedHarness == hid
              Surface(
                shape = RoundedCornerShape(8.dp),
                color = if (sel) colors.rowSelectedFill else colors.card,
                modifier = Modifier
                  .border(
                    1.dp,
                    if (sel) colors.rowSelectedBorder else colors.line,
                    RoundedCornerShape(8.dp),
                  )
                  .semantics { selected = sel }
                  .clickable(enabled = !saving) { selectedHarness = hid },
              ) {
                Row(
                  modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                  EngineTile(harnessId = hid, size = 15.dp)
                  Text(engineDisplayName(hid), style = MaterialTheme.typography.labelMedium, color = colors.ink)
                }
              }
            }
          }
        }

        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
          value = name,
          enabled = !saving,
          onValueChange = { name = it; edited = true },
          label = { Text(if (isZh) "名称" else "Name") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth().testTag("agent_name_input"),
        )
        Spacer(Modifier.height(4.dp))
        OutlinedTextField(
          value = desc,
          enabled = !saving,
          onValueChange = { desc = it; edited = true },
          label = { Text(if (isZh) "职责简介" else "Description") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(4.dp))
        OutlinedTextField(
          value = instructions,
          enabled = !saving,
          onValueChange = { instructions = it; edited = true },
          label = { Text(if (isZh) "角色指令" else "Instructions") },
          minLines = 2,
          maxLines = 5,
          modifier = Modifier.fillMaxWidth(),
        )
      }
      HorizontalDivider(color = colors.line)
      if (state.pendingWrite?.fromAgent == true) AgentPendingWrite(state, onRetry, onAbandon)
      else Column(Modifier.padding(horizontal = 18.dp, vertical = 8.dp)) {
        if (state.toastIsError && !state.toastMessage.isNullOrBlank()) {
          Row(verticalAlignment = Alignment.CenterVertically) {
            Text(state.toastMessage, color = colors.red, style = MaterialTheme.typography.bodySmall, maxLines = 3,
              modifier = Modifier.weight(1f))
            TextButton(onClick = onRefresh) { Text(if (isZh) "刷新" else "Refresh") }
          }
        }
        Button(
          onClick = { onCreateAgent(name, desc, instructions, selectedHarness, selectedHue, selectedBracket, selectedEyes) },
          enabled = name.isNotBlank() && state.canEditAgent() && selectedHarness in state.availableHarnesses,
          colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
          modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp).testTag("agent_create_submit_btn"),
        ) {
          Text(if (saving) (if (isZh) "正在保存…" else "Saving…") else (if (isZh) "保存 Agent" else "Create Agent"))
        }
      }
    }
  }
}
