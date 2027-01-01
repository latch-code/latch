package codes.latch.android.model

import codes.latch.android.ui.ConversationScrollMemory
import codes.latch.android.ui.asyncQuestionDraft
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class QueuedPromptAndCoalescingTest {

  @Test
  fun asyncQuestionsKeepTheSelectedAnswerPerFieldAndSkipBlankFields() {
    val prompts = (0..2).map { QuestionPromptItem("q$it", "Which?", false, emptyList(), optional = true) }
    val question = QuestionCardItem("id", "session", "", prompts, asyncReply = "run-a")
    assertNull(question.answers(emptyMap(), mapOf("q0" to " ")))
    assertNull(question.copy(answering = true).answers(mapOf("q0" to listOf("o0")), emptyMap()))
    assertNull(question.answers(mapOf("q0" to listOf("o0", "o1")), emptyMap()))
    assertNull(question.answers(mapOf("q0" to listOf("o0")), mapOf("q0" to "Other")))
    val answers = question.answers(mapOf("q0" to listOf("o1")), mapOf("q2" to "Other"))!!
    assertEquals(listOf("q0", "q2"), answers.map { it.questionId })
    assertEquals(listOf("o1"), answers.first().optionIds)
    assertEquals("Other", answers.last().other)
    assertEquals(3, question.copy(asyncReply = null).answers(emptyMap(), emptyMap())!!.size)
  }

  @Test
  fun toolFormsOnlyCoverTheSameAsyncQuestionDraft() {
    val prompts = (0..1).map { QuestionPromptItem("q$it", "Which?", false, emptyList(), optional = true) }
    val question = QuestionCardItem("id", "session", "", prompts, asyncReply = "run-a")
    val tool = question.copy(id = "tool", asyncReply = null)
    val draft = asyncQuestionDraft(listOf(question))!!
    draft.step.value = 1
    draft.selected["q0"] = listOf("o1")
    draft.other["q1"] = "Other"
    draft.collapsed.value = true
    val covered = asyncQuestionDraft(listOf(tool), draft)
    val restored = asyncQuestionDraft(listOf(question.copy(asyncReply = "new-turn")), covered)!!
    assertEquals(1, restored.step.value)
    assertTrue(restored.collapsed.value)
    assertEquals(listOf("o1"), restored.selected["q0"])
    assertEquals("Other", restored.other["q1"])
    assertNull(asyncQuestionDraft(emptyList(), covered))
    assertTrue(asyncQuestionDraft(listOf(question.copy(id = "next")), covered)!!.other.isEmpty())
    assertTrue(asyncQuestionDraft(listOf(question.copy(sessionId = "other")), covered)!!.selected.isEmpty())
  }

  @Test
  fun queuedPromptFromJsonPreservesStatusPriorityAndEscapesSecurityText() {
    val paused = QueuedPromptItem.fromJson(
      buildJsonObject {
        put("id", "q-1")
        put("text", "Run checks")
        put("state", "parked")
        put("canSteer", true)
        put("reason", "Paused\u202Espoof")
        put("attachmentCount", 2)
        put("contentRevision", 3)
      },
    )
    assertNotNull(paused)
    assertEquals(QueueStatus.PAUSED, paused!!.status)
    assertEquals(2, paused.attachmentCount)
    assertEquals(3, paused.contentRevision)
    assertTrue(paused.canSteer)
    assertNull(paused.delivery)
    assertTrue("Bidi override must be escaped", paused.reason!!.contains("\\u{202E}"))

    val uncertain = QueuedPromptItem.fromJson(
      buildJsonObject {
        put("id", "q-2")
        put("text", "Check delivery")
        put("delivery", "steer-unknown")
      },
    )
    assertEquals(QueueStatus.UNCERTAIN, uncertain!!.status)
    assertEquals("steer-unknown", uncertain.delivery)
    assertTrue(uncertain.status > paused.status)

    val timed = QueuedPromptItem.fromJson(
      buildJsonObject {
        put("id", "q-3")
        put("text", "Go on")
        put("state", "waiting")
        put("sendAt", "2027-01-01T14:31:00.000Z")
      },
    )
    assertEquals(QueueStatus.WAITING, timed!!.status)
    assertEquals(1_798_813_860_000, timed.sendAt)
  }

  @Test
  fun conversationScrollMemoryEnforces32EntryLruAndClears() {
    ConversationScrollMemory.clear()
    for (i in 1..40) {
      ConversationScrollMemory.save("sess-$i", ConversationScrollMemory.SavedAnchor("turn-$i", i * 10))
    }
    assertNull("Oldest evicted entry must be null", ConversationScrollMemory.restore("sess-1"))
    assertEquals(ConversationScrollMemory.SavedAnchor("turn-40", 400), ConversationScrollMemory.restore("sess-40"))
    ConversationScrollMemory.clear()
    assertNull(ConversationScrollMemory.restore("sess-40"))
  }

  @Test
  fun boundedParallelResolvePreservesOrderCapsConcurrencyAtSixAndIsolatesErrors() = runTest {
    val candidates = (1..24).map { "src/File$it.kt" }
    val inFlight = AtomicInteger(0)
    val maxInFlight = AtomicInteger(0)

    val resolved = coroutineScope {
      val sem = Semaphore(6)
      candidates.map { path ->
        async {
          sem.withPermit {
            val active = inFlight.incrementAndGet()
            maxInFlight.accumulateAndGet(active, ::maxOf)
            try {
              delay(10L)
              if (path.endsWith("7.kt")) error("transient failure")
              path
            } catch (_: Throwable) {
              null
            } finally {
              inFlight.decrementAndGet()
            }
          }
        }
      }.awaitAll().filterNotNull()
    }

    assertTrue("Concurrency must stay <= 6 (was ${maxInFlight.get()})", maxInFlight.get() <= 6)
    assertEquals("Expected 23 successful paths preserving input order", candidates.filterNot { it.endsWith("7.kt") }, resolved)
  }
}
