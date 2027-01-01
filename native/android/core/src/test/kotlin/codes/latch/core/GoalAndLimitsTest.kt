package codes.latch.core

import codes.latch.core.QuestionLimits.Field
import codes.latch.core.QuestionLimits.Format
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GoalAndLimitsTest {
  private val words = Field(multiple = false, options = 0, input = null)
  private val several = Field(multiple = true, options = 4, input = null)
  private fun goal(text: String) = SessionGoal.read(Json.parseToJsonElement(text))

  @Test
  fun aGoalOffersOnlyTheHarnesssOwnCommands() {
    val commands = """"commands":{"pause":"/goal pause","resume":"/goal resume","clear":"/goal clear"}"""
    fun kinds(status: String) = goal("""{"objective":"Ship it","status":"$status",$commands}""")!!.actions.map { it.kind.key to it.command }
    assertEquals(listOf("pause" to "/goal pause", "clear" to "/goal clear"), kinds("active"))
    for (status in listOf("paused", "blocked", "limited")) assertEquals(listOf("resume" to "/goal resume", "clear" to "/goal clear"), kinds(status))
    assertEquals(listOf("clear" to "/goal clear"), kinds("complete"))
    val odd = goal("""{"objective":"x","status":"active","commands":{"pause":"rm -rf /","clear":"/goal clear\nand more"}}""")!!
    assertTrue(odd.actions.isEmpty())
    assertTrue(goal("""{"objective":"x","status":"active"}""")!!.actions.isEmpty())
  }

  @Test
  fun aGoalIsShownAsTheHarnessWroteIt() {
    val read = goal("""{"objective":"  Ship\n\tthe\u202E release  ","status":"blocked","reason":" "}""")!!
    assertEquals("Ship\n the\\u{202E} release", read.objective)
    assertEquals("Ship the\\u{202E} release", read.line)
    assertNull(read.reason)
    for (text in listOf("null", "[]", "{}", """{"objective":" ","status":"active"}""", """{"objective":"x","status":"new"}""")) assertNull(text, goal(text))
    assertNull(SessionGoal.read(null))
  }

  @Test
  fun countsTheChoicesOfAMultipleAnswer() {
    val limits = QuestionLimits(minAnswers = 2, maxAnswers = 3)
    assertNull("Nothing answered yet is not a wrong answer", limits.problem(several, 0, " ", isZh = true))
    assertEquals("还差 1 项 · 选 2–3 项", limits.problem(several, 1, " ", isZh = true))
    assertNull("The person's own words count as one", limits.problem(several, 1, "own words", isZh = true))
    assertEquals("多了 1 项 · 选 2–3 项", limits.problem(several, 3, "x", isZh = true))
    assertEquals("1 more to choose · Choose 2–3", limits.problem(several, 1, "", isZh = false))
    assertNull(limits.problem(Field(multiple = false, options = 1, input = null), 1, "", isZh = true))
  }

  @Test
  fun lengthCountsCodePointsOfTheAnswerItself() {
    val limits = QuestionLimits(minLength = 2, maxLength = 4)
    val family = "\uD83D\uDC68\u200D\uD83D\uDC69"
    assertEquals("还差 1 个字 · 2–4 个字", limits.problem(words, 0, " a ", isZh = true))
    assertNull("Three code points in one drawn character", limits.problem(words, 0, family, isZh = true))
    assertEquals("多了 1 个字 · 2–4 个字", limits.problem(words, 0, "$family\u200D\uD83D\uDC67", isZh = true))
    assertEquals("2 characters too many · 2–4 characters", limits.problem(words, 0, "sixsix", isZh = false))
    assertNull(limits.problem(words.copy(input = "note"), 0, "a longer remark", isZh = true))
    assertNull(limits.problem(words.copy(options = 1), 0, "other words", isZh = true))
  }

  @Test
  fun formats() {
    fun check(format: Format, good: List<String>, bad: List<String>) {
      val limits = QuestionLimits(format = format)
      for (text in good) assertNull(text, limits.problem(words, 0, text, isZh = true))
      for (text in bad) assertNotNull(text, limits.problem(words, 0, text, isZh = true))
    }
    check(Format.EMAIL, listOf("a@b", "me.you+x@example.test", " a@b "), listOf("a", "a@", "@b", "a b@c", "a@b@c"))
    check(Format.URI, listOf("https://example.test/a?b=c", "mailto:a@b", "X-y.z+1:q"), listOf("example.test", "://a", "1a:b", "https:", "a: b"))
    check(
      Format.DATE, listOf("2026-12-31", "2028-02-29"),
      listOf("2026-02-29", "2026-13-01", "2026-00-10", "2026-01-00", "26-1-1", "2026-12-31T10:00Z", "２０２６-12-31"),
    )
    check(
      Format.DATE_TIME, listOf("2026-12-31T09:30Z", "2026-12-31t09:30:15.250+08:00", "2026-12-31T09:30"),
      listOf("2026-12-31", "2026-12-31 09:30", "2026-13-31T09:30Z", "2026-12-31T25:00Z", "2026-12-31Tnoon"),
    )
  }

  @Test
  fun hintsOnlyWhereThereIsALimit() {
    fun hint(limits: QuestionLimits, field: Field = words, isZh: Boolean = true) = limits.hint(field, isZh)
    assertNull(hint(QuestionLimits()))
    assertNull(hint(QuestionLimits(minLength = 1)))
    assertNull("The Host's own limit is lower", hint(QuestionLimits(maxLength = 4000)))
    assertEquals("最多 40 个字", hint(QuestionLimits(maxLength = 40)))
    assertEquals("至少 8 个字", hint(QuestionLimits(minLength = 8)))
    assertEquals("邮箱地址 · 最多 64 个字", hint(QuestionLimits(format = Format.EMAIL, maxLength = 64)))
    assertEquals("Email address · At most 64 characters", hint(QuestionLimits(format = Format.EMAIL, maxLength = 64), isZh = false))
    assertNull(hint(QuestionLimits(maxLength = 40), words.copy(input = "note")))
    assertNull("A number has its own range", hint(QuestionLimits(maxLength = 40), words.copy(input = "integer")))
    assertEquals("选 2 项", hint(QuestionLimits(minAnswers = 2, maxAnswers = 2), several))
    assertEquals("最多选 2 项", hint(QuestionLimits(maxAnswers = 2), several))
    assertNull("All of them anyway", hint(QuestionLimits(maxAnswers = 4), several.copy(input = "options")))
    assertNull(hint(QuestionLimits(minAnswers = 2), several.copy(multiple = false)))
  }

  @Test
  fun readsWhatTheAgentSet() {
    fun read(text: String) = QuestionLimits.read(Json.parseToJsonElement(text).jsonObject)
    assertEquals(
      QuestionLimits(2, 40, Format.DATE_TIME, 1, 3),
      read("""{"minLength":2,"maxLength":40,"format":"date-time","minAnswers":1,"maxAnswers":3}"""),
    )
    assertEquals(QuestionLimits(), read("""{"minLength":-1,"maxLength":"40","format":"a-new-one","minAnswers":1e12,"maxAnswers":null}"""))
  }
}
