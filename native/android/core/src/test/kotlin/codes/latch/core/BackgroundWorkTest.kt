package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundWorkTest {
  private fun list(text: String) = BackgroundWork.list(Json.parseToJsonElement(text))

  @Test
  fun readsWhatTheHarnessGoesOnWith() {
    val (command, later) = list("""[
      {"id":"c1","kind":"command","label":" pnpm dev\u202E ","since":"2027-01-01T10:00:00Z","stoppable":true},
      {"id":"x1","kind":"new-kind","label":"Nightly","stoppable":"yes","stopping":true},
      {"id":"","label":"no id"},{"id":"no label"},7
    ]""")
    assertEquals("pnpm dev\\u{202E}", command.label)
    assertTrue(command.stoppable && !command.stopping)
    assertEquals(BackgroundWork.Kind.TASK, later.kind)
    assertTrue("Only what says so can be stopped", !later.stoppable && later.stopping)
    assertEquals(64, list((0..99).joinToString(",", "[", "]") { """{"id":"$it","kind":"task","label":"t"}""" }).size)
    assertTrue(BackgroundWork.list(null).isEmpty())
  }

  @Test
  fun showsHowLongItRuns() {
    val work = BackgroundWork("c", BackgroundWork.Kind.COMMAND, "x", since = 1_000)
    fun clock(seconds: Long) = work.clock(1_000 + seconds * 1_000)
    assertEquals(listOf("0:47", "12:03", "1:02:03", "0:00"), listOf(47L, 723L, 3_723L, -9L).map(::clock))
    assertNull("It runs nothing until it is due", work.copy(kind = BackgroundWork.Kind.TIMER).clock(5_000))
    assertNull(work.copy(since = null).clock(5_000))
  }

  @Test
  fun onlyASessionAtRestCountsIt() {
    fun count(status: String, background: String) =
      BackgroundWork.count(Json.parseToJsonElement("""{"status":"$status","background":$background}""").jsonObject)
    assertEquals(3, count("idle", """{"tasks":1,"commands":2}"""))
    assertEquals(0, count("running", """{"tasks":1,"commands":2}"""))
    assertEquals(1, count("failed", """{"tasks":1,"commands":"2x"}"""))
    assertEquals(0, count("idle", "null"))
    assertEquals("后台 3 项", BackgroundWork.words(3, isZh = true))
  }
}
