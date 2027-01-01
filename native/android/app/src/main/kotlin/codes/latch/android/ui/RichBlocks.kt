package codes.latch.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollDispatcher
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.theme.LatchColors
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.InlineRun
import codes.latch.core.RichBlock
import codes.latch.core.RichListItem
import codes.latch.core.SyntaxRole
import codes.latch.core.SyntaxSpan

/**
 * Renders pre-parsed `RichBlock`s, each under its place in the reply: what is opened or scrolled stays so while the block
 * is written. What is remembered of the text hangs on the text.
 */
@Composable
fun RichMarkdownBlocksView(
  blocks: List<RichBlock>,
  confirmedFiles: Set<String> = emptySet(),
  isZh: Boolean,
  onOpenFile: ((String) -> Unit)? = null,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
  onOpened: () -> Unit = {},
  openedCode: MutableMap<String, String>? = null,
) {
  Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    for (block in blocks) {
      key(block.stableKey) {
        RichSingleBlockView(
          block = block,
          confirmedFiles = confirmedFiles,
          isZh = isZh,
          onOpenFile = onOpenFile,
          onFillPrompt = onFillPrompt,
          onSendPrompt = onSendPrompt,
          onOpened = onOpened,
          openedCode = openedCode,
        )
      }
    }
  }
}

@Composable
private fun RichSingleBlockView(
  block: RichBlock,
  confirmedFiles: Set<String>,
  isZh: Boolean,
  onOpenFile: ((String) -> Unit)?,
  onFillPrompt: ((String) -> Unit)? = null,
  onSendPrompt: ((String) -> Unit)? = null,
  onOpened: () -> Unit = {},
  openedCode: MutableMap<String, String>? = null,
) {
  val colors = LocalLatchColors.current

  when (block) {
    is RichBlock.Heading -> {
      val style = when (block.level) {
        1 -> MaterialTheme.typography.headlineSmall
        2 -> MaterialTheme.typography.titleMedium
        else -> MaterialTheme.typography.titleSmall
      }
      val annotated = remember(block.runs, colors.isDark) {
        buildInlineRunsAnnotated(block.runs, colors, confirmedFiles)
      }
      Text(annotated, style = style, color = colors.ink)
    }
    is RichBlock.Paragraph -> {
      val clickableFiles = remember(block.runs) {
        block.runs.mapNotNull { (it as? InlineRun.Code)?.fileCandidate }.distinct()
      }
      val matchedFiles = remember(clickableFiles, confirmedFiles) {
        if (clickableFiles.isEmpty() || confirmedFiles.isEmpty()) emptyList()
        else clickableFiles.filter { it in confirmedFiles }
      }
      val annotated = remember(block.runs, colors.isDark, matchedFiles) {
        buildInlineRunsAnnotated(block.runs, colors, if (matchedFiles.isEmpty()) emptySet() else confirmedFiles)
      }
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(annotated, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
        if (matchedFiles.isNotEmpty()) {
          Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
            matchedFiles.forEach { fp ->
              Text(
                text = "📄 ${fp.substringAfterLast('/')}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.contentPathInk,
                modifier = Modifier
                  .clip(RoundedCornerShape(6.dp))
                  .background(colors.contentChipWash)
                  .border(0.5.dp, colors.lineStrong, RoundedCornerShape(6.dp))
                  .clickable(enabled = onOpenFile != null) { onOpenFile?.invoke(fp) }
                  .padding(horizontal = 8.dp, vertical = 3.dp),
              )
            }
          }
        }
      }
    }
    is RichBlock.Quote -> {
      val annotated = remember(block.runs, colors.isDark) {
        buildInlineRunsAnnotated(block.runs, colors, confirmedFiles)
      }
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(8.dp))
          .background(colors.sunken)
          .padding(10.dp),
      ) {
        Box(modifier = Modifier.width(3.dp).height(22.dp).background(colors.lineStrong))
        Spacer(Modifier.width(10.dp))
        Text(annotated, style = MaterialTheme.typography.bodyMedium, color = colors.ink2)
      }
    }
    is RichBlock.BulletList -> {
      Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        block.items.forEach { item ->
          val bullet = when (item.checked) {
            true -> "☑ "
            false -> "☐ "
            null -> "• "
          }
          ListItemRow(bullet, item, confirmedFiles)
        }
      }
    }
    is RichBlock.OrderedList -> {
      Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        block.items.forEachIndexed { idx, item -> ListItemRow("${block.start + idx}. ", item, confirmedFiles) }
      }
    }
    is RichBlock.CodeFence -> CodeBlock(block, isZh, onOpened, openedCode)
    is RichBlock.MermaidDiagram -> {
      LayeredMermaidDiagramCard(block = block, isZh = isZh)
    }
    is RichBlock.GenerativeUi -> {
      GenerativeUiFenceCard(
        block = block,
        isZh = isZh,
        onFillPrompt = onFillPrompt,
        onSendPrompt = onSendPrompt,
        onOpenFile = onOpenFile,
      )
    }
    is RichBlock.Table -> {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .clip(RoundedCornerShape(8.dp))
          .border(1.dp, colors.line, RoundedCornerShape(8.dp)),
      ) {
        Row(modifier = Modifier.background(colors.sunken).padding(horizontal = 10.dp, vertical = 8.dp)) {
          block.headers.forEach { hRuns ->
            val hAnn = remember(hRuns, colors.isDark) {
              buildInlineRunsAnnotated(hRuns, colors, confirmedFiles)
            }
            Text(hAnn, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall, color = colors.ink, modifier = Modifier.width(132.dp).padding(end = 8.dp))
          }
        }
        block.rows.forEach { r ->
          HorizontalDivider(color = colors.line)
          Row(modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp)) {
            r.forEach { cellRuns ->
              val cAnn = remember(cellRuns, colors.isDark) {
                buildInlineRunsAnnotated(cellRuns, colors, confirmedFiles)
              }
              Text(cAnn, style = MaterialTheme.typography.bodySmall, color = colors.ink2, modifier = Modifier.width(132.dp).padding(end = 8.dp))
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ListItemRow(mark: String, item: RichListItem, confirmedFiles: Set<String>) {
  val colors = LocalLatchColors.current
  val confirmed = remember(item, confirmedFiles) {
    item.runs.mapNotNullTo(HashSet()) { run -> (run as? InlineRun.Code)?.fileCandidate?.takeIf { it in confirmedFiles } }
  }
  val annotated = remember(item, colors.isDark, confirmed) { buildInlineRunsAnnotated(item.runs, colors, confirmed) }
  Row(modifier = Modifier.padding(start = (item.indent * 14).dp)) {
    Text(mark, color = colors.muted, style = MaterialTheme.typography.bodyLarge)
    Text(annotated, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
  }
}

/** Every line is as high as the next, the first and the last too: the note and 17 lines take the room of 18. */
private val CodeStyle = TextStyle(
  fontFamily = FontFamily.Monospace,
  fontSize = 12.5.sp,
  lineHeight = 19.sp,
  lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
)

@Composable
private fun CodeBlock(block: RichBlock.CodeFence, isZh: Boolean, onOpened: () -> Unit, openedCode: MutableMap<String, String>?) {
  val colors = LocalLatchColors.current
  val context = LocalContext.current
  // A live message and its settled turn have different prefixes but the same block position.
  val position = block.stableKey.substringAfterLast(':')
  var expanded by rememberSaveable(block.stableKey) {
    mutableStateOf(block.parts.size > 1 && openedCode?.get(position) == block.parts.first().text)
  }
  val newest = block.newest.takeIf { !expanded }
  val scroll = remember { NestedScrollDispatcher() }
  var firstHeight by remember { mutableIntStateOf(0) }
  var fullHeight by remember { mutableIntStateOf(0) }

  Column(
    modifier = Modifier
      .nestedScroll(remember { object : NestedScrollConnection {} }, scroll)
      .fillMaxWidth()
      .clip(RoundedCornerShape(10.dp))
      .background(colors.sunken)
      .border(1.dp, colors.line, RoundedCornerShape(10.dp)),
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .background(colors.raised)
        .padding(horizontal = 12.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(
        text = "${block.language.ifBlank { "code" }} · ${block.lineCount} ${if (isZh) "行" else "lines"}",
        style = MaterialTheme.typography.labelSmall,
        color = colors.muted,
        modifier = Modifier.weight(1f),
      )
      Text(
        text = if (isZh) "复制" else "Copy",
        style = MaterialTheme.typography.labelMedium,
        color = colors.accentInk,
        modifier = Modifier.clickable {
          val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          cm?.setPrimaryClip(ClipData.newPlainText("code", block.code))
        },
      )
    }
    HorizontalDivider(color = colors.line)
    Column(modifier = Modifier.padding(vertical = 12.dp)) {
      if (newest != null) {
        val hidden = block.lineCount - newest.text.lines().size
        Text(
          text = if (isZh) "前 $hidden 行已收起" else if (hidden == 1) "First line collapsed" else "First $hidden lines collapsed",
          style = CodeStyle,
          color = colors.muted,
          maxLines = 1,
          modifier = Modifier.padding(horizontal = 12.dp),
        )
      }
      Column(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp)
        .onSizeChanged { fullHeight = it.height }) {
        (newest?.let(::listOf) ?: if (expanded) block.parts else block.parts.take(1)).forEachIndexed { index, part ->
          val text = remember(part, colors.isDark) { buildSyntaxAnnotatedString(part.text, part.spans, colors) }
          Text(text, style = CodeStyle, modifier = if (index == 0) Modifier.onSizeChanged { firstHeight = it.height } else Modifier)
        }
      }
    }
    if (block.parts.size > 1) {
      HorizontalDivider(color = colors.line)
      TextButton(
        onClick = {
          // Keep the button under the finger by returning the space above it to the enclosing list.
          if (expanded && firstHeight > 0 && fullHeight > firstHeight) {
            scroll.dispatchPostScroll(Offset.Zero, Offset(0f, (fullHeight - firstHeight).toFloat()), NestedScrollSource.SideEffect)
          }
          expanded = !expanded
          if (expanded) {
            openedCode?.put(position, block.parts.first().text)
            onOpened()
          } else {
            openedCode?.remove(position)
          }
        },
        modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp),
      ) {
        Text(
          text = if (expanded) (if (isZh) "收起代码" else "Collapse code") else (if (isZh) "展开全部 ${block.lineCount} 行" else "Show all ${block.lineCount} lines"),
          color = colors.accentInk,
        )
      }
    }
  }
}

private fun buildInlineRunsAnnotated(
  runs: List<InlineRun>,
  colors: LatchColors,
  confirmedFiles: Set<String>,
): AnnotatedString = buildAnnotatedString {
  for (run in runs) {
    when (run) {
      is InlineRun.Plain -> append(run.text)
      is InlineRun.Bold -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = colors.ink)) {
        append(run.text)
      }
      is InlineRun.Italic -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
        append(run.text)
      }
      is InlineRun.Code -> {
        val isKnownFile = run.fileCandidate != null && run.fileCandidate in confirmedFiles
        withStyle(
          SpanStyle(
            fontFamily = FontFamily.Monospace,
            fontSize = 13.5.sp,
            background = if (isKnownFile) colors.contentChipWash else colors.codeTint,
            color = if (isKnownFile) colors.contentPathInk else colors.ink,
          ),
        ) {
          append(" ${run.text} ")
        }
      }
      is InlineRun.Link -> withStyle(SpanStyle(color = colors.accentInk, textDecoration = TextDecoration.Underline)) {
        append(run.label)
      }
    }
  }
}

internal fun buildSyntaxAnnotatedString(
  code: String,
  spans: List<SyntaxSpan>,
  colors: LatchColors,
): AnnotatedString = buildAnnotatedString {
  withStyle(SpanStyle(color = colors.syntaxColor(SyntaxRole.PLAIN))) {
    append(code)
  }
  val len = code.length
  for (sp in spans) {
    val s = sp.start.coerceIn(0, len)
    val e = sp.end.coerceIn(s, len)
    if (s < e) {
      addStyle(
        SpanStyle(
          color = colors.syntaxColor(sp.role),
          fontWeight = if (sp.bold) FontWeight.SemiBold else FontWeight.Normal,
          background = when (sp.role) {
            SyntaxRole.DIFF_ADD -> colors.diffAddBg
            SyntaxRole.DIFF_REMOVE -> colors.diffRemoveBg
            else -> Color.Unspecified
          },
        ),
        start = s,
        end = e,
      )
    }
  }
}
