package codes.latch.android.theme

import android.provider.Settings
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

enum class ThemeModeChoice { SYSTEM, LIGHT, DARK }
enum class SurfacePaletteChoice { INK, MIST, WARM }
enum class AccentChoice { BLUE, SLATE, PINE, PLUM, SAND }
enum class MotionChoice { SYSTEM, REDUCED }
enum class LanguageChoice { ZH_CN, EN }

@Immutable
data class LatchColors(
  val isDark: Boolean,
  val sunken: Color,
  val sidebar: Color,
  val canvas: Color,
  val raised: Color,
  val card: Color,
  val bubble: Color,
  val selectedRow: Color,
  val ink: Color,
  val ink2: Color,
  val muted: Color,
  val faint: Color,
  val line: Color,
  val lineStrong: Color,
  val accent: Color,
  val accentInk: Color,
  val accentSoft: Color,
  val amber: Color,
  val amberSoft: Color,
  val red: Color,
  val redSolid: Color,
  val redSoft: Color,
  val green: Color,
  val greenSoft: Color,
  val codeTint: Color,
  val diffAddBg: Color,
  val diffRemoveBg: Color,
) {
  /** Locked monochrome + default-semantic palette for security dialogs (approvals, pairing, comparison code). */
  fun lockedForSecuritySurface(): LatchColors = buildPalette(
    dark = isDark,
    surface = SurfacePaletteChoice.INK,
    accentChoice = AccentChoice.BLUE,
  )
}

val LocalLatchColors = staticCompositionLocalOf {
  buildPalette(dark = false, surface = SurfacePaletteChoice.INK, accentChoice = AccentChoice.BLUE)
}

val LocalReducedMotion = staticCompositionLocalOf { false }

fun buildPalette(
  dark: Boolean,
  surface: SurfacePaletteChoice,
  accentChoice: AccentChoice,
): LatchColors {
  val accentPair: Pair<Color, Color> = when (accentChoice) {
    AccentChoice.BLUE -> Color(0xFF2461E0) to Color(0xFF2F6FEB)
    AccentChoice.SLATE -> Color(0xFF3E5C76) to Color(0xFF6C91B5)
    AccentChoice.PINE -> Color(0xFF2B6CB0).let { Color(0xFF276749) to Color(0xFF52A87C) }
    AccentChoice.PLUM -> Color(0xFF6B4683) to Color(0xFFA779C4)
    AccentChoice.SAND -> Color(0xFF7B5E2B) to Color(0xFFC8A464)
  }
  val accent = if (dark) accentPair.second else accentPair.first
  val accentInk = if (dark) Color(0xFF80AAFB) else Color(0xFF1D52C4)

  return if (!dark) {
    val (sunken, sidebar, canvas, raised) = when (surface) {
      SurfacePaletteChoice.INK -> listOf(Color(0xFFF3F3F5), Color(0xFFF7F7F8), Color(0xFFFFFFFF), Color(0xFFFFFFFF))
      SurfacePaletteChoice.MIST -> listOf(Color(0xFFEEF1F5), Color(0xFFF4F6F9), Color(0xFFFCFDFF), Color(0xFFFFFFFF))
      SurfacePaletteChoice.WARM -> listOf(Color(0xFFF3F1EC), Color(0xFFF8F6F2), Color(0xFFFFFEFC), Color(0xFFFFFFFF))
    }
    LatchColors(
      isDark = false,
      sunken = sunken,
      sidebar = sidebar,
      canvas = canvas,
      raised = raised,
      card = Color(0xFFFFFFFF),
      bubble = Color(0xFFF1F1F3),
      selectedRow = Color(0xFFF7F7F8),
      ink = Color(0xFF18181B),
      ink2 = Color(0xFF3F3F46),
      muted = Color(0xFF6A6A73),
      faint = Color(0xFFA1A1AA),
      line = Color(0xFFEBEBED),
      lineStrong = Color(0xFFDCDCE0),
      accent = accent,
      accentInk = accentInk,
      accentSoft = accent.copy(alpha = 0.10f),
      amber = Color(0xFF884A06),
      amberSoft = Color(0xFFFEF6EA),
      red = Color(0xFFB4231F),
      redSolid = Color(0xFFB91C1C),
      redSoft = Color(0xFFFEF2F2),
      green = Color(0xFF166F3B),
      greenSoft = Color(0xFFEEFBF3),
      codeTint = Color(0xFFE2E5E8),
      diffAddBg = Color(0xFF15803D).copy(alpha = 0.09f),
      diffRemoveBg = Color(0xFFB91C1C).copy(alpha = 0.09f),
    )
  } else {
    val (sunken, sidebar, canvas, raised) = when (surface) {
      SurfacePaletteChoice.INK -> listOf(Color(0xFF0E0E10), Color(0xFF131316), Color(0xFF111113), Color(0xFF18181B))
      SurfacePaletteChoice.MIST -> listOf(Color(0xFF0C0F14), Color(0xFF11151C), Color(0xFF101319), Color(0xFF171B22))
      SurfacePaletteChoice.WARM -> listOf(Color(0xFF100F0D), Color(0xFF161412), Color(0xFF141311), Color(0xFF1C1A17))
    }
    LatchColors(
      isDark = true,
      sunken = sunken,
      sidebar = sidebar,
      canvas = canvas,
      raised = raised,
      card = Color(0xFF1E1E21),
      bubble = Color(0xFF1E1E21),
      selectedRow = Color(0xFF2A2A2D),
      ink = Color(0xFFF4F4F5),
      ink2 = Color(0xFFD4D4D8),
      muted = Color(0xFFA1A1AA),
      faint = Color(0xFF71717A),
      line = Color(0xFF2A2A2D),
      lineStrong = Color(0xFF38383B),
      accent = accent,
      accentInk = accentInk,
      accentSoft = accent.copy(alpha = 0.16f),
      amber = Color(0xFFF0AA45),
      amberSoft = Color(0xFF2E2210),
      red = Color(0xFFF47C75),
      redSolid = Color(0xFFDC2626),
      redSoft = Color(0xFF2D1618),
      green = Color(0xFF5CCC8E),
      greenSoft = Color(0xFF11291D),
      codeTint = Color(0xFF2C3135),
      diffAddBg = Color(0xFF4ADE80).copy(alpha = 0.13f),
      diffRemoveBg = Color(0xFFF87171).copy(alpha = 0.14f),
    )
  }
}

object AgentAvatarPalette {
  private val hues: Map<String, Pair<Color, Color>> = mapOf(
    "neutral" to (Color(0xFF6B6B74) to Color(0xFF9A9AA4)),
    "ink" to (Color(0xFF3D4049) to Color(0xFFB4B8C2)),
    "slate" to (Color(0xFF5F7389) to Color(0xFF8599B0)),
    "pine" to (Color(0xFF4E7A68) to Color(0xFF6FA18B)),
    "plum" to (Color(0xFF8A5A7A) to Color(0xFFB582A5)),
    "wisteria" to (Color(0xFF7A72B8) to Color(0xFF9D96D9)),
    "cocoa" to (Color(0xFF8A6A55) to Color(0xFFB08E77)),
    "sand" to (Color(0xFFA88C5E) to Color(0xFFC6AA7A)),
    "moss" to (Color(0xFF7E8E5E) to Color(0xFFA0B07E)),
    "mist" to (Color(0xFF7F96AE) to Color(0xFFA0B6CD)),
  )

  fun stroke(hue: String, dark: Boolean): Color {
    val pair = hues[hue] ?: hues["neutral"]!!
    return if (dark) pair.second else pair.first
  }

  fun plate(hue: String, dark: Boolean): Color =
    stroke(hue, dark).copy(alpha = if (dark) 0.18f else 0.13f)
}

private val LatchTypography = Typography(
  headlineSmall = TextStyle(fontSize = 21.sp, lineHeight = 28.sp, fontWeight = FontWeight.SemiBold),
  titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
  titleSmall = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium),
  bodyLarge = TextStyle(fontSize = 15.sp, lineHeight = 22.sp, fontWeight = FontWeight.Normal),
  bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal),
  bodySmall = TextStyle(fontSize = 12.sp, lineHeight = 17.sp, fontWeight = FontWeight.Normal),
  labelLarge = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium),
  labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
  labelSmall = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontSize = 11.sp,
    lineHeight = 15.sp,
    fontWeight = FontWeight.Normal,
  ),
)

@Composable
fun LatchTheme(
  mode: ThemeModeChoice = ThemeModeChoice.SYSTEM,
  surface: SurfacePaletteChoice = SurfacePaletteChoice.INK,
  accent: AccentChoice = AccentChoice.BLUE,
  motion: MotionChoice = MotionChoice.SYSTEM,
  content: @Composable () -> Unit,
) {
  val systemDark = isSystemInDarkTheme()
  val dark = when (mode) {
    ThemeModeChoice.SYSTEM -> systemDark
    ThemeModeChoice.LIGHT -> false
    ThemeModeChoice.DARK -> true
  }
  val context = LocalContext.current
  val systemReducedMotion = remember(context) {
    try {
      Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    } catch (_: Exception) {
      false
    }
  }
  val reducedMotion = motion == MotionChoice.REDUCED || systemReducedMotion
  val colors = remember(dark, surface, accent) { buildPalette(dark, surface, accent) }

  val materialScheme: ColorScheme = if (dark) {
    darkColorScheme(
      primary = colors.accent,
      onPrimary = Color.White,
      background = colors.canvas,
      onBackground = colors.ink,
      surface = colors.raised,
      onSurface = colors.ink,
      surfaceVariant = colors.card,
      onSurfaceVariant = colors.muted,
      outline = colors.lineStrong,
      outlineVariant = colors.line,
      error = colors.red,
      onError = Color.White,
    )
  } else {
    lightColorScheme(
      primary = colors.accent,
      onPrimary = Color.White,
      background = colors.canvas,
      onBackground = colors.ink,
      surface = colors.raised,
      onSurface = colors.ink,
      surfaceVariant = colors.sunken,
      onSurfaceVariant = colors.muted,
      outline = colors.lineStrong,
      outlineVariant = colors.line,
      error = colors.red,
      onError = Color.White,
    )
  }

  CompositionLocalProvider(
    LocalLatchColors provides colors,
    LocalReducedMotion provides reducedMotion,
  ) {
    MaterialTheme(
      colorScheme = materialScheme,
      typography = LatchTypography,
      content = content,
    )
  }
}
