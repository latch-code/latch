package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class ToolRowsTest {
  private val created = """"createdAt":"2027-01-01T10:00:00Z""""
  private val started = """"startedAt":"2027-01-01T10:00:10Z""""
  private val done = """"completedAt":"2027-01-01T10:00:12.460Z""""

  private fun message(rest: String) = Json.parseToJsonElement("""{"id":"t","role":"tool","toolName":"run",$created,$rest}""").jsonObject
  private fun step(rest: String) = TranscriptTurnProjector.projectMessages(listOf(message(rest))).single().toolCalls.single()

  @Test
  fun aStepIsWhatItsMessageSays() {
    val cases = mapOf(
      """"state":"completed","text":"ok"""" to ToolState.COMPLETED,
      """"text":"ok"""" to ToolState.COMPLETED,
      """"state":"queued","text":"ls"""" to ToolState.QUEUED,
      """"state":"awaiting-approval","text":"ls"""" to ToolState.WAITING,
      """"state":"running","text":"ls"""" to ToolState.RUNNING,
      """"state":"failed",$started,"text":"TOOL_ERROR: no"""" to ToolState.FAILED,
      """"state":"cancelled",$started,"text":""""" to ToolState.CANCELLED,
      """"state":"failed",$started,"text":"","tool":{"output":"TOOL_OUTCOME_UNKNOWN: Check it."}""" to ToolState.UNKNOWN,
      """"state":"later","text":""""" to ToolState.UNKNOWN,
      """"state":"cancelled",$started,"interrupted":true,"text":""""" to ToolState.INTERRUPTED,
      """"state":"failed","text":"APPROVAL_REJECTED: no"""" to ToolState.REJECTED,
      """"state":"failed","text":"","tool":{"decision":{"outcome":"rejected"}}""" to ToolState.REJECTED,
      """"state":"cancelled","text":"","tool":{"decision":{"outcome":"expired"}}""" to ToolState.EXPIRED,
      """"state":"failed","text":"","tool":{"decision":{"outcome":"cancelled"}}""" to ToolState.CANCELLED,
      // The ask was advisory: the call ran all the same.
      """"state":"failed",$started,"text":"","tool":{"decision":{"outcome":"rejected"}}""" to ToolState.FAILED,
      """"state":"failed","text":"","tool":{"blocked":{"by":"Agent","source":"rule"}}""" to ToolState.BLOCKED,
      """"state":"failed","text":"","tool":{"judged":{"by":"Agent","outcome":"denied"}}""" to ToolState.COMPLETED,
      """"state":"failed","text":"","tool":{"judged":{"by":"Agent","outcome":"unasked"}}""" to ToolState.FAILED,
      """"state":"failed","text":"","tool":{"judged":{"by":"Agent","outcome":"denied","own":true}}""" to ToolState.FAILED,
    )
    for ((message, state) in cases) assertEquals(message, state, step(message).state)
  }

  @Test
  fun aStepShowsWhatWasReportedAndNotWhatWasCalled() {
    assertEquals("No such file", step(""""state":"failed",$started,"text":"TOOL_ERROR: No such file"""").output)
    assertEquals("no", step(""""state":"failed","text":"APPROVAL_REJECTED: no"""").output)
    assertEquals("", step(""""state":"running","text":"half a report"""").output)
    assertEquals("half", step(""""state":"running","text":"x","tool":{"output":"half"}""").output)
    for (text in listOf("List", "ls -a", "List · ls -a")) {
      assertEquals("", step(""""state":"completed","text":"$text","tool":{"title":"List","input":"ls -a"}""").output)
    }
    val long = "x".repeat(60_000)
    assertEquals(long, step(""""state":"completed","text":"$long"""").output)
  }

  @Test
  fun aStepIsTimedFromItsStartToItsEnd() {
    fun words(rest: String, isZh: Boolean = true) = step(rest).time?.words(FastTime.parseIsoEpochMs("2027-01-01T10:01:15.900Z")!!, isZh)
    assertEquals("2.4 秒", words(""""state":"completed",$started,$done,"text":"""""))
    assertEquals("2.4 s", words(""""state":"failed",$started,$done,"text":""""", isZh = false))
    assertEquals("12 秒", words(""""state":"completed",$done,"text":"""""))
    assertEquals("1 分 5 秒", words(""""state":"running",$started,"text":"""""))
    // The wait for a person is not the call's.
    assertNull(words(""""state":"cancelled",$done,"text":"","tool":{"decision":{"outcome":"expired"}}"""))
    assertNull(words(""""state":"awaiting-approval","text":"""""))
    assertNull(words(""""state":"failed",$started,"text":"""""))
    assertNull(ToolTime(0, 999).words(0, isZh = true))
    assertEquals("3 秒", ToolTime(0, null).words(3_900, isZh = true))
    assertEquals("1 h 2 min", ToolTime(0, 3_720_000).words(0, isZh = false))
  }

  @Test
  fun aStepThatOnlyChangedItsEndIsDrawnAnew() {
    fun turns(rest: String, previous: List<ProjectedTurn> = emptyList()) =
      TranscriptTurnProjector.projectMessages(listOf(message(rest)), previous)
    val output = """"text":"","tool":{"output":"aaaa"}"""
    val running = turns(""""state":"running",$started,$output""")
    assertSame(running.single(), turns(""""state":"running",$started,$output""", running).single())
    val failed = turns(""""state":"failed",$started,$done,$output""", running)
    assertNotSame(running.single(), failed.single())
    assertNotSame(failed.single(), turns(""""state":"failed",$started,$done,"text":"","tool":{"output":"bbbb"}""", failed).single())
  }

  @Test
  fun aLongOutputShowsItsBeginningAndItsEnd() {
    fun lines(count: Int) = (1..count).joinToString("\n") { "line $it" }
    assertEquals(OutputPreview("line 1\nline 2", 192, (195..200).joinToString("\n") { "line $it" }), OutputPreview.of(lines(200) + "\n"))
    assertEquals(OutputPreview("line 1\nline 2", 2, (5..10).joinToString("\n") { "line $it" }), OutputPreview.of(lines(10)))
    for (count in listOf(1, 2, 3, 8, 9)) assertEquals(OutputPreview(lines(count), 0, ""), OutputPreview.of(lines(count)))
    assertEquals(400, OutputPreview.of("y".repeat(50_000)).head.length)
  }

  @Test
  fun anOutputKeepsItsLinesAndSpellsOutWhatIsHidden() {
    fun text(output: String) = AnsiParser.parse(output).joinToString("") { it.text }
    assertEquals("a\n\tb\\u{202E}", text("a\r\n\tb\u202E"))
    assertEquals("100%\ndone", text("10%\r100%\r\n\u001B[?25l\u001B]0;title\u0007\u001B[32mdone\u001B[0m"))
    assertEquals(OutputPreview("100%\ndone", 0, ""), OutputPreview.of("10%\r".repeat(500) + "100%\ndone\n"))
  }

  @Test
  fun findLowersEveryTurnOnce() {
    var lowered = 0
    val finder = TurnFinder { lowered++; null }
    val turns = (1..1_000).map { TranscriptTurnProjector.fromSimpleTurn("t$it", if (it % 2 == 0) "assistant" else "user", "Turn Number $it") }
    assertEquals(listOf("t77", "t770") + (771..779).map { "t$it" }, finder.find(turns, "number 77").map { it.id })
    assertEquals(listOf("t778"), finder.find(turns, "number 778").map { it.id })
    assertEquals(1_000, lowered)
    val grown = turns.drop(1) + TranscriptTurnProjector.fromSimpleTurn("t1", "user", "turn number 778 again")
    assertEquals(listOf("t778", "t1"), finder.find(grown, "number 778").map { it.id })
    assertEquals(1_001, lowered)
  }
}
