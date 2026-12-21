package codes.latch.android.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.EditionHooks
import codes.latch.android.R
import codes.latch.android.theme.AgentAvatarPalette
import codes.latch.android.theme.LocalLatchColors
import codes.latch.android.theme.LocalReducedMotion
import kotlinx.coroutines.delay
import java.util.Locale

/**
 * Renders the engine's official brand mark (`PhoneTheme.swift` `EngineTile`), the Latch mark for `standard` / `latch`,
 * or a clean neutral chip icon — never an arbitrary initial letter.
 */
@Composable
fun EngineTile(
  harnessId: String?,
  size: Dp = 18.dp,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val key = remember(harnessId) { normalizeEngineMarkKey(harnessId) }

  when (key) {
    "latch" -> {
      val radius = size * 0.22f
      val shape = RoundedCornerShape(radius)
      Image(
        painter = painterResource(R.drawable.latch_mark),
        contentDescription = null,
        modifier = modifier
          .size(size)
          .clip(shape)
          .then(
            if (colors.isDark) Modifier.border(0.5.dp, colors.lineStrong, shape) else Modifier,
          ),
      )
    }
    else -> {
      val spec = engineDrawableOf(key, colors.isDark)
      if (spec != null) {
        Image(
          painter = painterResource(spec.first),
          contentDescription = null,
          colorFilter = if (spec.second) ColorFilter.tint(colors.ink) else null,
          modifier = modifier.size(size),
        )
      } else {
        Icon(
          imageVector = Icons.Outlined.Memory,
          contentDescription = null,
          tint = colors.muted,
          modifier = modifier.size(size),
        )
      }
    }
  }
}

private fun normalizeEngineMarkKey(harnessId: String?): String {
  val h = harnessId?.trim()?.lowercase(Locale.ROOT).orEmpty()
  return when {
    h.isEmpty() || h == "standard" || h == "latch" || h == "demo" -> "latch"
    h.startsWith("codex") || h.contains("openai") -> "codex"
    h.startsWith("claude") -> "claude-agent"
    h.startsWith("cursor") -> "cursor"
    h.startsWith("antigravity") || h.startsWith("gemini") -> "antigravity"
    h.startsWith("copilot") -> "copilot"
    h.startsWith("opencode") -> "opencode"
    h.startsWith("dsh") || h.contains("deepseek") -> "dsh"
    h.startsWith("qwen") -> "qwen"
    h.startsWith("goose") -> "goose"
    h.startsWith("grok") -> "grok"
    h.startsWith("kimi") -> "kimi"
    h.startsWith("kiro") -> "kiro"
    h.startsWith("kilo") -> "kilo"
    h.startsWith("cline") -> "cline"
    h.startsWith("auggie") -> "auggie"
    h.startsWith("droid") -> "droid"
    h.startsWith("devin") -> "devin"
    h.startsWith("codebuddy") -> "codebuddy"
    h.startsWith("hermes") -> "hermes"
    h.startsWith("mimo") -> "mimo"
    h.startsWith("qoder") -> "qoder"
    h == "omp" || h.startsWith("omp-") -> "omp"
    h.startsWith("mistral") || h.startsWith("vibe") -> "mistral-vibe"
    h == "pi" || h.startsWith("pi-") -> "pi"
    else -> h
  }
}

/** Pair of `(drawableResId, isMonochromeTemplate)`. */
private fun engineDrawableOf(mark: String, dark: Boolean): Pair<Int, Boolean>? = when (mark) {
  "codex" -> R.drawable.brand_codex to false
  "claude-agent" -> R.drawable.brand_claude to false
  "cursor" -> (if (dark) R.drawable.brand_cursor_dark else R.drawable.brand_cursor_light) to false
  "antigravity" -> R.drawable.brand_antigravity to false
  "copilot" -> R.drawable.brand_copilot to true
  "opencode" -> (if (dark) R.drawable.brand_opencode_dark else R.drawable.brand_opencode_light) to false
  "dsh" -> R.drawable.brand_deepseek to true
  "qwen" -> R.drawable.brand_qwen to false
  "goose" -> R.drawable.brand_goose to true
  "grok" -> (if (dark) R.drawable.brand_grok_light else R.drawable.brand_grok_dark) to false
  "pi" -> R.drawable.brand_pi to false
  "kimi" -> R.drawable.brand_kimi to true
  "kiro" -> R.drawable.brand_kiro to false
  "kilo" -> R.drawable.brand_kilo to true
  "cline" -> R.drawable.brand_cline to true
  "auggie" -> R.drawable.brand_auggie to true
  "droid" -> R.drawable.brand_droid to true
  "devin" -> R.drawable.brand_devin to true
  "codebuddy" -> R.drawable.brand_codebuddy to true
  "hermes" -> (if (dark) R.drawable.brand_hermes_dark else R.drawable.brand_hermes_light) to false
  "mimo" -> (if (dark) R.drawable.brand_mimo_dark else R.drawable.brand_mimo_light) to false
  "qoder" -> R.drawable.brand_qoder to true
  "omp" -> R.drawable.brand_omp to false
  "mistral-vibe" -> R.drawable.brand_mistral_vibe to false
  else -> null
}

fun engineDisplayName(harnessId: String?): String = when (normalizeEngineMarkKey(harnessId)) {
  "latch" -> if (harnessId == null || harnessId == "standard") "Latch" else harnessId
  "codex" -> "Codex"
  "claude-agent" -> "Claude"
  "cursor" -> "Cursor"
  "antigravity" -> "Antigravity"
  "copilot" -> "Copilot"
  "opencode" -> "OpenCode"
  "dsh" -> "DeepSeek"
  "qwen" -> "Qwen Code"
  "goose" -> "Goose"
  "grok" -> "Grok"
  "pi" -> "Pi"
  "kimi" -> "Kimi Code"
  "kiro" -> "Kiro"
  "kilo" -> "Kilo"
  "cline" -> "Cline"
  "auggie" -> "Auggie"
  "droid" -> "Factory Droid"
  "devin" -> "Devin"
  "codebuddy" -> "CodeBuddy"
  "hermes" -> "Hermes"
  "mimo" -> "MiMo Code"
  "qoder" -> "Qoder CLI"
  "omp" -> "OMP"
  "mistral-vibe" -> "Mistral Vibe"
  else -> harnessId ?: "Harness"
}

enum class AgentFaceState {
  IDLE,
  RUNNING,
  WAITING,
  FAILED,
  RESTING,
}

/**
 * Vector Personal Agent face rendered on the exact 40×40 grid matching `AgentFace.swift` and Web `avatarFace.ts`:
 * - Opaque 13% hue `agentPlate` rounded square (`cornerRadius = 13 * scale`)
 * - Brackets (`round`, `curly`, `square`, `angle`) + eyes (`dot`, `oval`, `arc`, `sleepy`/`shut`)
 * - State props (`_` cursor while running, amber `?` while waiting, red `!` on failure, `z` while resting)
 * - Deterministic and still in `screens` edition or when Reduce Motion is enabled.
 */
@Composable
fun AgentFace(
  hue: String,
  bracket: String = "square",
  eyes: String = "dot",
  state: AgentFaceState = AgentFaceState.IDLE,
  size: Dp = 42.dp,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val reducedMotion = LocalReducedMotion.current
  val isStill = reducedMotion || !EditionHooks.isProductEdition || size < 24.dp
  val strokeColor = AgentAvatarPalette.stroke(hue, colors.isDark)
  val plateColor = AgentAvatarPalette.plate(hue, colors.isDark)
  val amberIcon = colors.amberIcon
  val redColor = colors.red

  var tick by remember { mutableIntStateOf(0) }
  LaunchedEffect(isStill, state) {
    if (!isStill && (state == AgentFaceState.RUNNING || state == AgentFaceState.IDLE)) {
      while (true) {
        delay(550L)
        tick = (tick + 1) % 12
      }
    } else {
      tick = 0
    }
  }

  Canvas(modifier = modifier.size(size)) {
    val s = this.size.width / 40f
    // 1. Plate
    drawRoundRect(
      color = plateColor,
      cornerRadius = CornerRadius(13f * s, 13f * s),
      size = this.size,
    )

    val bracketStroke = Stroke(width = 2.3f * s, cap = StrokeCap.Round, join = StrokeJoin.Round)
    when (bracket) {
      "round" -> {
        val left = Path().apply {
          moveTo(13.6f * s, 12.8f * s)
          quadraticTo(8.6f * s, 20.5f * s, 13.6f * s, 28.2f * s)
        }
        val right = Path().apply {
          moveTo(26.4f * s, 12.8f * s)
          quadraticTo(31.4f * s, 20.5f * s, 26.4f * s, 28.2f * s)
        }
        drawPath(left, strokeColor, style = bracketStroke)
        drawPath(right, strokeColor, style = bracketStroke)
      }
      "angle" -> {
        val left = Path().apply {
          moveTo(13.4f * s, 14f * s)
          lineTo(10f * s, 20.5f * s)
          lineTo(13.4f * s, 27f * s)
        }
        val right = Path().apply {
          moveTo(26.6f * s, 14f * s)
          lineTo(30f * s, 20.5f * s)
          lineTo(26.6f * s, 27f * s)
        }
        drawPath(left, strokeColor, style = bracketStroke)
        drawPath(right, strokeColor, style = bracketStroke)
      }
      "curly" -> {
        val left = Path().apply {
          moveTo(14.2f * s, 12.6f * s)
          cubicTo(11.4f * s, 12.6f * s, 11.9f * s, 14.6f * s, 11.9f * s, 16.9f * s)
          cubicTo(11.9f * s, 18.9f * s, 11.3f * s, 20.5f * s, 9.4f * s, 20.5f * s)
          cubicTo(11.3f * s, 20.5f * s, 11.9f * s, 22.1f * s, 11.9f * s, 24.1f * s)
          cubicTo(11.9f * s, 26.4f * s, 11.4f * s, 28.4f * s, 14.2f * s, 28.4f * s)
        }
        val right = Path().apply {
          moveTo(25.8f * s, 12.6f * s)
          cubicTo(28.6f * s, 12.6f * s, 28.1f * s, 14.6f * s, 28.1f * s, 16.9f * s)
          cubicTo(28.1f * s, 18.9f * s, 28.7f * s, 20.5f * s, 30.6f * s, 20.5f * s)
          cubicTo(28.7f * s, 20.5f * s, 28.1f * s, 22.1f * s, 28.1f * s, 24.1f * s)
          cubicTo(28.1f * s, 26.4f * s, 28.6f * s, 28.4f * s, 25.8f * s, 28.4f * s)
        }
        drawPath(left, strokeColor, style = bracketStroke)
        drawPath(right, strokeColor, style = bracketStroke)
      }
      else -> {
        val left = Path().apply {
          moveTo(13.8f * s, 13f * s)
          lineTo(12.2f * s, 13f * s)
          quadraticTo(10.6f * s, 13f * s, 10.6f * s, 14.6f * s)
          lineTo(10.6f * s, 26.4f * s)
          quadraticTo(10.6f * s, 28f * s, 12.2f * s, 28f * s)
          lineTo(13.8f * s, 28f * s)
        }
        val right = Path().apply {
          moveTo(26.2f * s, 13f * s)
          lineTo(27.8f * s, 13f * s)
          quadraticTo(29.4f * s, 13f * s, 29.4f * s, 14.6f * s)
          lineTo(29.4f * s, 26.4f * s)
          quadraticTo(29.4f * s, 28f * s, 27.8f * s, 28f * s)
          lineTo(26.2f * s, 28f * s)
        }
        drawPath(left, strokeColor, style = bracketStroke)
        drawPath(right, strokeColor, style = bracketStroke)
      }
    }

    // 2. Eyes (with subtle gaze offset & occasional blink when animated)
    val gazeX = if (state == AgentFaceState.RUNNING && size >= 32.dp) 1.2f * s else 0f
    val gazeY = when {
      size < 32.dp -> 0f
      state == AgentFaceState.RUNNING -> 0.8f * s
      state == AgentFaceState.WAITING -> -0.8f * s
      state == AgentFaceState.FAILED -> 0.9f * s
      else -> 0f
    }
    val blinking = !isStill && tick == 7
    val eyeKind = if (state == AgentFaceState.RESTING || blinking) "shut" else eyes
    for (ex in listOf(16.9f, 23.1f)) {
      val cx = ex * s + gazeX
      when (eyeKind) {
        "oval" -> drawOval(
          color = strokeColor,
          topLeft = Offset(cx - 1.6f * s, (21.1f - 2.35f) * s + gazeY),
          size = Size(3.2f * s, 4.7f * s),
        )
        "arc" -> {
          val p = Path().apply {
            moveTo((ex - 1.7f) * s + gazeX, 22.1f * s + gazeY)
            quadraticTo(cx, 19.4f * s + gazeY, (ex + 1.7f) * s + gazeX, 22.1f * s + gazeY)
          }
          drawPath(p, strokeColor, style = Stroke(width = 1.9f * s, cap = StrokeCap.Round))
        }
        "sleepy", "shut" -> drawLine(
          color = strokeColor,
          start = Offset((ex - 1.5f) * s + gazeX, 21.4f * s + gazeY),
          end = Offset((ex + 1.5f) * s + gazeX, 21.4f * s + gazeY),
          strokeWidth = 2.0f * s,
          cap = StrokeCap.Round,
        )
        else -> drawCircle(
          color = strokeColor,
          radius = 2.15f * s,
          center = Offset(cx, 21.2f * s + gazeY),
        )
      }
    }

    // 3. Props (`>= 32.dp`)
    if (size >= 32.dp) {
      when (state) {
        AgentFaceState.RUNNING -> {
          if (isStill || tick % 2 == 0) {
            drawRoundRect(
              color = strokeColor,
              topLeft = Offset(31f * s, 27.2f * s),
              size = Size(4f * s, 1.8f * s),
              cornerRadius = CornerRadius(0.9f * s, 0.9f * s),
            )
          }
        }
        AgentFaceState.WAITING -> {
          val q = Path().apply {
            moveTo(31.7f * s, 6.9f * s)
            quadraticTo(31.8f * s, 5.1f * s, 33.6f * s, 5.1f * s)
            quadraticTo(35.4f * s, 5.1f * s, 35.4f * s, 6.8f * s)
            quadraticTo(35.4f * s, 8.1f * s, 34f * s, 8.7f * s)
            lineTo(33.6f * s, 9.7f * s)
          }
          drawPath(q, amberIcon, style = Stroke(width = 1.5f * s, cap = StrokeCap.Round, join = StrokeJoin.Round))
          drawCircle(amberIcon, radius = 0.95f * s, center = Offset(33.6f * s, 11.6f * s))
        }
        AgentFaceState.FAILED -> {
          drawLine(
            color = redColor,
            start = Offset(33.6f * s, 5.2f * s),
            end = Offset(33.6f * s, 9.2f * s),
            strokeWidth = 1.7f * s,
            cap = StrokeCap.Round,
          )
          drawCircle(redColor, radius = 1.0f * s, center = Offset(33.6f * s, 11.6f * s))
        }
        AgentFaceState.RESTING -> {
          val z = Path().apply {
            moveTo(32.2f * s, 6.6f * s)
            lineTo(35.2f * s, 6.6f * s)
            lineTo(32.2f * s, 10.4f * s)
            lineTo(35.2f * s, 10.4f * s)
          }
          drawPath(z, strokeColor, style = Stroke(width = 1.3f * s, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
        AgentFaceState.IDLE -> Unit
      }
    }
  }
}

/** Tactile micro-press modifier (`PhoneActions.swift` `PhonePressStyle`: 0.97 scale when motion allowed, 0 layout jitter). */
fun Modifier.latchPressable(
  enabled: Boolean = true,
  scaleDown: Float = 0.975f,
  role: Role = Role.Button,
  onClickLabel: String? = null,
  onClick: () -> Unit,
): Modifier = composed {
  val reducedMotion = LocalReducedMotion.current
  val interactionSource = remember { MutableInteractionSource() }
  val isPressed by interactionSource.collectIsPressedAsState()
  val scale by animateFloatAsState(
    targetValue = if (isPressed && enabled && !reducedMotion) scaleDown else 1f,
    animationSpec = tween(durationMillis = if (reducedMotion) 0 else 110),
    label = "latchPressScale",
  )
  this
    .graphicsLayer {
      scaleX = scale
      scaleY = scale
    }
    .clickable(
      interactionSource = interactionSource,
      indication = null,
      enabled = enabled,
      role = role,
      onClickLabel = onClickLabel,
      onClick = onClick,
    )
}

/**
 * Quiet hairline-framed inset row pill (`PhoneListRowBackground` in `PhoneActions.swift`):
 * - Immediate `rowPressedFill` on press
 * - `rowSelectedFill` + hairline `rowSelectedBorder` when selected
 * - Zero font-weight or layout shift across selection!
 */
@Composable
fun LatchListRowPill(
  selected: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  cornerRadius: Dp = 12.dp,
  attentionBorder: Color? = null,
  content: @Composable BoxScope.() -> Unit,
) {
  val colors = LocalLatchColors.current
  val interactionSource = remember { MutableInteractionSource() }
  val pressed by interactionSource.collectIsPressedAsState()
  val shape = RoundedCornerShape(cornerRadius)
  val bg = when {
    pressed -> colors.rowPressedFill
    selected -> colors.rowSelectedFill
    else -> Color.Transparent
  }
  val borderColor = when {
    attentionBorder != null -> attentionBorder
    selected -> colors.rowSelectedBorder
    else -> Color.Transparent
  }

  Box(
    modifier = modifier
      .clip(shape)
      .background(bg)
      .then(
        if (borderColor != Color.Transparent) Modifier.border(1.dp, borderColor, shape) else Modifier,
      )
      .clickable(
        interactionSource = interactionSource,
        indication = null,
        onClick = onClick,
      ),
    content = content,
  )
}

enum class BadgeTone { NEUTRAL_INK, AMBER_DECISION, RED_PROBLEM, ACCENT_RUNNING }

/**
 * High-contrast count badge honoring dark-mode readability (`22f7ea21` `PhoneNotificationCenterView.swift`):
 * uses `colors.canvas` text over bright dark-mode `ink` (`#F4F4F5`) and `amber` (`#FBBF24`), and `Color.White` over `redSolid`/`accent`.
 */
@Composable
fun HighContrastCountBadge(
  count: Int,
  tone: BadgeTone = BadgeTone.NEUTRAL_INK,
  modifier: Modifier = Modifier,
) {
  if (count <= 0) return
  val colors = LocalLatchColors.current
  val (fill, fg) = when (tone) {
    BadgeTone.RED_PROBLEM -> colors.redSolid to Color.White
    BadgeTone.AMBER_DECISION -> colors.amber to colors.canvas
    BadgeTone.ACCENT_RUNNING -> colors.accent to Color.White
    BadgeTone.NEUTRAL_INK -> colors.ink to colors.canvas
  }
  Box(
    modifier = modifier
      .defaultMinSize(minWidth = 18.dp, minHeight = 18.dp)
      .clip(CircleShape)
      .background(fill)
      .padding(horizontal = 5.dp, vertical = 1.dp),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = if (count > 99) "99+" else count.toString(),
      fontFamily = FontFamily.Monospace,
      fontSize = 10.sp,
      lineHeight = 12.sp,
      fontWeight = FontWeight.Bold,
      color = fg,
    )
  }
}

/**
 * Calm floating capsule toast (`1.8 s` auto-dismiss for neutral confirmations; persistent or longer for errors)
 * replacing Material's heavy 4-second Snackbar.
 */
@Composable
fun LatchFloatingToast(
  message: String?,
  isError: Boolean = false,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val colors = LocalLatchColors.current
  val reducedMotion = LocalReducedMotion.current

  LaunchedEffect(message, isError) {
    if (message != null) {
      delay(if (isError) 4200L else 1800L)
      onDismiss()
    }
  }

  AnimatedVisibility(
    visible = message != null,
    enter = fadeIn(tween(if (reducedMotion) 80 else 150)),
    exit = fadeOut(tween(if (reducedMotion) 80 else 120)),
    modifier = modifier,
  ) {
    if (message != null) {
      Surface(
        shape = RoundedCornerShape(999.dp),
        color = if (isError) colors.redSoft else colors.ink,
        shadowElevation = 4.dp,
        modifier = Modifier
          .padding(horizontal = 20.dp, vertical = 12.dp)
          .then(
            if (isError) Modifier.border(1.dp, colors.red, RoundedCornerShape(999.dp)) else Modifier,
          )
          .clickable { onDismiss() },
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 9.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          if (isError) {
            Box(
              modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(colors.red),
            )
            Spacer(Modifier.width(8.dp))
          }
          Text(
            text = message,
            style = MaterialTheme.typography.labelLarge,
            color = if (isError) colors.red else colors.canvas,
          )
        }
      }
    }
  }
}
