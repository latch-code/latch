package codes.latch.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

@OptIn(ExperimentalCoroutinesApi::class)
class PerfAndStabilityTest {

  private fun baseStateFrame(
    instanceId: String = "inst_perf_1",
    sessionId: String = "sess_perf_1",
    runId: String = "run_perf_1",
    liveMessageId: String = "msg_live_1",
    liveText: String = "",
    liveReasoning: String? = null,
    messages: JsonArray = JsonArray(emptyList()),
    revision: Long = 1L,
    protocol: String = "delta-v2",
    subscriptionId: String = "sub_12345678",
    stateSeq: Long = 1L,
  ): ByteArray {
    val frame = buildJsonObject {
      put("type", "task-state")
      put("instanceId", instanceId)
      put("sessionId", sessionId)
      put("revision", revision)
      put("hostTime", "2026-12-21T12:00:00.000Z")
      put(
        "stream",
        buildJsonObject {
          put("protocol", protocol)
          put("subscriptionId", subscriptionId)
          put("stateSeq", stateSeq)
        },
      )
      put(
        "detail",
        buildJsonObject {
          put(
            "summary",
            buildJsonObject {
              put("id", sessionId)
              put("status", "running")
              put("runId", runId)
              put("updatedAt", "2026-12-21T12:00:00.000Z")
              put(
                "live",
                buildJsonObject {
                  put("runId", runId)
                  put("lastEventAt", "2026-12-21T12:00:00.000Z")
                },
              )
            },
          )
          put("messages", messages)
          put("approvals", JsonArray(emptyList()))
          put("liveMessageId", liveMessageId)
          put("liveText", liveText)
          if (liveReasoning != null) put("liveReasoning", liveReasoning)
          put("cursor", 0L)
        },
      )
    }
    return SecurityText.canonicalJson(frame).encodeToByteArray()
  }

  private fun deltaFrame(
    instanceId: String = "inst_perf_1",
    sessionId: String = "sess_perf_1",
    runId: String = "run_perf_1",
    liveMessageId: String = "msg_live_1",
    revision: Long,
    baseSeq: Long,
    textOffset: Int,
    textAppend: String,
    reasoningOffset: Int? = null,
    reasoningAppend: String? = null,
    protocol: String = "delta-v2",
    subscriptionId: String = "sub_12345678",
  ): ByteArray {
    val frame = buildJsonObject {
      put("type", "task-delta")
      put("instanceId", instanceId)
      put("sessionId", sessionId)
      put("revision", revision)
      put("hostTime", "2026-12-21T12:00:01.000Z")
      put(
        "stream",
        buildJsonObject {
          put("protocol", protocol)
          put("subscriptionId", subscriptionId)
          put("stateSeq", baseSeq + 1L)
        },
      )
      put("baseSeq", baseSeq)
      put("runId", runId)
      put("liveMessageId", liveMessageId)
      put(
        "text",
        buildJsonObject {
          put("offset", textOffset)
          put("append", textAppend)
        },
      )
      if (reasoningOffset != null && reasoningAppend != null) {
        put(
          "reasoning",
          buildJsonObject {
            put("offset", reasoningOffset)
            put("append", reasoningAppend)
          },
        )
      } else {
        put("reasoning", JsonNull)
      }
      put("cursor", baseSeq)
      put("updatedAt", "2026-12-21T12:00:01.000Z")
      put("lastOutputAt", "2026-12-21T12:00:01.000Z")
      put(
        "live",
        buildJsonObject {
          put("lastEventAt", "2026-12-21T12:00:01.000Z")
          put("lastOutputAt", "2026-12-21T12:00:01.000Z")
        },
      )
    }
    return SecurityText.canonicalJson(frame).encodeToByteArray()
  }

  private fun messagesFrame(
    instanceId: String = "inst_perf_1",
    sessionId: String = "sess_perf_1",
    revision: Long,
    baseSeq: Long,
    from: Int,
    keep: Int,
    append: List<JsonObject> = emptyList(),
    setFields: Map<String, JsonElement> = emptyMap(),
    unsetFields: List<String> = emptyList(),
    subscriptionId: String = "sub_12345678",
  ): ByteArray {
    val frame = buildJsonObject {
      put("type", "task-messages")
      put("instanceId", instanceId)
      put("sessionId", sessionId)
      put("revision", revision)
      put("hostTime", "2026-12-21T12:00:02.000Z")
      put(
        "stream",
        buildJsonObject {
          put("protocol", "delta-v2")
          put("subscriptionId", subscriptionId)
          put("stateSeq", baseSeq + 1L)
        },
      )
      put("baseSeq", baseSeq)
      put("set", JsonObject(setFields))
      put("unset", buildJsonArray { unsetFields.forEach { add(JsonPrimitive(it)) } })
      put(
        "messages",
        buildJsonObject {
          put("from", from)
          put("keep", keep)
          put("update", JsonArray(emptyList()))
          put("append", buildJsonArray { append.forEach { add(it) } })
        },
      )
    }
    return SecurityText.canonicalJson(frame).encodeToByteArray()
  }

  @Test
  fun incrementalEncodedBytesMatchesExactEncodeOnApplyDeltaAtExactBoundary() {
    val shadow = NativeTaskStreamProjection("inst_perf_1", "sess_perf_1")
    // Start with ~950 KiB base text + reasoning and stream mixed ASCII, CJK, emoji, and JSON-escaped control chars.
    val initialText = "a".repeat(950_000)
    val initialReasoning = "r".repeat(10_000)
    val initRes = shadow.receive("task-state", baseStateFrame(liveText = initialText, liveReasoning = initialReasoning))
    assertTrue(initRes is NativeTaskStreamResult.Candidate)
    var currentDetail = (initRes as NativeTaskStreamResult.Candidate).candidate.detail
    var seq = 1L
    var textBytes = initialText.encodeToByteArray().size
    var reasonBytes = initialReasoning.encodeToByteArray().size

    val trickyChunks = listOf(
      "Hello \"quoted\" \\slash\\ \nnewline\t\r\u0001control",
      "中文字符与表情符号🚀🎉✨",
      "x".repeat(40_000),
      "y".repeat(40_000),
    )
    for (chunk in trickyChunks) {
      val rChunk = "思\n\"k\""
      val res = shadow.receive(
        "task-delta",
        deltaFrame(
          revision = seq + 1L,
          baseSeq = seq,
          textOffset = textBytes,
          textAppend = chunk,
          reasoningOffset = reasonBytes,
          reasoningAppend = rChunk,
        ),
      )
      assertTrue("Expected candidate at seq=$seq", res is NativeTaskStreamResult.Candidate)
      currentDetail = (res as NativeTaskStreamResult.Candidate).candidate.detail
      val exactEncoded = NativeJson.encode(currentDetail)
      assertTrue(exactEncoded.size <= NativeJson.MAXIMUM_BYTES)
      textBytes += chunk.encodeToByteArray().size
      reasonBytes += rChunk.encodeToByteArray().size
      seq++
    }

    // Measure exact remaining headroom to hit MAXIMUM_BYTES on the nose (accounting for any revision/cursor digit growth).
    val nextSeq = seq + 1L
    val probeText = "z"
    val probeFrame = deltaFrame(
      revision = nextSeq,
      baseSeq = seq,
      textOffset = textBytes,
      textAppend = probeText,
      reasoningOffset = reasonBytes,
      reasoningAppend = "",
    )
    // Compute exact remaining bytes using a separate copy to find the exact boundary length.
    val currentSize = NativeJson.encode(currentDetail).size
    val needed = NativeJson.MAXIMUM_BYTES - currentSize
    assertTrue("Expected positive headroom under 1 MiB, got $needed", needed in 1..60_000)

    // Probe single-char delta size delta (in case revision/cursor digit count changed by 1 byte).
    val testShadow = NativeTaskStreamProjection("inst_perf_1", "sess_perf_1")
    val reseed = testShadow.receive(
      "task-state",
      baseStateFrame(
        liveText = currentDetail["liveText"]!!.strOrNull()!!,
        liveReasoning = currentDetail["liveReasoning"]!!.strOrNull()!!,
        revision = seq,
        stateSeq = seq,
      ),
    ) as NativeTaskStreamResult.Candidate
    val afterOne = testShadow.receive("task-delta", probeFrame) as NativeTaskStreamResult.Candidate
    val metadataOverhead = NativeJson.encode(afterOne.candidate.detail).size - NativeJson.encode(reseed.candidate.detail).size - 1

    // Fill to EXACTLY MAXIMUM_BYTES (1,048,576 bytes) -> MUST ACCEPT!
    val exactFillCount = NativeJson.MAXIMUM_BYTES - NativeJson.encode(reseed.candidate.detail).size - metadataOverhead
    val exactShadow = NativeTaskStreamProjection("inst_perf_1", "sess_perf_1")
    exactShadow.receive(
      "task-state",
      baseStateFrame(
        liveText = currentDetail["liveText"]!!.strOrNull()!!,
        liveReasoning = currentDetail["liveReasoning"]!!.strOrNull()!!,
        revision = seq,
        stateSeq = seq,
      ),
    )
    val exactRes = exactShadow.receive(
      "task-delta",
      deltaFrame(
        revision = seq + 1L,
        baseSeq = seq,
        textOffset = textBytes,
        textAppend = "b".repeat(exactFillCount),
        reasoningOffset = reasonBytes,
        reasoningAppend = "",
      ),
    )
    assertTrue("Exact MAXIMUM_BYTES delta must be accepted", exactRes is NativeTaskStreamResult.Candidate)
    val exactCand = (exactRes as NativeTaskStreamResult.Candidate).candidate
    assertEquals(NativeJson.MAXIMUM_BYTES, NativeJson.encode(exactCand.detail).size)

    // One more single ASCII byte pushes encoded size to MAXIMUM_BYTES + 1 -> MUST RETURN Repair!
    val overByOne = exactShadow.receive(
      "task-delta",
      deltaFrame(
        revision = seq + 2L,
        baseSeq = seq + 1L,
        textOffset = textBytes + exactFillCount,
        textAppend = "!",
        reasoningOffset = reasonBytes,
        reasoningAppend = "",
      ),
    )
    assertEquals("MAXIMUM_BYTES + 1 delta must return Repair", NativeTaskStreamResult.Repair, overByOne)
  }

  @Test
  fun incrementalEncodedBytesMatchesExactEncodeOnApplyMessagesAtExactBoundary() {
    val shadow = NativeTaskStreamProjection("inst_perf_1", "sess_perf_1")
    val bigLive = "m".repeat(1_030_000)
    val initRes = shadow.receive("task-state", baseStateFrame(liveText = bigLive)) as NativeTaskStreamResult.Candidate
    val baseSize = NativeJson.encode(initRes.candidate.detail).size

    // Verify scientific-notation floats never undercount estimatedCanonicalBytes.
    val floatJson = """{"a":1e20,"b":-1.2345678901234567e-6,"c":1e-20}""".encodeToByteArray()
    val measured = NativeJson.decodeMeasured(floatJson)
    val exactFloatBytes = NativeJson.encode(measured.element).size
    assertTrue(
      "estimatedCanonicalBytes (${measured.estimatedCanonicalBytes}) must be >= exact ($exactFloatBytes)",
      measured.estimatedCanonicalBytes >= exactFloatBytes,
    )

    // Probe one small message append to measure exact empty-text message overhead.
    val probeShadow = NativeTaskStreamProjection("inst_perf_1", "sess_perf_1")
    probeShadow.receive("task-state", baseStateFrame(liveText = bigLive))
    val emptyMsg = buildJsonObject {
      put("id", "m_bound_1")
      put("role", "assistant")
      put("text", "")
    }
    val probeRes = probeShadow.receive(
      "task-messages",
      messagesFrame(revision = 2L, baseSeq = 1L, from = 0, keep = 0, append = listOf(emptyMsg)),
    ) as NativeTaskStreamResult.Candidate
    val msgOverhead = NativeJson.encode(probeRes.candidate.detail).size - baseSize
    val fillLen = NativeJson.MAXIMUM_BYTES - baseSize - msgOverhead
    assertTrue("Expected positive fillLen, got $fillLen", fillLen > 0)

    // Appending a message that lands at EXACTLY MAXIMUM_BYTES must succeed!
    val exactMsg = buildJsonObject {
      put("id", "m_bound_1")
      put("role", "assistant")
      put("text", "q".repeat(fillLen))
    }
    val exactRes = shadow.receive(
      "task-messages",
      messagesFrame(revision = 2L, baseSeq = 1L, from = 0, keep = 0, append = listOf(exactMsg)),
    )
    assertTrue("Exact MAXIMUM_BYTES task-messages must succeed", exactRes is NativeTaskStreamResult.Candidate)
    assertEquals(NativeJson.MAXIMUM_BYTES, NativeJson.encode((exactRes as NativeTaskStreamResult.Candidate).candidate.detail).size)

    // Appending a 1-byte message pushing over MAXIMUM_BYTES must return Repair!
    val overflowMsg = buildJsonObject {
      put("id", "m_bound_2")
      put("role", "assistant")
      put("text", "!")
    }
    val overRes = shadow.receive(
      "task-messages",
      messagesFrame(revision = 3L, baseSeq = 2L, from = 1, keep = 1, append = listOf(overflowMsg)),
    )
    assertEquals("MAXIMUM_BYTES + 1 task-messages must return Repair", NativeTaskStreamResult.Repair, overRes)

    // Shrinking liveText via `set` must reclaim slack so further appends succeed cleanly!
    val shrinkRes = shadow.receive(
      "task-messages",
      messagesFrame(
        revision = 3L,
        baseSeq = 2L,
        from = 1,
        keep = 1,
        append = listOf(overflowMsg),
        setFields = mapOf("liveText" to JsonPrimitive("short")),
      ),
    )
    assertTrue("Shrinking liveText must reclaim budget and succeed", shrinkRes is NativeTaskStreamResult.Candidate)
  }

  @Test
  fun incrementalDeltaThroughputOver512KiBBaselineIsFast() {
    val shadow = NativeTaskStreamProjection("inst_perf_1", "sess_perf_1")
    val initialText = "k".repeat(512_000)
    val initRes = shadow.receive("task-state", baseStateFrame(liveText = initialText))
    assertTrue(initRes is NativeTaskStreamResult.Candidate)

    var textBytes = initialText.length
    val chunk = "delta-token-1234 "
    val frames = (1L..500L).map { seq ->
      val frame = deltaFrame(
        revision = seq + 1L,
        baseSeq = seq,
        textOffset = textBytes,
        textAppend = chunk,
      )
      textBytes += chunk.length
      frame
    }

    val startNs = System.nanoTime()
    var lastCandidate: NativeTaskCandidate? = null
    for (frame in frames) {
      val res = shadow.receive("task-delta", frame)
      assertTrue(res is NativeTaskStreamResult.Candidate)
      lastCandidate = (res as NativeTaskStreamResult.Candidate).candidate
    }
    val elapsedMs = (System.nanoTime() - startNs) / 1_000_000.0
    assertNotNull(lastCandidate)
    assertEquals(512_000 + 500 * chunk.length, lastCandidate!!.detail["liveText"]!!.strOrNull()!!.length)
    assertTrue("Expected 500 deltas over 512 KiB baseline in < 2000 ms, took ${elapsedMs} ms", elapsedMs < 2000.0)
  }

  @Test
  fun sseEventReaderRejectsOversizedLineWithoutNewlineBeforeAllocatingUnboundedHeap() {
    val totalRead = AtomicLong(0L)
    val infiniteNoNewlineStream = object : InputStream() {
      override fun read(): Int {
        totalRead.incrementAndGet()
        return 'a'.code
      }

      override fun read(b: ByteArray, off: Int, len: Int): Int {
        val count = minOf(len, 4096)
        b.fill('a'.code.toByte(), off, off + count)
        totalRead.addAndGet(count.toLong())
        return count
      }
    }

    val limit = 64 * 1024 // 64 KiB line cap
    try {
      SseEventReader.readEvents(infiniteNoNewlineStream, maxLineBytes = limit, maxFrameBytes = limit * 2) { true }
      fail("Expected EVENT_OVERFLOW for unterminated oversized SSE line")
    } catch (e: NativeException) {
      assertEquals(NativeFailureCode.EVENT_OVERFLOW, e.code)
      assertTrue(
        "Reader must stop immediately upon hitting line limit (read=${totalRead.get()}, limit=$limit)",
        totalRead.get() <= limit + 32_768L,
      )
    }

    // Also verify normal multi-line CRLF / LF / CR / BOM / multi-byte UTF-8 frame parsing & frame budget.
    val rawSse = "\uFEFF: heartbeat\r\n\r\nid: inst:1\nevent: task-delta\ndata: {\"a\":\"你好\"}\r\ndata: line2\r\r"
    val frames = ArrayList<SseFrame>()
    SseEventReader.readEvents(ByteArrayInputStream(rawSse.encodeToByteArray())) { frame ->
      frames.add(frame)
      true
    }
    assertEquals(2, frames.size)
    assertEquals("heartbeat", frames[0].comment)
    assertEquals("inst:1", frames[1].id)
    assertEquals("task-delta", frames[1].event)
    assertEquals("{\"a\":\"你好\"}\nline2", frames[1].data)

    // Multi-line frame exceeding maxFrameBytes (measured in UTF-8 bytes) must throw EVENT_OVERFLOW.
    val bigUtf8Line = "data: " + "中".repeat(100) + "\n" // 300 UTF-8 bytes per data line
    val oversizedFrame = (bigUtf8Line + bigUtf8Line + "\n").encodeToByteArray()
    try {
      SseEventReader.readEvents(ByteArrayInputStream(oversizedFrame), maxLineBytes = 4096, maxFrameBytes = 400) { true }
      fail("Expected EVENT_OVERFLOW when multi-line UTF-8 data exceeds maxFrameBytes")
    } catch (e: NativeException) {
      assertEquals(NativeFailureCode.EVENT_OVERFLOW, e.code)
    }
  }

  @Test
  fun latestFrameCoalescerDeliversFirstAndFinalFrameWithoutIdlePolling() = runTest {
    val emitted = ArrayList<Pair<Long, Int>>()
    val coalescer = LatestFrameCoalescer<Int>(windowMs = 24L, clockMs = { testScheduler.currentTime })
    val collector = launch {
      coalescer.collect { value ->
        emitted.add(testScheduler.currentTime to value)
      }
    }

    // Idle for 10 seconds: 0 emissions, 0 wakeups.
    advanceTimeBy(10_000L)
    runCurrent()
    assertTrue("Idle coalescer must emit nothing", emitted.isEmpty())

    // Burst of 50 frames inside a 10 ms window: frame 1 emits immediately, frame 50 emits after 24 ms window.
    for (i in 1..50) {
      coalescer.offer(i)
      if (i == 1) runCurrent()
    }
    assertEquals(listOf(10_000L to 1), emitted)

    advanceTimeBy(23L)
    runCurrent()
    assertEquals("Still inside 24 ms coalesce window", 1, emitted.size)

    advanceTimeBy(1L)
    runCurrent()
    assertEquals("Final frame of burst must be delivered", listOf(10_000L to 1, 10_024L to 50), emitted)

    // Stay idle for 60 seconds: 0 extra wakeups or emissions.
    advanceTimeBy(60_000L)
    runCurrent()
    assertEquals(2, emitted.size)

    // Next isolated frame arrives and renders immediately (0 ms latency).
    coalescer.offer(51)
    runCurrent()
    assertEquals(3, emitted.size)
    assertEquals(70_024L to 51, emitted.last())

    coalescer.close()
    collector.join()
  }

  @Test
  fun latestFrameCoalescerNeverDropsFinalFrameUnderConcurrentProducer() = runBlocking {
    val coalescer = LatestFrameCoalescer<Int>(windowMs = 5L)
    val received = CopyOnWriteArrayList<Int>()
    val consumer = launch(Dispatchers.Default) {
      coalescer.collect { value -> received.add(value) }
    }
    val producer = launch(Dispatchers.IO) {
      for (i in 1..2_000) {
        coalescer.offer(i)
        if (i % 200 == 0) delay(1L)
      }
      coalescer.close()
    }
    producer.join()
    consumer.join()
    assertTrue("Expected coalescing to drop intermediate frames", received.size < 2_000)
    assertEquals("Final frame must NEVER be dropped", 2_000, received.last())
  }

  @Test
  fun sseRefreshCoalescerMergesBurstsAndPromotesDistinctSessions() = runTest {
    val coalescer = SseRefreshCoalescer(coalesceMs = 25L)
    val batches = ArrayList<SseRefreshCoalescer.Batch>()
    val worker = launch {
      coalescer.collect { batches.add(it) }
    }

    // 1. Burst for the same sessionId coalesces into 1 batch retaining sessionId and latest cursor.
    coalescer.enqueue("tasks-invalidated", buildJsonObject { put("sessionId", "s1") }, "inst" to 10L)
    coalescer.enqueue("tasks-invalidated", buildJsonObject { put("sessionId", "s1") }, "inst" to 11L)
    coalescer.enqueue("tasks-invalidated", buildJsonObject { put("sessionId", "s1") }, "inst" to 12L)
    advanceTimeBy(25L)
    runCurrent()
    assertEquals(1, batches.size)
    assertEquals("tasks-invalidated", batches[0].eventType)
    assertEquals("s1", batches[0].payload?.get("sessionId")?.strOrNull())
    assertEquals("inst" to 12L, batches[0].cursor)

    // 2. Two distinct sessionIds in one 25 ms burst promote to full refresh (`payload == null`).
    coalescer.enqueue("tasks-invalidated", buildJsonObject { put("sessionId", "s1") }, "inst" to 13L)
    coalescer.enqueue("tasks-invalidated", buildJsonObject { put("sessionId", "s2") }, "inst" to 14L)
    advanceTimeBy(25L)
    runCurrent()
    assertEquals(2, batches.size)
    assertNull("Distinct session invalidations must promote to full refresh", batches[1].payload)
    assertEquals("inst" to 14L, batches[1].cursor)

    // 3. Mixing `tasks-invalidated` and `refresh` promotes to `refresh`.
    coalescer.enqueue("tasks-invalidated", buildJsonObject { put("sessionId", "s1") }, "inst" to 15L)
    coalescer.enqueue("refresh", buildJsonObject { put("type", "refresh") }, "inst" to 16L)
    advanceTimeBy(25L)
    runCurrent()
    assertEquals(3, batches.size)
    assertEquals("refresh", batches[2].eventType)
    assertEquals("inst" to 16L, batches[2].cursor)

    coalescer.close()
    worker.join()
  }

  @Test
  fun nativeTransportPingIntervalUsesAdaptive35sOverRelay() {
    val relayBinding = LinkBinding.Relay(ByteArray(16) { 1 }, ByteArray(16) { 2 }, RelayTransportProfile.OUTER_PAD_V2)
    assertEquals(2L, NativeTransport.pingIntervalSeconds(LinkBinding.Direct, pairing = false))
    assertEquals(10L, NativeTransport.pingIntervalSeconds(LinkBinding.Direct, pairing = true))
    assertEquals(35L, NativeTransport.pingIntervalSeconds(relayBinding, pairing = false, paddingMode = PaddingMode.ADAPTIVE))
    assertEquals(10L, NativeTransport.pingIntervalSeconds(relayBinding, pairing = false, paddingMode = PaddingMode.STRICT))
  }

  @Test
  fun streamingMarkdownSessionNeverSplitsUnclosedCodeFenceAndReusesClosedPrefix() {
    val session = StreamingMarkdownSession("fence-test")
    val prefix = buildString {
      append("## Section One\n\n")
      append("This is a closed paragraph with enough length to easily cross the 240-character safe cut threshold during incremental streaming updates.\n\n")
      append("```kotlin\nfun closed() = 1\n```\n\n")
      append("Second closed paragraph that also exceeds two hundred and forty characters so committedPrefix advances past the first fenced code block cleanly.\n\n")
    }
    val openFence = "```kotlin\nfun streaming() {\n\n  val insideOpenFence = true\n"
    val blocks1 = session.parseIncremental(prefix + openFence)
    val heading = blocks1.first()
    val closedCode = blocks1.first { it is RichBlock.CodeFence && it.closed }
    val unclosed = blocks1.last() as RichBlock.CodeFence
    assertEquals(false, unclosed.closed)

    // Append more lines with blank lines inside the open code fence -> must NOT split the fence, must reuse closed blocks!
    val blocks2 = session.parseIncremental(prefix + openFence + "\n\n  println(insideOpenFence)\n")
    assertSame(heading, blocks2.first())
    assertSame(closedCode, blocks2.first { it is RichBlock.CodeFence && it.closed })
    val stillUnclosed = blocks2.last() as RichBlock.CodeFence
    assertEquals(false, stillUnclosed.closed)
    assertTrue(stillUnclosed.code.contains("println(insideOpenFence)"))
  }
}
