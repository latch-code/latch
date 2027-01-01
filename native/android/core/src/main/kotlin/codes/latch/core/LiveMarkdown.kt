package codes.latch.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext

/** Lines of code in a row with their colours; the places in [spans] are those in [text]. */
data class CodePart(val text: String, val spans: List<SyntaxSpan>) {
  operator fun plus(next: CodePart) =
    CodePart("$text\n${next.text}", spans + next.spans.map { it.moved(text.length + 1) })
}

private fun SyntaxSpan.moved(by: Int) = copy(start = start + by, end = end + by)

/**
 * The lines of a code block, read one after another into parts of [PREVIEW_LINES]. A line is coloured once, when it is
 * whole, and a part that is full stays the same object, so a block that is being written only adds lines.
 */
internal class CodeLines(private val language: String) {
  private val parts = ArrayList<CodePart>()
  private var count = 0
  private var characters = 0

  /** What opened the comment or string that the last line left open. */
  private var opener = ""

  fun add(line: String) {
    val (part, left) = colour(line)
    parts.place(part, count++)
    opener = left
    characters += line.length
  }

  /** The block so far. [unfinished] is its last line without an end yet; [written]: it still grows, so its newest lines count. */
  fun block(key: String, closed: Boolean, unfinished: String = "", written: Boolean = false): RichBlock.CodeFence {
    val shown = ArrayList(parts)
    var lines = count
    // Backticks alone may turn out to be the end of the block, so they never flash as a line of it.
    if (!unfinished.trim().all { it == '`' }) shown.place(colour(unfinished).first, lines++)
    return RichBlock.CodeFence(key, language, closed, lines, shown, if (written && lines > PREVIEW_LINES) newest(shown) else null)
  }

  private fun MutableList<CodePart>.place(line: CodePart, index: Int) {
    if (index % PREVIEW_LINES == 0) add(line) else this[lastIndex] = last() + line
  }

  private fun colour(line: String): Pair<CodePart, String> {
    if (characters + line.length > COLOURED_CHARACTERS) return CodePart(line, emptyList()) to ""
    val text = "$opener$line\n"
    val spans = SyntaxHighlighter.tokenize(text, language, cacheable = false)
    val open = spans.lastOrNull()?.takeIf { it.end == text.length }
    val left = open?.let { OPENERS.firstOrNull { token -> text.startsWith(token, it.start) } ?: text.substring(it.start, it.start + 1) }
    val own = spans.map { SyntaxSpan(maxOf(it.start - opener.length, 0), minOf(it.end - opener.length, line.length), it.role, it.bold) }
    return CodePart(line, own.filter { it.start < it.end }) to left.orEmpty()
  }

  /** The last lines, one less than a preview holds: a line above them says how many came before. */
  private fun newest(parts: List<CodePart>): CodePart {
    val end = parts.takeLast(2).reduce(CodePart::plus)
    var cut = end.text.length
    repeat(PREVIEW_LINES - 1) { cut = end.text.lastIndexOf('\n', cut - 1) }
    cut++
    return CodePart(end.text.substring(cut), end.spans.filter { it.end > cut }.map { it.copy(start = maxOf(it.start, cut)).moved(-cut) })
  }

  companion object {
    const val PREVIEW_LINES = 18
    /** What follows in a longer block stays plain. */
    private const val COLOURED_CHARACTERS = 96_000
    private val OPENERS = listOf("/*", "{-", "<!--")
  }
}

/**
 * Reads a reply while it is written. Blocks that nothing after them can change are kept as the same objects, and a code
 * block without its end reads only the lines that came since.
 */
class StreamingMarkdownSession(private val streamKey: String = "live") {
  private class OpenCode(val start: Int, language: String) {
    val lines = CodeLines(language)
  }

  private var input = ""
  private var result: List<RichBlock> = emptyList()
  private var settled: List<RichBlock> = emptyList()

  /** How far the text is read for good: behind it are [settled] and the lines of [code]. */
  private var read = 0
  private var code: OpenCode? = null

  fun parseIncremental(markdown: String): List<RichBlock> {
    if (markdown == input) return result
    if (!markdown.startsWith(input)) {
      input = ""
      settled = emptyList()
      read = 0
      code = null
    }
    // Only whole lines settle anything: the last one may still become something else.
    val end = markdown.lastIndexOf('\n')
    val grown = end >= input.length
    input = markdown
    while (grown && read <= end) {
      val open = code
      if (open != null) readCode(open) else if (!settle(end)) break
    }
    val open = code
    val rest = markdown.substring(open?.start ?: read)
    result = settled + when {
      open == null -> blocks(MarkdownParser.parseFull(rest))
      markdown.substring(read).trim() == "```" -> blocks(MarkdownParser.parseFull(rest))
      else -> listOf(open.lines.block(RichMarkdownEngine.codeKey(streamKey, settled.size), false, markdown.substring(read), written = true))
    }
    return result
  }

  private fun blocks(parsed: List<MarkdownBlock>) = RichMarkdownEngine.buildRichBlocks(parsed, streamKey, startIndex = settled.size)

  private fun readCode(open: OpenCode) {
    val end = input.indexOf('\n', read)
    val line = input.substring(read, end).removeSuffix("\r")
    read = end + 1
    if (line.trim() != "```") return open.lines.add(line)
    settled = settled + blocks(MarkdownParser.parseFull(input.substring(open.start, end)))
    code = null
  }

  /** Keeps the blocks up to the last one that can still grow. False when there is nothing more to keep. */
  private fun settle(end: Int): Boolean {
    val parsed = MarkdownParser.parseLines(input.substring(read, end).removeSuffix("\r"))
    val growing = parsed.growing
    if (growing == null) {
      settled = settled + blocks(parsed.blocks)
      read = end + 1
      return true
    }
    settled = settled + blocks(parsed.blocks.dropLast(1))
    val from = read
    repeat(growing) { read = input.indexOf('\n', read) + 1 }
    val fence = parsed.blocks.last() as? MarkdownBlock.CodeFence
    if (fence == null || LatchUiParser.isFenceLanguage(fence.language)) return false
    code = OpenCode(read, fence.language)
    read = input.indexOf('\n', read) + 1
    return true
  }
}

/** The text a live reply has come to, and whether to show it without the steady pace. */
data class LiveText(val text: String, val atOnce: Boolean)

/**
 * Shows a reply as it is written, in even steps of about 30 a second. It is read on [readOn], one step after the other,
 * so no older step can arrive after a newer one.
 */
class LiveReply(streamKey: String, private val readOn: CoroutineDispatcher = Dispatchers.Default) {
  private val session = StreamingMarkdownSession(streamKey)
  private val pacer = PacedTextReveal(targetWindowMs = 140L)

  /** Runs until it is cancelled. What is there already is shown whole. */
  suspend fun follow(texts: StateFlow<LiveText>, show: (blocks: List<RichBlock>, readMs: Double) -> Unit): Nothing {
    pacer.reset(texts.value.text)
    var shown = ""
    while (true) {
      val target = texts.value
      pacer.updateTarget(target.text, immediate = target.atOnce)
      val text = pacer.shownText()
      if (text != shown) {
        val (blocks, ms) = withContext(readOn) {
          val started = System.nanoTime()
          session.parseIncremental(text) to (System.nanoTime() - started) / 1_000_000.0
        }
        shown = text
        show(blocks, ms)
      }
      if (pacer.displayedLength < pacer.targetText.length) {
        delay(STEP_MS)
        pacer.step(STEP_MS)
      } else {
        texts.first { it != target }
      }
    }
  }

  private companion object {
    const val STEP_MS = 33L
  }
}
