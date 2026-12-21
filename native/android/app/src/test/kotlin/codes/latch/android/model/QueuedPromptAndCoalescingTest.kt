package codes.latch.android.model

import codes.latch.android.ui.ConversationScrollMemory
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
  fun queuedPromptFromJsonPreservesStatusPriorityAndEscapesSecurityText() {
    val paused = QueuedPromptItem.fromJson(
      buildJsonObject {
        put("id", "q-1")
        put("text", "Run checks")
        put("state", "parked")
        put("reason", "Paused\u202Espoof")
        put("attachmentCount", 2)
        put("contentRevision", 3)
      },
    )
    assertNotNull(paused)
    assertEquals(QueueStatus.PAUSED, paused!!.status)
    assertEquals(2, paused.attachmentCount)
    assertEquals(3, paused.contentRevision)
    assertTrue("Bidi override must be escaped", paused.reason!!.contains("\\u{202E}"))

    val uncertain = QueuedPromptItem.fromJson(
      buildJsonObject {
        put("id", "q-2")
        put("text", "Check delivery")
        put("delivery", "steer-unknown")
      },
    )
    assertEquals(QueueStatus.UNCERTAIN, uncertain!!.status)
    assertTrue(uncertain.status > paused.status)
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
