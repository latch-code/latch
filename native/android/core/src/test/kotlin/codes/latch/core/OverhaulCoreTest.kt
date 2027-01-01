package codes.latch.core

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class OverhaulCoreTest {

  @Test
  fun aRefusalCarriesTheHostsWordsWithoutHiddenCharactersOrUnboundedText() {
    fun body(message: String) = buildJsonObject { put("error", "room-nothing-held"); put("message", message) }
    assertEquals("这一步已经开始了。", NativeEnrollmentClient.extractErrorMessage(body(" 这一步已经开始了。 ")))
    assertFalse(NativeEnrollmentClient.extractErrorMessage(body("a\u202Eb"))!!.contains('\u202E'))
    assertEquals(500, NativeEnrollmentClient.extractErrorMessage(body("a".repeat(5_000)))!!.length)
    assertEquals(null, NativeEnrollmentClient.extractErrorMessage(body(" ")))
    assertEquals(null, NativeEnrollmentClient.extractErrorMessage(null))
  }

  @Test
  fun cardRetryDoesNotBorrowAttachmentsOrAcceptAnotherCardsReceipt() {
    val record = PendingWriteRecord(
      requestId = "confirmed-card",
      kind = "card-prompt",
      method = "POST",
      path = "/link/api/tasks/s1/prompt",
      sessionId = "s1",
      description = "待确认",
      promptPreview = "Run",
    )
    val index = OutboxCodec.decodePendingIndex(OutboxCodec.encodePendingIndex(listOf(record))).single()
    val retry = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(record))!!
    val uploads = listOf("unsent")
    assertTrue(index.isCardPrompt)
    assertEquals(null, index.promptPreview)
    assertEquals(null, retry.promptAttachmentIds(uploads))
    assertEquals(uploads, retry.copy(kind = "prompt").promptAttachmentIds(uploads))
    fun receipt(id: String) = buildJsonObject {
      put("messages", buildJsonArray {
        add(buildJsonObject {
          put("role", "user")
          put("requestId", id)
          put("text", "Run")
        })
      })
    }
    assertFalse(OutboxCodec.wasDeliveredOnHost(retry, receipt("older-card")))
    assertTrue(OutboxCodec.wasDeliveredOnHost(retry, receipt(record.requestId)))
  }

  @Test
  fun asyncQuestionReceiptsKeepQuestionIdentityEvenWhenTextIsUnchanged() {
    fun message(text: String, answered: Boolean) = buildJsonObject {
      put("id", "m")
      put("role", "assistant")
      put("text", text)
      put("suggestedQuestions", buildJsonArray {
        add(buildJsonObject { put("title", "First?") })
        add(buildJsonObject { put("title", "Second?") })
      })
      if (answered) put("suggestedAnswer", buildJsonObject {
        put("answers", buildJsonArray {
          add(buildJsonObject { put("questionId", "q1"); put("other", "Other\u202E") })
        })
      })
    }
    val text = "First?\n\nSecond?"
    val before = TranscriptTurnProjector.projectMessages(listOf(message(text, false)))
    val after = TranscriptTurnProjector.projectMessages(listOf(message(text, true)), previousTurns = before)
    assertEquals("", after.single().assistantText)
    assertNotEquals(before.single().contentVersion, after.single().contentVersion)
    assertEquals(QuestionRecord.State.OPEN, before.single().questionRecords.single().state)
    val record = after.single().questionRecords.single()
    assertFalse(record.waited)
    assertEquals(QuestionRecord.State.ANSWERED, record.state)
    assertEquals(null, record.rows.first().answer)
    assertEquals("Other\\u{202E}", record.rows.last().answer)
    val prose = "$text\nWork continues."
    assertEquals(prose, TranscriptTurnProjector.projectMessages(listOf(message(prose, true))).single().assistantText)
  }

  @Test
  fun anAnsweredQuestionReadsAsItsQuestionsAndAnswersNeverAsTheStoredResult() {
    fun row(id: String, state: String, text: String) = buildJsonObject {
      put("id", id)
      put("role", "tool")
      put("toolName", "ask_user")
      put("state", state)
      put("text", text)
      put("tool", buildJsonObject { put("title", "Pick a strategy") })
    }
    val person = buildJsonObject { put("id", "u"); put("role", "user"); put("text", "Ask me") }
    val answered = """{"kind":"latch.question-result","requestId":"r","answers":[{"questionId":"strategy","label":"Strategy","choices":["careful","fast"],"other":"small"},{"questionId":"note","label":"No\u202Ete","choices":[]}]}"""
    fun turn(state: String, text: String) = TranscriptTurnProjector.projectMessages(listOf(person, row("q", state, text))).single()

    val read = turn("completed", answered)
    assertTrue(read.toolCalls.isEmpty())
    assertEquals(
      QuestionRecord("q", QuestionRecord.State.ANSWERED, listOf(
        QuestionRecord.Row("Strategy", emptyList(), "careful, fast, small"),
        QuestionRecord.Row("No\\u{202E}te", emptyList(), null),
      ), waited = true),
      read.questionRecords.single(),
    )
    val skipped = turn("completed", """{"kind":"latch.question-result","requestId":"r","declined":true,"answers":[]}""")
    assertEquals(QuestionRecord("q", QuestionRecord.State.SKIPPED, emptyList(), waited = true), skipped.questionRecords.single())
    val cut = turn("completed", answered.dropLast(40))
    assertEquals(QuestionRecord("q", QuestionRecord.State.ANSWERED, emptyList(), waited = true), cut.questionRecords.single())

    val open = turn("running", "Pick a strategy")
    assertTrue("Its card stands below the conversation", open.questionRecords.isEmpty() && open.toolCalls.isEmpty())
    val closed = turn("cancelled", "QUESTION_CLOSED: 提问已结束，没有回答。")
    assertTrue(closed.questionRecords.isEmpty())
    assertEquals("Pick a strategy" to "提问已结束，没有回答。", closed.toolCalls.single().let { it.displayCommand to it.outputPreview })
  }

  @Test
  fun aStepKeepsTheNameTheHostSendsAndLosesTheRuntimesCode() {
    val step = TranscriptTurnProjector.projectMessages(listOf(buildJsonObject {
      put("id", "t")
      put("role", "tool")
      put("toolName", "read_file")
      put("state", "failed")
      put("text", "TOOL_FAILED: No such file\n\nTOOL_EXIT: 1\nsee TOOL_LOG: kept")
    })).single().toolCalls.single()
    assertEquals("read_file", step.name)
    assertEquals("read_file", step.displayCommand)
    assertEquals("No such file\n\n1\nsee TOOL_LOG: kept", step.outputPreview)
  }

  @Test
  fun fastTimeParsesIso8601ToExactEpochMillis() {
    val samples = listOf(
      "2026-12-17T09:23:52Z",
      "2026-12-17T17:23:52.482+08:00",
      "2026-02-28T23:59:59.05-05:30",
      "1970-01-01T00:00:00Z",
    )
    for (iso in samples) {
      val expected = Instant.parse(if (iso.endsWith("Z")) iso else java.time.OffsetDateTime.parse(iso).toInstant().toString()).toEpochMilli()
      assertEquals("Mismatch for $iso", expected, FastTime.parseIsoEpochMs(iso))
    }
    assertEquals("刚刚", FastTime.relativeLabel("2026-12-17T09:00:10Z", nowMs = FastTime.parseIsoEpochMs("2026-12-17T09:00:30Z")!!))
    assertEquals("5 分钟前", FastTime.relativeLabel("2026-12-17T09:00:00Z", nowMs = FastTime.parseIsoEpochMs("2026-12-17T09:05:10Z")!!))
  }

  @Test
  fun transcriptTurnProjectorGroupsUserSteeredToolsAndSharesUnchangedTurns() {
    val messages1 = listOf(
      buildJsonObject {
        put("id", "u-1")
        put("turnId", "turn-rec-1")
        put("role", "user")
        put("text", "升级 Android 流式渲染引擎")
      },
      buildJsonObject {
        put("id", "u-1-steered")
        put("role", "user")
        put("steered", true)
        put("text", "顺便加上 14 色代码高亮")
      },
      buildJsonObject {
        put("id", "t-1")
        put("role", "tool")
        put("tool", buildJsonObject {
          put("id", "tc-1")
          put("name", "run_command")
          put("command", "/bin/zsh -lc './gradlew :core:test'")
          put("status", "done")
        })
        put("text", "\u001B[32mBUILD SUCCESSFUL\u001B[0m")
      },
      buildJsonObject {
        put("id", "a-1")
        put("role", "assistant")
        put("reasoning", "先拆分增量安全边界。")
        put("text", "已完成 `native/android/core/ConversationProjection.kt` 升级。")
      },
    )

    val firstPass = TranscriptTurnProjector.projectMessages(messages1)
    assertEquals(1, firstPass.size)
    val turn0 = firstPass[0]
    assertEquals("turn-rec-1", turn0.turnRecordId)
    assertEquals(1, turn0.steeredNotes.size)
    assertEquals("顺便加上 14 色代码高亮", turn0.steeredNotes[0].text)
    assertEquals(1, turn0.toolCalls.size)
    assertEquals("./gradlew :core:test", turn0.toolCalls[0].displayCommand)
    assertEquals(AnsiColorKind.GREEN, turn0.toolCalls[0].ansiOutput.first().color)
    assertTrue(turn0.assistantFileCandidates.contains("native/android/core/ConversationProjection.kt"))

    // Append a second turn; Turn 0 MUST preserve exact object identity & contentVersion!
    val messages2 = messages1 + listOf(
      buildJsonObject {
        put("id", "u-2")
        put("role", "user")
        put("text", "")
        put("attachments", buildJsonArray {
          add(buildJsonObject {
            put("id", "att_123456789012345678")
            put("sha256", "a".repeat(64))
            put("name", "perf-trace.pdf")
            put("mime", "application/pdf")
            put("size", 204_800)
          })
        })
      },
    )
    val secondPass = TranscriptTurnProjector.projectMessages(messages2, previousTurns = firstPass)
    assertEquals(2, secondPass.size)
    assertSame("Settled turn 0 must be structurally shared with zero re-allocation", turn0, secondPass[0])
    assertEquals(turn0.contentVersion, secondPass[0].contentVersion)
    // Pure attachment-only user message must be preserved with metadata only!
    assertEquals(1, secondPass[1].userAttachments.size)
    assertEquals("PDF", secondPass[1].userAttachments[0].format)
    assertEquals("perf-trace.pdf", secondPass[1].userAttachments[0].name)
  }

  @Test
  fun chineseEmphasisKeepsBracketsInsideAndFollowingWordsOutside() {
    val source = "不少公司还会给 **12 月 24 日（平安夜）**放半天或全天假。请以*【通知】*为准。"
    val expected = listOf(
      InlineRun.Plain("不少公司还会给 "),
      InlineRun.Bold("12 月 24 日（平安夜）"),
      InlineRun.Plain("放半天或全天假。请以"),
      InlineRun.Italic("【通知】"),
      InlineRun.Plain("为准。"),
    )
    val session = StreamingMarkdownSession()
    val prefix = session.parseIncremental(source.substringBefore("放")).single() as RichBlock.Paragraph
    assertEquals(expected.take(2), prefix.runs)
    assertEquals(expected, (session.parseIncremental(source).single() as RichBlock.Paragraph).runs)
    assertEquals(expected, (RichMarkdownEngine.parseSettled(source).single() as RichBlock.Paragraph).runs)
  }

  @Test
  fun streamingMarkdownSessionReusesClosedBlocksPointerIdentically() {
    val session = StreamingMarkdownSession("bench")
    val part1 = buildString {
      append("## 第一章：零重排流式引擎\n\n")
      repeat(5) { idx ->
        append("这是第 $idx 段稳定闭合的段落，包含 `NativeTaskPublicationGate` 与 **粗体标记**，总长度超过安全切分阈值。\n\n")
      }
      append("正在流式输出的尾部第一句")
    }
    val blocks1 = session.parseIncremental(part1)
    assertTrue(blocks1.size >= 6)
    val headHeading = blocks1[0]
    val headPara1 = blocks1[1]

    val part2 = "$part1，继续追加更多增量字符而不影响前序闭合块！"
    val blocks2 = session.parseIncremental(part2)
    assertEquals(blocks1.size, blocks2.size)
    assertSame("Closed heading block must retain pointer identity across streaming ticks", headHeading, blocks2[0])
    assertSame("Closed paragraph block must retain pointer identity across streaming ticks", headPara1, blocks2[1])
  }

  @Test
  fun aGrowingReplyOnlyChangesAtItsEnd() {
    val reply = """
      **结论：** 可以合入。

      ## 核对
      1. 断线重连
      2. 新回复到达
      - [x] 展开过程

      ```kotlin
      fun keep() = Unit

      val end = true
      ```
      结果如下
      | 场景 | 结果 |
      | --- | --- |
      | 新回复 | **不动** |

      > 只剩横竖屏。

      见 [说明](https://example.com) 与 `RoomReader.kt`。
    """.trimIndent()
    val readings = (1..reply.length).map { RichMarkdownEngine.parseGrowing(reply.take(it), "m1") }
    // The last two, because a lone "2" is a line of its own until the rest of "2. …" makes it part of the list above.
    readings.zipWithNext { before, after -> assertEquals(before.dropLast(2), after.take((before.size - 2).coerceAtLeast(0))) }
    // The composition stays in place. Its content, including the last cell, follows the new text.
    readings.zipWithNext { before, after ->
      for ((old, new) in before.zip(after)) if (old::class == new::class) assertEquals(old.stableKey, new.stableKey)
    }
    val growing = RichMarkdownEngine.parseGrowing("First", "m1").single() as RichBlock.Paragraph
    val updated = RichMarkdownEngine.parseGrowing("First reply", "m1").single() as RichBlock.Paragraph
    assertEquals(growing.stableKey, updated.stableKey)
    assertEquals(listOf(InlineRun.Plain("First reply")), updated.runs)
    val table = readings.last().filterIsInstance<RichBlock.Table>().single()
    assertEquals(listOf(InlineRun.Bold("不动")), table.rows.last().last())
    val settled = RichMarkdownEngine.parseSettled(reply, "m1")
    assertEquals(settled, readings.last())
    assertEquals(
      listOf("Paragraph", "Heading", "OrderedList", "BulletList", "CodeFence", "Paragraph", "Table", "Quote", "Paragraph"),
      settled.map { it::class.simpleName },
    )
    assertEquals(settled.size, settled.map { it.stableKey }.toSet().size)
  }

  @Test
  fun typedWordsOnlyLayOutCompleteCodeBlocks() {
    fun shown(text: String) = RichMarkdownEngine.parseTyped(text, "m1").map { block ->
      when (block) {
        is RichBlock.CodeFence -> block.language + "|" + block.code
        is RichBlock.Paragraph -> block.runs.joinToString("") { (it as InlineRun.Plain).text }
        else -> error("$block")
      }
    }
    for (typed in listOf(
      "plain `code` **text**\n\n# not a heading\n- not a list\n",
      "看这个\n```ts\nopen",
      "  ```\nindented\n  ```",
      "```a`b\nnot a fence\n```",
    )) assertEquals(listOf(typed), shown(typed))
    assertEquals(listOf("before", "ts|let i = 0", "after"), shown("before\n```ts\nlet i = 0\n```\nafter"))
    assertEquals(listOf("前文", "|a\n\nb", "\n后文"), shown("前文\n\n```\na\n\nb\n```\n\n\n后文\n"))
    assertEquals("a shorter run does not close it", listOf("|a\n```"), shown("````\na\n```\n````"))
    assertEquals("only what closes is a block", listOf("````\nopen", "|a", "b"), shown("````\nopen\n```\na\n```  \nb"))
    assertEquals("never an interactive card", listOf("latch-ui|{}"), shown("```latch-ui\n{}\n```"))
    val two = RichMarkdownEngine.parseTyped("```\na\n```\n```\na\n```", "m1")
    assertEquals(2, two.map { it.stableKey }.toSet().size)
  }

  @Test
  fun syntaxHighlighterAndMermaidLayeredDagCoverAllFamilies() {
    val ktCode = """
      @Immutable
      data class Sample(val count: Int = 42) {
        // single-line comment
        fun compute(): String = "ok"
      }
    """.trimIndent()
    val spans = SyntaxHighlighter.tokenize(ktCode, "kotlin")
    val roles = spans.map { it.role }.toSet()
    assertTrue(SyntaxRole.ATTRIBUTE in roles)
    assertTrue(SyntaxRole.KEYWORD in roles)
    assertTrue(SyntaxRole.TYPE in roles)
    assertTrue(SyntaxRole.NUMBER in roles)
    assertTrue(SyntaxRole.COMMENT in roles)
    assertTrue(SyntaxRole.STRING in roles)

    val mermaidMd = """
      ```mermaid
      flowchart LR
        Phone["Android Client"] --> Relay["Blind Relay"]
        Phone --> LAN["Direct LAN"]
        Relay --> Host["Mac Host"]
        LAN --> Host
      ```
    """.trimIndent()
    val blocks = RichMarkdownEngine.parseSettled(mermaidMd, "mmd-1")
    val diagram = blocks.single() as RichBlock.MermaidDiagram
    assertTrue(diagram.horizontal)
    assertEquals(3, diagram.ranks.size)
    assertEquals(listOf("Phone"), diagram.ranks[0].map { it.id })
    assertEquals(setOf("Relay", "LAN"), diagram.ranks[1].map { it.id }.toSet())
    assertEquals(listOf("Host"), diagram.ranks[2].map { it.id })
  }

  @Test
  fun reconnectPolicyAndOutboxCodecHonorInvariants() {
    assertEquals(0L, NativeReconnectPolicy.backoffDelayMs(attempt = 0, afterNetworkChange = true))
    assertTrue(NativeReconnectPolicy.backoffDelayMs(attempt = 1, afterNetworkChange = false, jitter = 0.0) == 1000L)
    assertEquals(600L, NativeReconnectPolicy.relayDelayMs(directKnown = true, lastWinner = NativePathKind.DIRECT))
    assertEquals(250L, NativeReconnectPolicy.relayDelayMs(directKnown = true, lastWinner = null))
    assertEquals(
      0L,
      NativeReconnectPolicy.effectiveRelayDelayMs(
        mode = NativeConnectionMode.RELAY_PREFERRED,
        recovering = false,
        manualRetry = false,
        onLocalNetwork = true,
        directKnown = true,
        lastWinner = NativePathKind.DIRECT,
      ),
    )

    val rec = PendingWriteRecord(
      requestId = "req-12345678",
      kind = "prompt",
      method = "POST",
      path = "/link/api/tasks/s1/prompt",
      sessionId = "s1",
      description = "结果待确认",
      promptPreview = "不能进未加密元数据索引的正文",
    )
    val indexDecoded = OutboxCodec.decodePendingIndex(OutboxCodec.encodePendingIndex(listOf(rec))).single()
    assertEquals("req-12345678", indexDecoded.requestId)
    assertEquals(null, indexDecoded.promptPreview)

    val detailDelivered = buildJsonObject {
      put("messages", buildJsonArray {
        add(buildJsonObject {
          put("id", "m1")
          put("role", "user")
          put("requestId", "req-12345678")
          put("text", "不能进未加密元数据索引的正文")
        })
      })
    }
    assertTrue(OutboxCodec.wasDeliveredOnHost(rec, detailDelivered))
    assertNotNull(EventCursorCodec.decode(EventCursorCodec.encode(listOf(AppliedSseCursor("s1", "inst1", 42L, 9L))))["s1"])
    assertFalse(NativeConnectionMode.RELAY_ONLY.effective(hasRelay = false) == NativeConnectionMode.RELAY_ONLY)
    assertNotEquals(
      PhoneConnectionBannerState.RECONNECTING,
      PhoneReconnectPresentation.bannerState(
        connected = false,
        offline = false,
        restoring = true,
        reconnectingVisible = false,
        hasHostNotice = false,
        hasSelectedHost = true,
        retryInitiated = false,
        connectingVisible = false,
      ),
    )

    val directiveBlocks = MarkdownParser.parseFull(
      """
      已核实网页附件入口。
      ::browser-complete{title="Checked browser attachment access"}
      ```markdown
      ::browser-complete{title="Keep in fence"}
      ```
      详见 :codex-file-citation[App.tsx]{path="apps/web/src/App.tsx" line=12} 与 :codex-followup[验证截图]{prompt="Check"}。
      """.trimIndent(),
    )
    assertTrue(directiveBlocks.any { it is MarkdownBlock.Quote && it.text == "Checked browser attachment access" })
    assertTrue(directiveBlocks.any { it is MarkdownBlock.CodeFence && it.code.contains("::browser-complete{title=\"Keep in fence\"}") })
    val inlineRuns = RichMarkdownEngine.parseInline(
      "详见 :codex-file-citation[App.tsx]{path=\"apps/web/src/App.tsx\" line=12} 与 `:codex-followup[raw]{prompt=\"x\"}` 与 :codex-followup[验证截图]{prompt=\"Check\"}。",
    )
    assertTrue(inlineRuns.any { it is InlineRun.Code && it.text == "App.tsx" && it.fileCandidate == "apps/web/src/App.tsx" })
    assertTrue(inlineRuns.any { it is InlineRun.Code && it.text == ":codex-followup[raw]{prompt=\"x\"}" })
    assertTrue(inlineRuns.any { it is InlineRun.Plain && it.text.contains("验证截图") })
  }
}
