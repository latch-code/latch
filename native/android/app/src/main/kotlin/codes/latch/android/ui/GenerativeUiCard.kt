package codes.latch.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.LatchUiAction
import codes.latch.core.LatchUiBlock
import codes.latch.core.LatchUiChart
import codes.latch.core.LatchUiControlItem
import codes.latch.core.LatchUiDocument
import codes.latch.core.LatchUiExpression
import codes.latch.core.LatchUiFormBlock
import codes.latch.core.LatchUiFormFieldKind
import codes.latch.core.LatchUiMcpApp
import codes.latch.core.LatchUiParser
import codes.latch.core.LatchUiStateValue
import codes.latch.core.LatchUiStreamResult
import codes.latch.core.LatchUiTableCell
import codes.latch.core.LatchUiTone
import codes.latch.core.LatchUiTrend
import codes.latch.core.ProjectedUiCard
import codes.latch.core.RichBlock
import java.util.Locale
import kotlin.math.floor
import kotlin.math.roundToInt

/**
 * Native Jetpack Compose renderer for `latch-ui` / `latch-widget` Markdown fences and standalone tool UI cards.
 * Keeps local reactive control state (`dirtyKeys`) alive across streaming chunks so sliders, switches, and tabs
 * never snap back while later blocks arrive.
 */
@Composable
fun GenerativeUiFenceCard(
  block: RichBlock.GenerativeUi,
  isZh: Boolean,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
  onOpenFile: ((String) -> Unit)? = null,
) {
  val colors = LocalLatchColors.current
  val isWidget = block.language == "latch-widget"

  val result = remember(block.language, block.source, block.closed) {
    if (block.closed) {
      LatchUiStreamResult(LatchUiParser.parseFence(block.language, block.source), null)
    } else {
      LatchUiParser.parseStreaming(block.language, block.source)
    }
  }
  val parsed = result.document
  if (parsed == null && !block.closed) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(12.dp))
        .background(colors.card)
        .border(1.dp, colors.line, RoundedCornerShape(12.dp))
        .padding(12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = colors.muted)
        Text(
          text = result.title ?: if (isWidget) {
            if (isZh) "正在生成交互画布…" else "Generating interactive canvas…"
          } else {
            if (isZh) "正在生成交互视图…" else "Generating interactive view…"
          },
          style = MaterialTheme.typography.titleSmall,
          color = colors.ink,
          modifier = Modifier.weight(1f),
        )
      }
      Box(modifier = Modifier.fillMaxWidth().height(14.dp).clip(RoundedCornerShape(4.dp)).background(colors.sunken))
      Box(modifier = Modifier.fillMaxWidth(0.6f).height(14.dp).clip(RoundedCornerShape(4.dp)).background(colors.sunken))
    }
    return
  }
  if (parsed == null) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(12.dp))
        .background(colors.card)
        .border(1.dp, colors.line, RoundedCornerShape(12.dp))
        .padding(12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Text(
        text = if (isZh) "交互视图格式无效，已显示原始源码。" else "Invalid interactive view format. Showing raw source.",
        style = MaterialTheme.typography.labelMedium,
        color = colors.amber,
      )
      Text(
        text = block.source,
        fontFamily = FontFamily.Monospace,
        fontSize = 12.sp,
        color = colors.ink,
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .padding(10.dp),
      )
    }
    return
  }

  GenerativeUiCardBody(
    document = parsed,
    mcpApp = null,
    rawSource = block.source,
    streaming = !block.closed,
    isZh = isZh,
    onFillPrompt = onFillPrompt,
    onSendPrompt = onSendPrompt,
    onOpenFile = onOpenFile,
  )
}

@Composable
fun ProjectedUiCardView(
  card: ProjectedUiCard,
  isZh: Boolean,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
  onOpenFile: ((String) -> Unit)? = null,
) {
  GenerativeUiCardBody(
    document = card.document,
    mcpApp = card.mcpApp,
    rawSource = card.rawSource,
    streaming = false,
    isZh = isZh,
    onFillPrompt = onFillPrompt,
    onSendPrompt = onSendPrompt,
    onOpenFile = onOpenFile,
  )
}

@Composable
private fun GenerativeUiCardBody(
  document: LatchUiDocument?,
  mcpApp: LatchUiMcpApp?,
  rawSource: String?,
  streaming: Boolean,
  isZh: Boolean,
  onFillPrompt: ((String) -> Unit)?,
  onSendPrompt: ((String) -> Unit)?,
  onOpenFile: ((String) -> Unit)?,
) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current
  var showSource by remember { mutableStateOf(false) }

  val title = document?.title ?: mcpApp?.title ?: mcpApp?.toolName ?: if (isZh) "交互视图" else "Interactive view"
  val subtitle = (document as? LatchUiDocument.Declarative)?.subtitle
  val badge = when {
    mcpApp != null -> "MCP · ${mcpApp.serverName}"
    document is LatchUiDocument.Widget -> if (isZh) "交互画布" else "Interactive canvas"
    else -> if (isZh) "交互视图" else "Interactive view"
  }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(12.dp))
      .background(colors.card)
      .border(1.dp, colors.line, RoundedCornerShape(12.dp)),
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .background(colors.sunken)
        .padding(horizontal = 12.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = colors.ink)
          if (title != badge) {
            Text(
              text = badge,
              style = MaterialTheme.typography.labelSmall,
              color = colors.muted,
              modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(colors.raised)
                .border(0.5.dp, colors.line, RoundedCornerShape(999.dp))
                .padding(horizontal = 7.dp, vertical = 2.dp),
            )
          }
          if (streaming) {
            CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.5.dp, color = colors.muted)
          }
        }
        if (!subtitle.isNullOrBlank()) {
          Text(subtitle, style = MaterialTheme.typography.bodySmall, color = colors.muted)
        }
      }
      if (!rawSource.isNullOrBlank()) {
        Text(
          text = if (showSource) (if (isZh) "视图" else "View") else (if (isZh) "源码" else "Source"),
          style = MaterialTheme.typography.labelMedium,
          color = colors.accentInk,
          modifier = Modifier.clickable { showSource = !showSource }.padding(horizontal = 4.dp, vertical = 4.dp),
        )
      }
    }

    HorizontalDivider(color = colors.line)

    Box(modifier = Modifier.fillMaxWidth().padding(12.dp)) {
      if (showSource && !rawSource.isNullOrBlank()) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(
            text = rawSource,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            color = colors.ink,
            modifier = Modifier
              .fillMaxWidth()
              .horizontalScroll(rememberScrollState())
              .clip(RoundedCornerShape(8.dp))
              .background(colors.sunken)
              .padding(10.dp),
          )
          TextButton(onClick = { copyPlain(context, rawSource) }) {
            Text(if (isZh) "复制源码" else "Copy source", color = colors.accentInk)
          }
        }
      } else if (document is LatchUiDocument.Declarative) {
        DeclarativeUiView(
          document = document,
          isZh = isZh,
          onFillPrompt = onFillPrompt,
          onSendPrompt = onSendPrompt,
          onOpenFile = onOpenFile,
        )
      } else if (document is LatchUiDocument.Widget) {
        WidgetFallbackBlock(summary = document.summary, rawHtml = document.html, isZh = isZh)
      } else if (mcpApp != null) {
        val summary = if (isZh) {
          "来自 ${mcpApp.serverName} 的 MCP 交互视图。"
        } else {
          "MCP interactive view from ${mcpApp.serverName}."
        }
        WidgetFallbackBlock(summary = summary, rawHtml = rawSource.orEmpty(), isZh = isZh)
      }
    }
  }
}

@Composable
private fun WidgetFallbackBlock(summary: String, rawHtml: String, isZh: Boolean) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current
  var showHtml by remember { mutableStateOf(false) }

  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(summary, style = MaterialTheme.typography.bodyMedium, color = colors.ink2)
    Text(
      text = if (isZh) "交互脚本仅在 Mac 桌面端运行；手机端显示摘要并支持查看源码。"
      else "Interactive scripts run only in Latch on this Mac. Summary and source remain available here.",
      style = MaterialTheme.typography.bodySmall,
      color = colors.muted,
      modifier = Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(8.dp))
        .background(colors.sunken)
        .padding(10.dp),
    )
    if (rawHtml.isNotBlank()) {
      Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
          text = if (showHtml) (if (isZh) "收起源码" else "Hide source") else (if (isZh) "查看源码" else "View source"),
          style = MaterialTheme.typography.labelMedium,
          color = colors.accentInk,
          modifier = Modifier.clickable { showHtml = !showHtml },
        )
        Text(
          text = if (isZh) "复制源码" else "Copy source",
          style = MaterialTheme.typography.labelMedium,
          color = colors.accentInk,
          modifier = Modifier.clickable { copyPlain(context, rawHtml) },
        )
      }
      if (showHtml) {
        Text(
          text = rawHtml,
          fontFamily = FontFamily.Monospace,
          fontSize = 11.5.sp,
          color = colors.ink,
          modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .padding(10.dp),
        )
      }
    }
  }
}

@Composable
private fun DeclarativeUiView(
  document: LatchUiDocument.Declarative,
  isZh: Boolean,
  onFillPrompt: ((String) -> Unit)?,
  onSendPrompt: ((String) -> Unit)?,
  onOpenFile: ((String) -> Unit)?,
) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current
  val state = remember {
    mutableStateMapOf<String, LatchUiStateValue>().apply { putAll(document.state) }
  }
  val dirtyKeys = remember { LinkedHashSet<String>() }
  var pendingSend by remember { mutableStateOf<String?>(null) }
  var feedback by remember { mutableStateOf<String?>(null) }

  // Streaming-safe reconciliation: merge newly streamed defaults while preserving user edits.
  LaunchedEffect(document.state) {
    for ((k, v) in document.state) {
      if (k !in dirtyKeys && state[k] != v) {
        state[k] = v
      }
    }
  }

  fun setStateValue(key: String, value: LatchUiStateValue) {
    dirtyKeys.add(key)
    state[key] = value
  }

  fun copyInstead(prompt: String) {
    copyPlain(context, prompt)
    feedback = if (isZh) "当前只读，已复制到剪贴板" else "Read-only; copied instead"
  }

  fun runAction(action: LatchUiAction) {
    when (action) {
      is LatchUiAction.Copy -> {
        copyPlain(context, LatchUiExpression.resolveTemplate(action.text, state))
        feedback = if (isZh) "已复制" else "Copied"
      }
      is LatchUiAction.OpenFile -> if (onOpenFile != null) onOpenFile(action.path) else {
        copyPlain(context, action.path)
        feedback = if (isZh) "已复制路径" else "Path copied"
      }
      is LatchUiAction.OpenUrl -> {
        if (LatchUiParser.isSafeExternalUrl(action.url)) {
          runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(action.url))) }
        }
      }
      is LatchUiAction.FillPrompt -> {
        val prompt = LatchUiExpression.resolveTemplate(action.prompt, state).trim()
        if (prompt.isEmpty()) return
        if (LatchUiParser.containsSecret(prompt)) {
          feedback = if (isZh) "请勿发送密钥或凭据。" else "Do not send secrets or credentials."
          return
        }
        if (onFillPrompt != null) {
          onFillPrompt(prompt)
          feedback = null
        } else copyInstead(prompt)
      }
      is LatchUiAction.SendPrompt -> {
        val prompt = LatchUiExpression.resolveTemplate(action.prompt, state).trim()
        if (prompt.isEmpty()) return
        if (LatchUiParser.containsSecret(prompt)) {
          feedback = if (isZh) "请勿发送密钥或凭据。" else "Do not send secrets or credentials."
          return
        }
        if (onSendPrompt != null || onFillPrompt != null) pendingSend = prompt else copyInstead(prompt)
      }
    }
  }

  Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    RenderBlocks(
      blocks = document.blocks,
      state = state,
      isZh = isZh,
      onStateChange = ::setStateValue,
      onAction = ::runAction,
    )

    pendingSend?.let { prompt ->
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .border(1.dp, colors.lineStrong, RoundedCornerShape(8.dp))
          .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = if (isZh) "确认发送以下内容" else "Review message before sending",
          style = MaterialTheme.typography.labelMedium,
          color = colors.muted,
        )
        Text(
          text = prompt,
          fontFamily = FontFamily.Monospace,
          fontSize = 12.sp,
          color = colors.ink,
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .background(colors.canvas)
            .padding(8.dp),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          if (onSendPrompt != null) {
            Button(
              onClick = {
                onSendPrompt(prompt)
                pendingSend = null
                feedback = null
              },
              colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
            ) {
              Text(if (isZh) "发送" else "Send")
            }
          }
          if (onFillPrompt != null) {
            OutlinedButton(onClick = {
              onFillPrompt(prompt)
              pendingSend = null
              feedback = null
            }) {
              Text(if (isZh) "填入输入框" else "Put in composer")
            }
          }
          TextButton(onClick = { pendingSend = null }) {
            Text(if (isZh) "取消" else "Cancel", color = colors.muted)
          }
        }
      }
    }

    feedback?.let { msg ->
      // It comes in below the button that was pressed, perhaps out of sight. What little follows it comes along, so the end stays the end.
      val sight = remember { BringIntoViewRequester() }
      val reach = with(LocalDensity.current) { 64.dp.toPx() }
      LaunchedEffect(msg) { sight.bringIntoView(Rect(0f, 0f, 1f, reach)) }
      Text(msg, Modifier.bringIntoViewRequester(sight), style = MaterialTheme.typography.labelSmall, color = colors.muted)
    }
  }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RenderBlocks(
  blocks: List<LatchUiBlock>,
  state: Map<String, LatchUiStateValue>,
  isZh: Boolean,
  onStateChange: (String, LatchUiStateValue) -> Unit,
  onAction: (LatchUiAction) -> Unit,
) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current

  for (block in blocks) {
    if (!LatchUiExpression.evaluateCondition(block.whenExpr, state)) continue
    when (block) {
      is LatchUiBlock.Text -> {
        Text(
          text = LatchUiExpression.resolveTemplate(block.text, state),
          style = MaterialTheme.typography.bodyMedium,
          color = colors.ink,
        )
      }
      is LatchUiBlock.Callout -> {
        val toneColor = when (block.tone) {
          LatchUiTone.OK -> colors.green
          LatchUiTone.WARN -> colors.amber
          LatchUiTone.ERROR -> colors.red
          LatchUiTone.NEUTRAL -> colors.ink2
        }
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(1.dp, toneColor.copy(alpha = 0.35f), RoundedCornerShape(8.dp))
            .padding(10.dp),
          verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
          block.title?.let { t ->
            Text(LatchUiExpression.resolveTemplate(t, state), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = toneColor)
          }
          Text(LatchUiExpression.resolveTemplate(block.text, state), style = MaterialTheme.typography.bodySmall, color = colors.ink2)
        }
      }
      is LatchUiBlock.Metrics -> {
        FlowRow(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          for (item in block.items) {
            Column(
              modifier = Modifier
                .weight(1f, fill = false)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.sunken)
                .border(0.5.dp, colors.line, RoundedCornerShape(8.dp))
                .padding(10.dp),
              verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
              Text(item.label, style = MaterialTheme.typography.labelSmall, color = colors.muted)
              Text(
                text = LatchUiExpression.resolveTemplate(item.value, state),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
              )
              if (item.delta != null || item.detail != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                  item.delta?.let { d ->
                    val dc = when (item.trend) {
                      LatchUiTrend.UP -> colors.green
                      LatchUiTrend.DOWN -> colors.red
                      else -> colors.ink2
                    }
                    Text(LatchUiExpression.resolveTemplate(d, state), style = MaterialTheme.typography.labelSmall, color = dc)
                  }
                  item.detail?.let { det ->
                    Text(LatchUiExpression.resolveTemplate(det, state), style = MaterialTheme.typography.labelSmall, color = colors.muted)
                  }
                }
              }
            }
          }
        }
      }
      is LatchUiBlock.Facts -> {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(0.5.dp, colors.line, RoundedCornerShape(8.dp)),
        ) {
          block.items.forEachIndexed { idx, item ->
            if (idx > 0) HorizontalDivider(color = colors.line)
            Row(modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
              Text(item.label, style = MaterialTheme.typography.bodySmall, color = colors.muted, modifier = Modifier.width(96.dp))
              val vc = when (item.tone) {
                LatchUiTone.OK -> colors.green
                LatchUiTone.WARN -> colors.amber
                LatchUiTone.ERROR -> colors.red
                else -> colors.ink
              }
              Text(
                text = LatchUiExpression.resolveTemplate(item.value, state),
                style = MaterialTheme.typography.bodySmall,
                fontFamily = if (item.mono) FontFamily.Monospace else FontFamily.Default,
                color = vc,
                modifier = Modifier.weight(1f),
              )
            }
          }
        }
      }
      is LatchUiBlock.Controls -> {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(0.5.dp, colors.line, RoundedCornerShape(8.dp))
            .padding(10.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          for (ctrl in block.items) {
            when (ctrl) {
              is LatchUiControlItem.Slider -> {
                val cur = state[ctrl.bind]?.asDouble() ?: ctrl.min
                val valText = formatNum(cur, ctrl.unit)
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                  Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(ctrl.label, style = MaterialTheme.typography.labelMedium, color = colors.ink)
                    Text(valText, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = colors.ink)
                  }
                  val steps = (((ctrl.max - ctrl.min) / ctrl.step).roundToInt() - 1).coerceIn(0, 200)
                  Slider(
                    value = cur.toFloat().coerceIn(ctrl.min.toFloat(), ctrl.max.toFloat()),
                    onValueChange = { v ->
                      val snapped = if (ctrl.step > 0) floor((v - ctrl.min) / ctrl.step + 0.5) * ctrl.step + ctrl.min else v.toDouble()
                      onStateChange(ctrl.bind, LatchUiStateValue.Num(snapped.coerceIn(ctrl.min, ctrl.max)))
                    },
                    valueRange = ctrl.min.toFloat()..ctrl.max.toFloat(),
                    steps = if (steps in 1..40) steps else 0,
                    colors = SliderDefaults.colors(thumbColor = colors.accent, activeTrackColor = colors.accent),
                  )
                }
              }
              is LatchUiControlItem.Toggle -> {
                val checked = state[ctrl.bind]?.asBool() == true
                Row(
                  modifier = Modifier.fillMaxWidth(),
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                  Column(modifier = Modifier.weight(1f)) {
                    Text(ctrl.label, style = MaterialTheme.typography.labelMedium, color = colors.ink)
                    ctrl.description?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = colors.muted) }
                  }
                  Switch(checked = checked, onCheckedChange = { onStateChange(ctrl.bind, LatchUiStateValue.Bool(it)) })
                }
              }
              is LatchUiControlItem.Segmented -> {
                val cur = (state[ctrl.bind] as? LatchUiStateValue.Str)?.value ?: ctrl.options.firstOrNull()?.value.orEmpty()
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                  Text(ctrl.label, style = MaterialTheme.typography.labelMedium, color = colors.ink)
                  FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (opt in ctrl.options) {
                      val selected = opt.value == cur
                      Text(
                        text = opt.label,
                        style = MaterialTheme.typography.labelMedium,
                        color = if (selected) Color.White else colors.ink,
                        modifier = Modifier
                          .clip(RoundedCornerShape(8.dp))
                          .background(if (selected) colors.accent else colors.raised)
                          .border(0.5.dp, colors.line, RoundedCornerShape(8.dp))
                          .clickable { onStateChange(ctrl.bind, LatchUiStateValue.Str(opt.value)) }
                          .padding(horizontal = 10.dp, vertical = 6.dp),
                      )
                    }
                  }
                }
              }
              is LatchUiControlItem.Select -> {
                val cur = (state[ctrl.bind] as? LatchUiStateValue.Str)?.value ?: ctrl.options.firstOrNull()?.value.orEmpty()
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                  Text(ctrl.label, style = MaterialTheme.typography.labelMedium, color = colors.ink)
                  FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (opt in ctrl.options) {
                      val selected = opt.value == cur
                      Text(
                        text = opt.label,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (selected) colors.accentInk else colors.ink2,
                        modifier = Modifier
                          .clip(RoundedCornerShape(6.dp))
                          .background(if (selected) colors.accentSoft else colors.raised)
                          .border(0.5.dp, if (selected) colors.accent else colors.line, RoundedCornerShape(6.dp))
                          .clickable { onStateChange(ctrl.bind, LatchUiStateValue.Str(opt.value)) }
                          .padding(horizontal = 8.dp, vertical = 5.dp),
                      )
                    }
                  }
                }
              }
            }
          }
        }
      }
      is LatchUiBlock.Table -> ComposeTableBlock(block, state, isZh, onStateChange)
      is LatchUiBlock.Chart -> ComposeChartBlock(block.chart, state)
      is LatchUiBlock.Progress -> {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          for (item in block.items) {
            val computed = item.valueExpr?.let { LatchUiExpression.evaluate(it, state)?.asDouble() } ?: item.value
            val ratio = (computed / item.max.coerceAtLeast(0.0001)).toFloat().coerceIn(0f, 1f)
            val tint = when (item.tone) {
              LatchUiTone.OK -> colors.green
              LatchUiTone.WARN -> colors.amber
              LatchUiTone.ERROR -> colors.red
              else -> colors.accent
            }
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
              Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(item.label, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                Text(
                  text = item.detail?.let { LatchUiExpression.resolveTemplate(it, state) } ?: "${(ratio * 100).roundToInt()}%",
                  style = MaterialTheme.typography.labelSmall,
                  color = colors.muted,
                )
              }
              LinearProgressIndicator(
                progress = { ratio },
                modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
                color = tint,
                trackColor = colors.sunken,
              )
            }
          }
        }
      }
      is LatchUiBlock.ListBlock -> {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(0.5.dp, colors.line, RoundedCornerShape(8.dp)),
        ) {
          block.items.forEachIndexed { idx, item ->
            if (idx > 0) HorizontalDivider(color = colors.line)
            Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
              Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(LatchUiExpression.resolveTemplate(item.title, state), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = colors.ink)
                item.badge?.let { b ->
                  Text(b, style = MaterialTheme.typography.labelSmall, color = colors.muted)
                }
              }
              item.detail?.let { d ->
                Text(LatchUiExpression.resolveTemplate(d, state), style = MaterialTheme.typography.bodySmall, color = colors.muted)
              }
            }
          }
        }
      }
      is LatchUiBlock.Code -> {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(0.5.dp, colors.line, RoundedCornerShape(8.dp)),
        ) {
          Row(
            modifier = Modifier.fillMaxWidth().background(colors.raised).padding(horizontal = 10.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
          ) {
            Text(block.language ?: "code", style = MaterialTheme.typography.labelSmall, color = colors.muted)
            Text(
              text = if (isZh) "复制" else "Copy",
              style = MaterialTheme.typography.labelSmall,
              color = colors.accentInk,
              modifier = Modifier.clickable { copyPlain(context, block.text) },
            )
          }
          HorizontalDivider(color = colors.line)
          Text(
            text = block.text,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            color = colors.ink,
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(10.dp),
          )
        }
      }
      is LatchUiBlock.Diff -> ComposeDiffBlock(block, isZh) { path -> onAction(LatchUiAction.OpenFile(path)) }
      is LatchUiBlock.Tabs -> {
        var selectedId by remember(block.items) { mutableStateOf(block.items.firstOrNull()?.id.orEmpty()) }
        val active = block.items.firstOrNull { it.id == selectedId } ?: block.items.firstOrNull()
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
            for (tab in block.items) {
              val isSel = tab.id == active?.id
              Text(
                text = tab.label,
                style = MaterialTheme.typography.labelMedium,
                color = if (isSel) Color.White else colors.ink2,
                modifier = Modifier
                  .clip(RoundedCornerShape(8.dp))
                  .background(if (isSel) colors.accent else colors.sunken)
                  .clickable { selectedId = tab.id }
                  .padding(horizontal = 10.dp, vertical = 6.dp),
              )
            }
          }
          active?.let { RenderBlocks(it.blocks, state, isZh, onStateChange, onAction) }
        }
      }
      is LatchUiBlock.Collapse -> {
        var open by remember(block.title) { mutableStateOf(block.defaultOpen) }
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.sunken)
            .border(0.5.dp, colors.line, RoundedCornerShape(8.dp)),
        ) {
          Row(
            modifier = Modifier.fillMaxWidth().clickable { open = !open }.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text(if (open) "▾ ${block.title}" else "▸ ${block.title}", style = MaterialTheme.typography.labelLarge, color = colors.ink)
          }
          if (open) {
            HorizontalDivider(color = colors.line)
            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
              RenderBlocks(block.blocks, state, isZh, onStateChange, onAction)
            }
          }
        }
      }
      is LatchUiBlock.Actions -> {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
          for (item in block.items) {
            if (item.variant == "primary") {
              Button(
                onClick = { onAction(item.action) },
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
              ) { Text(item.label) }
            } else {
              OutlinedButton(onClick = { onAction(item.action) }) {
                Text(item.label, color = colors.ink)
              }
            }
          }
        }
      }
      is LatchUiBlock.Form -> ComposeFormBlock(block.form, isZh) { prompt, mode ->
        onAction(if (mode == "send-prompt") LatchUiAction.SendPrompt(prompt) else LatchUiAction.FillPrompt(prompt))
      }
    }
  }
}

@Composable
private fun ComposeDiffBlock(
  block: LatchUiBlock.Diff,
  isZh: Boolean,
  onOpenFile: (String) -> Unit,
) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current
  val computed = remember(block.oldText, block.newText) {
    val a = block.oldText?.split("\n").orEmpty()
    val b = block.newText.split("\n")
    var start = 0
    while (start < a.size && start < b.size && a[start] == b[start]) start++
    var endA = a.size
    var endB = b.size
    while (endA > start && endB > start && a[endA - 1] == b[endB - 1]) {
      endA--
      endB--
    }
    val out = ArrayList<Pair<Char, String>>()
    for (i in (start - 2).coerceAtLeast(0) until start) out.add(' ' to a[i])
    for (i in start until endA) out.add('-' to a[i])
    for (i in start until endB) out.add('+' to b[i])
    for (i in endA until (endA + 2).coerceAtMost(a.size)) out.add(' ' to a[i])
    Triple(out, endB - start, endA - start)
  }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(8.dp))
      .background(colors.canvas)
      .border(0.5.dp, colors.line, RoundedCornerShape(8.dp)),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().background(colors.sunken).padding(horizontal = 10.dp, vertical = 7.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      val path = block.path
      if (path != null) {
        Text(
          text = path,
          fontFamily = FontFamily.Monospace,
          fontSize = 12.sp,
          color = colors.ink,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f).clickable { onOpenFile(path) },
        )
      } else {
        Text("diff", fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = colors.muted, modifier = Modifier.weight(1f))
      }
      if (computed.second > 0) Text("+${computed.second}", fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = colors.green)
      if (computed.third > 0) Text("-${computed.third}", fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = colors.red)
      Text(
        text = if (isZh) "复制" else "Copy",
        style = MaterialTheme.typography.labelSmall,
        color = colors.accentInk,
        modifier = Modifier.clickable { copyPlain(context, block.newText) },
      )
    }
    HorizontalDivider(color = colors.line)
    Column(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
      for ((sign, text) in computed.first) {
        val bg = when (sign) {
          '+' -> colors.green.copy(alpha = 0.12f)
          '-' -> colors.red.copy(alpha = 0.12f)
          else -> Color.Transparent
        }
        val signColor = when (sign) {
          '+' -> colors.green
          '-' -> colors.red
          else -> colors.muted
        }
        Row(modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 8.dp, vertical = 2.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
          Text(sign.toString(), fontFamily = FontFamily.Monospace, fontSize = 11.5.sp, color = signColor)
          Text(text, fontFamily = FontFamily.Monospace, fontSize = 11.5.sp, color = colors.ink)
        }
      }
    }
  }
}

@Composable
private fun ComposeTableBlock(
  block: LatchUiBlock.Table,
  state: Map<String, LatchUiStateValue>,
  isZh: Boolean,
  onStateChange: (String, LatchUiStateValue) -> Unit,
) {
  val colors = LocalLatchColors.current
  var query by remember { mutableStateOf("") }
  var sortKey by remember { mutableStateOf<String?>(null) }
  var ascending by remember { mutableStateOf(true) }
  val selectBind = block.selectBind
  val selectKey = block.selectKey ?: block.columns.firstOrNull()?.key
  val selectedDisplay = selectBind?.let { state[it]?.displayString() }

  val rows = remember(block.rows, block.columns, query, sortKey, ascending) {
    val q = query.trim().lowercase(Locale.ROOT)
    val filtered = if (q.isEmpty()) block.rows else block.rows.filter { row ->
      block.columns.any { col -> (row[col.key]?.sortText() ?: "").lowercase(Locale.ROOT).contains(q) }
    }
    val key = sortKey ?: return@remember filtered
    val numeric = block.columns.firstOrNull { it.key == key }?.numeric == true
    filtered.sortedWith { a, b ->
      val av = a[key] ?: LatchUiTableCell.Empty
      val bv = b[key] ?: LatchUiTableCell.Empty
      val cmp = if (numeric) {
        val an = av.numericValue() ?: Double.MAX_VALUE
        val bn = bv.numericValue() ?: Double.MAX_VALUE
        an.compareTo(bn)
      } else {
        av.sortText().compareTo(bv.sortText(), ignoreCase = true)
      }
      if (ascending) cmp else -cmp
    }
  }

  Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
    block.caption?.let { Text(LatchUiExpression.resolveTemplate(it, state), style = MaterialTheme.typography.labelMedium, color = colors.ink2) }
    if (block.searchable || block.rows.size > 8) {
      OutlinedTextField(
        value = query,
        onValueChange = { query = it },
        singleLine = true,
        placeholder = { Text(if (isZh) "筛选表格…" else "Filter table…") },
        modifier = Modifier.fillMaxWidth(),
      )
    }
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .horizontalScroll(rememberScrollState())
        .clip(RoundedCornerShape(8.dp))
        .border(0.5.dp, colors.line, RoundedCornerShape(8.dp)),
    ) {
      Row(modifier = Modifier.background(colors.sunken).padding(horizontal = 8.dp, vertical = 7.dp)) {
        for (col in block.columns) {
          val indicator = if (sortKey == col.key) (if (ascending) " ↑" else " ↓") else ""
          Text(
            text = col.label + indicator,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = colors.muted,
            modifier = Modifier
              .width(116.dp)
              .clickable(enabled = block.sortable) {
                if (sortKey == col.key) ascending = !ascending
                else { sortKey = col.key; ascending = true }
              }
              .padding(end = 8.dp),
          )
        }
      }
      for (row in rows) {
        val rowCell = selectKey?.let { row[it] } ?: LatchUiTableCell.Empty
        val rowVal = when (rowCell) {
          is LatchUiTableCell.Num -> LatchUiStateValue.Num(rowCell.value)
          is LatchUiTableCell.Bool -> LatchUiStateValue.Bool(rowCell.value)
          is LatchUiTableCell.Str -> LatchUiStateValue.Str(rowCell.value)
          LatchUiTableCell.Empty -> LatchUiStateValue.Str("")
        }
        val isSelected = selectBind != null && selectedDisplay == rowVal.displayString()
        HorizontalDivider(color = colors.line)
        Row(
          modifier = Modifier
            .background(if (isSelected) colors.accentSoft else Color.Transparent)
            .clickable(enabled = selectBind != null) {
              if (selectBind != null) onStateChange(selectBind, rowVal)
            }
            .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
          for (col in block.columns) {
            val cell = row[col.key] ?: LatchUiTableCell.Empty
            val text = when (cell) {
              is LatchUiTableCell.Str -> if (cell.value.contains("{{")) LatchUiExpression.resolveTemplate(cell.value, state) else cell.value
              is LatchUiTableCell.Num -> formatNum(cell.value, null)
              is LatchUiTableCell.Bool -> if (cell.value) (if (isZh) "是" else "Yes") else (if (isZh) "否" else "No")
              LatchUiTableCell.Empty -> "—"
            }
            Text(text, style = MaterialTheme.typography.bodySmall, color = colors.ink, modifier = Modifier.width(116.dp).padding(end = 8.dp))
          }
        }
      }
    }
  }
}

@Composable
private fun ComposeChartBlock(chart: LatchUiChart, state: Map<String, LatchUiStateValue>) {
  val colors = LocalLatchColors.current
  val palette = listOf(colors.accent, colors.green, colors.amber, colors.red)
  var scrubIndex by remember(chart) { mutableStateOf<Int?>(null) }

  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    chart.title?.let { Text(LatchUiExpression.resolveTemplate(it, state), style = MaterialTheme.typography.labelMedium, color = colors.ink2) }
    when (chart) {
      is LatchUiChart.Bar -> {
        val resolvedCols = chart.columns.map { col ->
          col.label to LatchUiExpression.resolveChartNumbers(col.values, col.valuesExpr, state)
        }
        scrubIndex?.takeIf { it in resolvedCols.indices }?.let { idx ->
          val active = resolvedCols[idx]
          Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier
              .clip(RoundedCornerShape(999.dp))
              .background(colors.sunken)
              .padding(horizontal = 8.dp, vertical = 4.dp),
          ) {
            Text(active.first, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = colors.ink)
            chart.series.forEachIndexed { sIdx, name ->
              Text(
                "$name: ${formatNum(active.second.getOrElse(sIdx) { 0.0 }, chart.unit)}",
                style = MaterialTheme.typography.labelSmall,
                color = palette[sIdx % palette.size],
              )
            }
          }
        }
        val maxV = resolvedCols.flatMap { it.second }.maxOrNull()?.coerceAtLeast(1.0) ?: 1.0
        Row(
          modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(10.dp),
          verticalAlignment = Alignment.Bottom,
        ) {
          resolvedCols.forEachIndexed { idx, col ->
            Column(
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(4.dp),
              modifier = Modifier.clickable { scrubIndex = if (scrubIndex == idx) null else idx },
            ) {
              Row(
                modifier = Modifier.height(96.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
              ) {
                col.second.forEachIndexed { sIdx, v ->
                  val h = ((v / maxV) * 92.0).toFloat().coerceAtLeast(4f)
                  val alpha = if (scrubIndex == null || scrubIndex == idx) 1f else 0.45f
                  Box(
                    modifier = Modifier
                      .width(if (chart.series.size > 1) 10.dp else 18.dp)
                      .height(h.dp)
                      .clip(RoundedCornerShape(3.dp))
                      .background(palette[sIdx % palette.size].copy(alpha = alpha)),
                  )
                }
              }
              Text(col.first, style = MaterialTheme.typography.labelSmall, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
          }
        }
      }
      is LatchUiChart.BarRows -> {
        val resolvedRows = chart.rows.map { row ->
          Triple(
            row.label,
            LatchUiExpression.resolveChartNumber(row.value, row.valueExpr, state),
            row.detail?.let { LatchUiExpression.resolveTemplate(it, state) },
          )
        }
        val maxV = resolvedRows.maxOfOrNull { it.second }?.coerceAtLeast(1.0) ?: 1.0
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
          for (row in resolvedRows) {
            val frac = (row.second / maxV).toFloat().coerceIn(0f, 1f)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
              Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(row.first, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                Text(
                  text = formatNum(row.second, chart.unit) + (row.third?.let { " · $it" } ?: ""),
                  style = MaterialTheme.typography.labelSmall,
                  color = colors.muted,
                )
              }
              LinearProgressIndicator(
                progress = { frac },
                modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
                color = colors.accent,
                trackColor = colors.sunken,
              )
            }
          }
        }
      }
      is LatchUiChart.Line -> {
        val resolvedPts = chart.points.map { pt ->
          Triple(pt.label, pt.title, LatchUiExpression.resolveChartNumbers(pt.values, pt.valuesExpr, state, allowNegative = true))
        }
        scrubIndex?.takeIf { it in resolvedPts.indices }?.let { idx ->
          val active = resolvedPts[idx]
          Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier
              .clip(RoundedCornerShape(999.dp))
              .background(colors.sunken)
              .padding(horizontal = 8.dp, vertical = 4.dp),
          ) {
            Text(active.second ?: active.first, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = colors.ink)
            chart.series.forEachIndexed { sIdx, name ->
              Text(
                "$name: ${formatNum(active.third.getOrElse(sIdx) { 0.0 }, chart.unit)}",
                style = MaterialTheme.typography.labelSmall,
                color = palette[sIdx % palette.size],
              )
            }
          }
        }
        val all = resolvedPts.flatMap { it.third }
        val minV = minOf(0.0, all.minOrNull() ?: 0.0)
        val maxV = maxOf(1.0, all.maxOrNull() ?: 1.0)
        val range = (maxV - minV).coerceAtLeast(0.0001)
        Canvas(
          modifier = Modifier
            .fillMaxWidth()
            .height(112.dp)
            .pointerInput(resolvedPts.size) {
              detectTapGestures { offset ->
                if (resolvedPts.isNotEmpty() && size.width > 0) {
                  val frac = (offset.x / size.width).coerceIn(0f, 1f)
                  scrubIndex = (frac * (resolvedPts.size - 1)).roundToInt()
                }
              }
            }
            .pointerInput(resolvedPts.size) {
              detectHorizontalDragGestures { change, _ ->
                if (resolvedPts.isNotEmpty() && size.width > 0) {
                  val frac = (change.position.x / size.width).coerceIn(0f, 1f)
                  scrubIndex = (frac * (resolvedPts.size - 1)).roundToInt()
                }
              }
            },
        ) {
          for (sIdx in chart.series.indices) {
            val path = Path()
            resolvedPts.forEachIndexed { pIdx, pt ->
              val x = if (resolvedPts.size <= 1) size.width / 2f else size.width * pIdx / (resolvedPts.size - 1)
              val y = size.height - size.height * ((pt.third.getOrElse(sIdx) { 0.0 } - minV) / range).toFloat()
              if (pIdx == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            drawPath(path, color = palette[sIdx % palette.size], style = Stroke(width = 4f, cap = StrokeCap.Round))
          }
          scrubIndex?.takeIf { it in resolvedPts.indices }?.let { activeIdx ->
            val x = if (resolvedPts.size <= 1) size.width / 2f else size.width * activeIdx / (resolvedPts.size - 1)
            drawLine(
              color = colors.lineStrong,
              start = Offset(x, 0f),
              end = Offset(x, size.height),
              strokeWidth = 2f,
              pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 6f)),
            )
            for (sIdx in chart.series.indices) {
              val v = resolvedPts[activeIdx].third.getOrElse(sIdx) { 0.0 }
              val y = size.height - size.height * ((v - minV) / range).toFloat()
              drawCircle(color = palette[sIdx % palette.size], radius = 7f, center = Offset(x, y))
            }
          }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
          Text(resolvedPts.firstOrNull()?.first.orEmpty(), style = MaterialTheme.typography.labelSmall, color = colors.muted)
          chart.unit?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = colors.muted) }
          Text(resolvedPts.lastOrNull()?.first.orEmpty(), style = MaterialTheme.typography.labelSmall, color = colors.muted)
        }
      }
      is LatchUiChart.Share -> {
        val resolvedParts = chart.parts.map { part ->
          part.label to LatchUiExpression.resolveChartNumber(part.value, part.valueExpr, state)
        }
        val total = resolvedParts.sumOf { it.second }.coerceAtLeast(0.0001)
        Row(modifier = Modifier.fillMaxWidth().height(10.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
          resolvedParts.forEachIndexed { idx, part ->
            val w = (part.second / total).toFloat().coerceAtLeast(0.02f)
            Box(modifier = Modifier.weight(w).height(10.dp).clip(RoundedCornerShape(3.dp)).background(palette[idx % palette.size]))
          }
        }
        resolvedParts.forEachIndexed { idx, part ->
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
            Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(palette[idx % palette.size]))
            Text(part.first, style = MaterialTheme.typography.bodySmall, color = colors.ink, modifier = Modifier.weight(1f))
            Text(formatNum(part.second, chart.unit), style = MaterialTheme.typography.labelSmall, color = colors.muted)
          }
        }
      }
      is LatchUiChart.Heat -> {
        val resolvedRows = chart.rows.map { row ->
          row.label to LatchUiExpression.resolveChartNumbers(row.cells, row.cellsExpr, state)
        }
        val maxCell = resolvedRows.flatMap { it.second }.maxOrNull()?.coerceAtLeast(1.0) ?: 1.0
        Column(modifier = Modifier.horizontalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(3.dp)) {
          Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            Spacer(Modifier.width(64.dp))
            for (c in chart.columns) {
              Text(c, style = MaterialTheme.typography.labelSmall, color = colors.muted, modifier = Modifier.width(44.dp))
            }
          }
          for (row in resolvedRows) {
            Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
              Text(row.first, style = MaterialTheme.typography.labelSmall, color = colors.muted, modifier = Modifier.width(64.dp), maxLines = 1)
              for (cell in row.second) {
                val ratio = (cell / maxCell).toFloat().coerceIn(0f, 1f)
                Box(
                  contentAlignment = Alignment.Center,
                  modifier = Modifier
                    .width(44.dp)
                    .height(24.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .background(colors.accent.copy(alpha = 0.12f + ratio * 0.78f)),
                ) {
                  Text(formatNum(cell, null), style = MaterialTheme.typography.labelSmall, color = if (ratio > 0.55f) Color.White else colors.ink)
                }
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ComposeFormBlock(
  form: LatchUiFormBlock,
  isZh: Boolean,
  onSubmit: (String, String) -> Unit,
) {
  val colors = LocalLatchColors.current
  val textValues = remember(form) {
    mutableStateMapOf<String, String>().apply {
      for (f in form.fields) {
        put(
          f.id,
          f.defaultString ?: f.defaultNumber?.toString() ?: if (f.kind == LatchUiFormFieldKind.SELECT) f.options.firstOrNull()?.value.orEmpty() else "",
        )
      }
    }
  }
  val boolValues = remember(form) {
    mutableStateMapOf<String, Boolean>().apply { for (f in form.fields) put(f.id, f.defaultBool == true) }
  }
  val numValues = remember(form) {
    mutableStateMapOf<String, Double>().apply { for (f in form.fields) put(f.id, f.defaultNumber ?: f.min ?: 0.0) }
  }
  val multiValues = remember(form) {
    mutableStateMapOf<String, Set<String>>().apply { for (f in form.fields) put(f.id, f.defaultList.orEmpty().toSet()) }
  }
  var error by remember { mutableStateOf<String?>(null) }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(8.dp))
      .background(colors.sunken)
      .border(0.5.dp, colors.line, RoundedCornerShape(8.dp))
      .padding(10.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    form.title?.let { Text(it, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = colors.ink) }
    for (field in form.fields) {
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(field.label, style = MaterialTheme.typography.labelMedium, color = colors.ink)
        when (field.kind) {
          LatchUiFormFieldKind.TEXT, LatchUiFormFieldKind.TEXTAREA, LatchUiFormFieldKind.NUMBER -> {
            OutlinedTextField(
              value = textValues[field.id].orEmpty(),
              onValueChange = { textValues[field.id] = it },
              singleLine = field.kind != LatchUiFormFieldKind.TEXTAREA,
              placeholder = field.placeholder?.let { { Text(it) } },
              modifier = Modifier.fillMaxWidth(),
            )
          }
          LatchUiFormFieldKind.RANGE -> {
            val minV = field.min ?: 0.0
            val maxV = field.max ?: 100.0
            val cur = numValues[field.id] ?: minV
            Slider(
              value = cur.toFloat().coerceIn(minV.toFloat(), maxV.toFloat()),
              onValueChange = { numValues[field.id] = it.toDouble() },
              valueRange = minV.toFloat()..maxV.toFloat(),
            )
          }
          LatchUiFormFieldKind.BOOLEAN -> {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
              Text(field.description ?: field.label, style = MaterialTheme.typography.bodySmall, color = colors.muted)
              Switch(checked = boolValues[field.id] == true, onCheckedChange = { boolValues[field.id] = it })
            }
          }
          LatchUiFormFieldKind.SELECT -> {
            val cur = textValues[field.id].orEmpty()
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
              for (opt in field.options) {
                val sel = opt.value == cur
                Text(
                  text = opt.label,
                  style = MaterialTheme.typography.labelSmall,
                  color = if (sel) Color.White else colors.ink,
                  modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(if (sel) colors.accent else colors.raised)
                    .clickable { textValues[field.id] = opt.value }
                    .padding(horizontal = 8.dp, vertical = 5.dp),
                )
              }
            }
          }
          LatchUiFormFieldKind.MULTISELECT -> {
            val picked = multiValues[field.id].orEmpty()
            for (opt in field.options) {
              val checked = opt.value in picked
              Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.clickable {
                multiValues[field.id] = if (checked) picked - opt.value else picked + opt.value
              }) {
                Checkbox(checked = checked, onCheckedChange = {
                  multiValues[field.id] = if (it) picked + opt.value else picked - opt.value
                })
                Text(opt.label, style = MaterialTheme.typography.bodySmall, color = colors.ink)
              }
            }
          }
        }
      }
    }
    error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.red) }
    Button(
      onClick = {
        error = null
        val lines = ArrayList<String>()
        (form.promptPrefix ?: form.title)?.let(lines::add)
        for (field in form.fields) {
          val formatted = when (field.kind) {
            LatchUiFormFieldKind.BOOLEAN -> if (boolValues[field.id] == true) (if (isZh) "已开启" else "On") else (if (isZh) "已关闭" else "Off")
            LatchUiFormFieldKind.RANGE -> formatNum(numValues[field.id] ?: field.min ?: 0.0, null)
            LatchUiFormFieldKind.MULTISELECT -> {
              val list = multiValues[field.id].orEmpty().sorted()
              if (field.required && list.isEmpty()) {
                error = if (isZh) "请填写「${field.label}」" else "Please fill in \"${field.label}\""
                return@Button
              }
              list.joinToString(", ")
            }
            else -> {
              val raw = textValues[field.id].orEmpty().trim()
              if (field.required && raw.isEmpty()) {
                error = if (isZh) "请填写「${field.label}」" else "Please fill in \"${field.label}\""
                return@Button
              }
              raw
            }
          }
          if (LatchUiParser.containsSecret(formatted)) {
            error = if (isZh) "请勿在此表单中填写密钥或凭据。" else "Do not enter secrets or credentials in this form."
            return@Button
          }
          lines.add("- ${field.label}: ${formatted.ifEmpty { "—" }}")
        }
        onSubmit(lines.joinToString("\n"), form.submitMode)
      },
      colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
    ) {
      Text(form.submitLabel ?: if (isZh) "提交" else "Submit")
    }
  }
}

private fun formatNum(value: Double, unit: String?): String {
  val base = if (value == floor(value)) value.toLong().toString() else String.format(Locale.US, "%.1f", value)
  return if (unit.isNullOrBlank()) base else "$base $unit"
}

private fun copyPlain(context: Context, text: String) {
  val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
  cm?.setPrimaryClip(ClipData.newPlainText("latch-ui", text))
}
