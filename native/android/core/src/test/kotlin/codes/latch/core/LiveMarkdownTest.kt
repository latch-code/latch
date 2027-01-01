package codes.latch.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveMarkdownTest {
  @Test
  fun aCorrectedReplyWithTheSameLengthAndHashUsesItsOwnText() {
    val before = RichMarkdownEngine.parseSettled("Aa", "corrected")
    val after = RichMarkdownEngine.parseSettled("BB", "corrected")
    assertEquals("Aa", (before.single() as RichBlock.Paragraph).rawText)
    assertEquals("BB", (after.single() as RichBlock.Paragraph).rawText)
    assertSame(after, RichMarkdownEngine.parseSettled("BB", "corrected"))
  }

  private val reply = """
    # Title
    A first paragraph with `code`
    that has a second line.

    - one
    - two
      - [x] three
    1. first
    2. second
    > quoted
    > twice
    ```kotlin
    /* a comment

       over lines */
    val text = "value" // why
    ```
    | A | B |
    |---|---|
    | 1 | 2 |
    | 3 | 4 |
    ```mermaid
    flowchart LR
      A --> B
    ```
    ```latch-ui
    {"version":1}
    ```

    After | the last line
  """.trimIndent()

  @Test
  fun aBlockKeepsItsKeyWhileItIsWrittenAndOnceItIsDone() {
    val session = StreamingMarkdownSession("reply")
    fun key(text: String, at: Int) = session.parseIncremental(text)[at].stableKey
    val intro = "An opening paragraph.\n\n"
    val paragraph = key("An opening", 0)
    assertEquals(paragraph, key(intro, 0))
    val code = key(intro + "```kotlin\nval a", 1)
    assertEquals(code, key(intro + "```kotlin\nval a = 1\nval b = 2", 1))
    val closed = intro + "```kotlin\nval a = 1\nval b = 2\n```"
    assertEquals(code, key(closed, 1))
    val table = key("$closed\n\n| A | B |\n|---|---|\n| 1 |", 2)
    assertEquals(code, key("$closed\n\n| A | B |\n|---|---|\n| 1 | 2 |", 1))
    assertEquals(table, key("$closed\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nDone.", 2))
  }

  /** Whatever the steps were, the reply ends as the same text read at once. */
  @Test
  fun aReplyReadInStepsIsTheReplyReadWhole() {
    for (text in listOf(reply, reply.replace("\n", "\r\n"))) {
      val whole = RichMarkdownEngine.parseSettled(text, "reply")
      assertEquals(listOf("h", "p", "ul", "ol", "q", "code", "tbl", "mmd", "genui", "p"), whole.map { it.stableKey.split(':')[1] })
      for (step in listOf(1, 7, 50)) {
        val session = StreamingMarkdownSession("reply")
        for (length in step until text.length step step) session.parseIncremental(text.take(length))
        assertEquals(whole, session.parseIncremental(text))
      }
    }
  }

  @Test
  fun aReplyThatWasReplacedIsReadAnew() {
    val session = StreamingMarkdownSession("reply")
    session.parseIncremental("One.\n\n```kotlin\nval a = 1\n")
    assertEquals(RichMarkdownEngine.parseSettled("Two.", "reply"), session.parseIncremental("Two."))
  }

  @Test
  fun codeBeingWrittenShowsItsLastLinesAndItsFirstOnceItIsClosed() {
    val session = StreamingMarkdownSession("reply")
    fun code(text: String) = session.parseIncremental(text).single() as RichBlock.CodeFence
    val lines = (1..40).map { "val line$it = \"$it\"" }
    assertNull(code("```kotlin\n" + lines.take(18).joinToString("\n") + "\n").newest)

    val open = code("```kotlin\n" + lines.joinToString("\n"))
    assertEquals(40, open.lineCount)
    assertEquals(lines.takeLast(17).joinToString("\n"), open.newest?.text)
    val word = open.newest!!.let { part -> part.spans.filter { it.role == SyntaxRole.STRING }.map { part.text.substring(it.start, it.end) } }
    assertEquals((24..40).map { "\"$it\"" }, word)
    // The end of the block is not a line of it, in whole or in part.
    assertEquals(open, code("```kotlin\n" + lines.joinToString("\n") + "\n``"))

    val closed = code("```kotlin\n" + lines.joinToString("\n") + "\n```")
    assertNull(closed.newest)
    assertEquals(lines.take(18).joinToString("\n"), closed.parts.first().text)
    assertEquals(lines.joinToString("\n"), closed.code)
    assertEquals(open.parts, closed.parts)
  }

  @Test
  fun aLongOpenBlockOnlyAddsLines() {
    val session = StreamingMarkdownSession("reply")
    val text = StringBuilder("Before.\n\n```kotlin\n")
    var before = session.parseIncremental(text.toString())
    repeat(2_000) { line ->
      text.append("val line").append(line).append(" = ").append(line).append('\n')
      val after = session.parseIncremental(text.toString())
      assertSame(before[0], after[0])
      val old = (before[1] as RichBlock.CodeFence).parts
      val new = (after[1] as RichBlock.CodeFence).parts
      // Everything but the part that takes the line is the object it was.
      old.dropLast(1).forEachIndexed { at, part -> assertSame(part, new[at]) }
      before = after
    }
    assertEquals(2_000, (before[1] as RichBlock.CodeFence).lineCount)
  }

  @Test
  fun codeColouredLineByLineHasTheColoursOfTheWhole() {
    val samples = mapOf(
      "kotlin" to "/* one\n * \"two\"\n */ val a = 1 // end\nval b = `x\ny` + \"open\nfun c(): String = \"d\"\n@Test\n#x",
      "ts" to "const a = `one \${b}\n\n'two'` // x\n/* never\nclosed",
      "haskell" to "{- one\n-- two\n-} select a -- three\n",
      "html" to "<!-- a\n<b> -->\n<p class=\"x\">1</p>",
      "bash" to "echo \"one\ntwo\" | sudo cat -n ./a # why\nA='x\ny' ls\n",
      "json" to "{\n  \"a\": \"b\",\n  \"c\": [1, true]\n}",
      "yaml" to "a: 1 # b\nc-d: \"e\"\n",
      "diff" to "@@ -1 +1 @@\n-a\n+b\n c",
      "markdown" to "# a\n- b\n> c",
    )
    for ((language, code) in samples) {
      val whole = RichMarkdownEngine.parseSettled("```$language\n$code\n```").single() as RichBlock.CodeFence
      val colours = arrayOfNulls<Pair<SyntaxRole, Boolean>>(code.length)
      SyntaxHighlighter.tokenize(code, language).forEach { span -> for (at in span.start until span.end) colours[at] = span.role to span.bold }
      val lined = arrayOfNulls<Pair<SyntaxRole, Boolean>>(code.length)
      whole.parts.single().spans.forEach { span -> for (at in span.start until span.end) lined[at] = span.role to span.bold }
      code.indices.filter { code[it] != '\n' }.forEach { assertEquals("$language at $it", colours[it], lined[it]) }
    }
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun theNewestTextIsShownLastHoweverFastItArrives() = runTest {
    val texts = MutableStateFlow(LiveText("Already here.", atOnce = false))
    val shown = ArrayList<String>()
    val job = launch {
      LiveReply("reply", StandardTestDispatcher(testScheduler)).follow(texts) { blocks, _ ->
        shown.add(blocks.filterIsInstance<RichBlock.Paragraph>().joinToString { it.rawText })
      }
    }
    runCurrent()
    assertEquals(listOf("Already here."), shown)

    // A text that changes more often than a step takes does not hold the steps back.
    repeat(20) { more ->
      texts.value = LiveText(texts.value.text + " word$more", atOnce = false)
      advanceTimeBy(10)
    }
    assertTrue(shown.size > 3)
    advanceTimeBy(2_000)
    assertEquals(texts.value.text, shown.last())
    shown.zipWithNext().forEach { (older, newer) -> assertTrue(newer.length > older.length) }

    texts.value = LiveText(texts.value.text + " and the rest.", atOnce = true)
    val steps = shown.size
    runCurrent()
    assertEquals(steps + 1, shown.size)
    assertEquals(texts.value.text, shown.last())
    job.cancel()
  }
}
