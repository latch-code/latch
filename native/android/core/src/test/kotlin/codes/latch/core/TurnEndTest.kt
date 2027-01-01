package codes.latch.core

import codes.latch.core.TurnEnd.Can
import codes.latch.core.TurnEnd.Step
import codes.latch.core.TurnEnd.Way
import java.time.Instant
import java.time.ZoneOffset
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TurnEndTest {
  private val now = Instant.parse("2027-01-01T11:26:00Z").toEpochMilli()
  private val asked = """{"id":"u1","role":"user","text":"Fix the build"}"""
  private val reply = """{"id":"a1","role":"assistant","text":"I looked at"}"""
  private val sends = Can(send = true)
  private val all = Can(send = true, choose = true, fork = true, later = true)

  private fun tool(id: String, kind: String?, state: String, more: String = "", output: String = "ok") =
    """{"id":"$id","role":"tool","state":"$state","text":"","startedAt":"2027-01-01T11:00:00Z"$more,
       "tool":{${if (kind == null) "" else """"kind":"$kind","""}"output":"$output"}}"""

  private fun failed(code: String? = null, more: String = "") =
    """{"id":"s1","role":"system","state":"failed","text":"It failed"${if (code == null) "" else ""","errorCode":"$code""""}$more}"""

  private fun end(vararg messages: String, summary: String = """"status":"failed""""): TurnEnd? {
    val detail = Json.parseToJsonElement("""{"summary":{$summary},"messages":[${messages.joinToString(",")}]}""").jsonObject
    return TurnEnd.read(detail, detail["messages"]!!.jsonArray.map { it as JsonObject })
  }

  private fun steps(end: TurnEnd?, can: Can = sends) = end!!.ways(can, now).map { it.step }

  @Test
  fun goesOnOnlyWhereTheTurnGotSomewhere() {
    assertEquals(listOf(Step.RETRY), steps(end(asked, failed())))
    assertEquals(listOf(Step.PICK_UP, Step.RETRY), steps(end(asked, reply, failed())))
    assertEquals(listOf(Step.PICK_UP, Step.RETRY), steps(end(asked, tool("t1", "read", "completed"), failed("service-busy"))))
    assertEquals(listOf(Step.RETRY), steps(end(asked, """{"id":"a1","role":"assistant","text":" \n"}""", failed())))
    assertNull("The person stopped it", end(asked, reply, summary = """"status":"cancelled""""))
    assertTrue(end(asked, reply, summary = """"status":"interrupted"""")!!.interrupted)
  }

  @Test
  fun offersNothingWhereNothingCanBeSent() {
    assertTrue(end(asked, reply, failed())!!.ways(Can(send = false), now).isEmpty())
    val own = """{"id":"o1","role":"system","text":"","ownTurn":{"cause":"timer"}}"""
    assertTrue("Nobody wrote what opened it", end(own, reply, failed())!!.ways(sends, now).isEmpty())
    for (status in listOf("running", "waiting-approval")) assertNull(end(asked, reply, failed(), summary = """"status":"$status""""))
    assertNull("A plain answer", end(asked, reply, summary = """"status":"idle","runOutcome":"completed""""))
    assertNull("Its beginning is not at hand", end(reply, failed()))
    for (code in listOf("workspace-changed", "session-read-only", "agent-deleted")) assertTrue(code, end(asked, reply, failed(code))!!.ways(all, now).isEmpty())
  }

  @Test
  fun theEndOfTheRunSaysWhatIsOffered() {
    fun run(reason: String, more: String = "") = end(asked, reply, summary = """"status":"idle","runEnd":{"reason":"$reason","at":"x"$more}$board""")
    for (reason in listOf("process-exited", "host-stopped")) {
      assertEquals(reason, listOf(Step.PICK_UP, Step.RETRY), steps(run(reason)))
      assertEquals(reason, listOf(Step.PICK_UP, Step.RETRY, Step.NEW_SESSION), steps(run(reason), all))
    }
    assertEquals("Codex 已退出 · 这一轮没有完成", run("process-exited")!!.run!!.words("Codex", true))
    assertEquals(listOf(Step.RETRY), steps(run("login-required"), all))
    assertEquals("Codex 还没登录 · 登录后重试", run("login-required")!!.run!!.words("Codex", true))

    val unknown = ""","unknownResultCount":2"""
    assertTrue("Nothing is left to do over after a clean forced stop", steps(run("forced-stop")).isEmpty())
    board = ""","board":{"group":"attention","reason":"unknown"}"""
    assertTrue(steps(run("forced-stop", unknown)).isEmpty())
    assertEquals("已强制停止 · 这 2 条命令结果未知，请核对", run("forced-stop", unknown)!!.run!!.words("Codex", true))
    board = ""","board":{"group":"done","reason":"done"}"""
    assertEquals(listOf(Step.PICK_UP, Step.RETRY), steps(run("forced-stop", unknown)))
    assertEquals("Force stopped · 2 commands with unknown outcomes · Reviewed", run("forced-stop", unknown)!!.run!!.words("Codex", false))
    assertEquals("Codex 结束了这一轮 · 这 1 条命令结果未知 · 已核对", run("turn-ended", ""","unknownResults":[{}]""")!!.run!!.words("Codex", true))
    assertNull(run("turn-ended")?.run)
  }
  private var board = ""

  @Test
  fun aUsedUpLimitCanBeChangedWaitedForOrTriedAgain() {
    fun limited(vararg before: String, at: String? = "2027-01-01T14:31:00Z") =
      end(*before, failed("usage-limited", if (at == null) "" else ""","resetsAt":"$at""""))!!
    val at = Instant.parse("2027-01-01T14:31:00Z").toEpochMilli()
    val some = limited(asked, reply)
    assertEquals(listOf(Way(Step.CHOOSE), Way(Step.PICK_UP, at), Way(Step.PICK_UP)), some.ways(all, now))
    assertEquals(listOf(Way(Step.CHOOSE), Way(Step.RETRY, at), Way(Step.RETRY)), limited(asked).ways(all, now))
    assertEquals("Where nothing can be chosen both ways stay", listOf(Step.PICK_UP, Step.RETRY), steps(some))
    assertEquals(listOf(Step.CHOOSE, Step.PICK_UP), steps(some, all.copy(later = false)))
    assertEquals("The limit has ended", listOf(Way(Step.CHOOSE), Way(Step.PICK_UP)), some.ways(all, at))
    assertEquals(listOf(Step.CHOOSE, Step.PICK_UP), steps(limited(asked, reply, at = null), all))
    assertEquals(listOf(Step.CHOOSE, Step.PICK_UP), steps(limited(asked, reply, at = "soon"), all))

    fun label(way: Way, zh: Boolean) = some.label(way, now, zh, ZoneOffset.UTC)
    assertEquals("14:31 继续", label(Way(Step.PICK_UP, at), true))
    assertEquals("14:31 重试", label(Way(Step.RETRY, at), true))
    assertEquals("Continue at 14:31", label(Way(Step.PICK_UP, at), false))
    assertEquals("换个模型", label(Way(Step.CHOOSE), true))
  }

  @Test
  fun aFullConversationGoesOnInANewOne() {
    for (code in listOf("context-full", "harness-session-lost", "permission-drift", "project-config-changed", "l3-confirmation-missing")) {
      assertEquals(code, listOf(Step.NEW_SESSION), steps(end(asked, reply, failed(code)), all))
      assertEquals(code, listOf(Step.PICK_UP, Step.RETRY), steps(end(asked, reply, failed(code))))
    }
    assertEquals("s1", end(asked, reply, failed("context-full"))!!.upTo)
    assertEquals(listOf(Step.GO_ON), steps(end(asked, reply, failed("model-incomplete")), all))
    for (code in listOf("model-unavailable", "agent-start-failed", "http-401", "native-session-rejected"))
      assertEquals(code, listOf(Step.RETRY), steps(end(asked, failed(code)), all))
  }

  @Test
  fun sendsThePersonsOwnWordsAgain() {
    fun words(message: String) = end(message, failed())!!.prompt(Step.RETRY, true)
    assertEquals("Fix the build", words(asked))
    assertEquals("Fix it", words("""{"id":"u","role":"user","text":"[Latch] Undone: a.kt\n\nFix it"}"""))
    val carried = "\"text\":\"Earlier talk😀Fix it\""
    assertEquals("Fix it", words("""{"id":"u","role":"user",$carried,"nativeFork":true,"forkContext":{"prefixLength":14}}"""))
    assertEquals("The Harness may not have it yet", "Earlier talk😀Fix it", words("""{"id":"u","role":"user",$carried,"forkContext":{"prefixLength":14}}"""))
    assertEquals("Earlier talk😀Fix it", words("""{"id":"u","role":"user",$carried,"nativeFork":true,"forkContext":{"prefixLength":14,"moved":true}}"""))
    assertEquals("Fix it", words("""{"id":"u","role":"user",$carried,"importContext":{"prefixLength":14}}"""))
    assertTrue("Only attachments", steps(end("""{"id":"u","role":"user","text":""}""", failed())).isEmpty())
    val added = """{"id":"u2","role":"user","steered":true,"text":"And the tests"}"""
    assertEquals("Fix the build", end(asked, reply, added, failed())!!.prompt(Step.RETRY, true))
  }

  @Test
  fun warnsOfWhatMayRunTwice() {
    fun warning(vararg tools: String, zh: Boolean = true) = end(asked, *tools, failed())!!.effects.warning(zh)
    assertNull(warning(tool("t1", "read", "completed"), tool("t2", "search", "failed"), tool("t3", "execute", "queued")))
    assertEquals(
      "上一次已经执行了 3 个操作：修改 1 个文件、运行 1 条命令、调用 1 次其他工具。上一次有 2 个操作结果未知，可能已经执行。重新发送后，Harness 可能再次执行它们。",
      warning(
        tool("t1", "edit", "completed"), tool("t2", "execute", "failed"), tool("t3", null, "cancelled"),
        tool("t4", "execute", "running"), tool("t5", "execute", "cancelled", output = "TOOL_OUTCOME_UNKNOWN: killed"),
        tool("t6", "execute", "cancelled", output = "TOOL_NOT_STARTED: later"),
      ),
    )
    assertEquals(
      "Last time, 1 action ran: Ran 1 command. The Harness may run them again if you resend.",
      warning(tool("t1", "execute", "completed"), zh = false),
    )
    val refused = """{"id":"t1","role":"tool","state":"failed","text":"","tool":{"kind":"execute","decision":{"outcome":"rejected"}}}"""
    val blocked = """{"id":"t1","role":"tool","state":"failed","text":"","tool":{"kind":"execute","blocked":{"by":"harness"}}}"""
    val old = """{"id":"t1","role":"tool","state":"failed","text":"APPROVAL_REJECTED: no","tool":{"kind":"execute"}}"""
    for (row in listOf(refused, blocked, old)) assertNull(row, warning(row))
    assertEquals("It ran although it was refused", 1, end(asked, refused.replace("\"text\"", "\"startedAt\":\"x\",\"text\""), failed())!!.effects.commands)
  }

  @Test
  fun aFailureStandsApartFromWhatTheAgentWrote() {
    fun turn(vararg rows: String) =
      TranscriptTurnProjector.projectMessages(Json.parseToJsonElement("[${rows.joinToString(",")}]").jsonArray.map { it as JsonObject }).single()
    val limited = turn(asked, reply, failed("usage-limited", ""","resetsAt":"2027-01-01T14:31:00Z""""))
    assertEquals("I looked at", limited.assistantText)
    assertEquals(listOf(FailureNote("It failed", Instant.parse("2027-01-01T14:31:00Z").toEpochMilli())), limited.failures)
    assertEquals("failed", limited.outcome)
    assertEquals("A tool that failed is no failed turn", "completed", turn(asked, tool("t1", "execute", "failed"), reply).outcome)
    assertEquals("stopped", turn(asked, reply.replace("\"text\"", "\"state\":\"cancelled\",\"text\"")).outcome)
    assertEquals("interrupted", turn(asked, reply.replace("\"text\"", "\"interrupted\":true,\"state\":\"cancelled\",\"text\"")).outcome)
  }

  @Test
  fun aNewSessionTakesTheConversationAlong() {
    fun start(fork: String) = Json.parseToJsonElement("""{"requestId":"0f0f0f0f-0000-4000-8000-000000000001","prompt":"Go on","mode":"agent",
      "harnessId":"codex","workspaceId":"latch","forkOf":$fork}""").jsonObject
    val record = ProjectRequests.start("latch", null, start("""{"taskId":"s1","upToMessageId":"m9"}"""), "Start")
    assertEquals(start("""{"taskId":"s1","upToMessageId":"m9"}"""), ProjectRequests.payload(record))
    for (fork in listOf("null", "{}", """{"taskId":"s1"}""", """{"taskId":"s1","upToMessageId":"m9","moved":true}"""))
      assertNull(fork, ProjectRequests.payload(record.copy(bodyJson = start(fork).toString())))
  }

  @Test
  fun saysWhenALimitEnds() {
    fun left(at: String, zh: Boolean = true) = LimitTime.left(Instant.parse(at).toEpochMilli(), now, zh)
    assertEquals("3 小时 5 分钟后重置", left("2027-01-01T14:31:30Z"))
    assertEquals("3 小时后重置", left("2027-01-01T14:26:00Z"))
    assertEquals("5 天 23 小时后重置", left("2027-01-07T10:59:00Z"))
    assertEquals("5 天后重置", left("2027-01-06T11:56:00Z"))
    assertEquals("1 分钟后重置", left("2027-01-01T11:27:59Z"))
    assertEquals("即将重置", left("2027-01-01T11:26:59Z"))
    assertEquals("Resets in 1 day 2 hours", left("2027-01-02T13:26:00Z", zh = false))
    fun clock(at: String, zh: Boolean = true) = LimitTime.clock(Instant.parse(at).toEpochMilli(), now, zh, ZoneOffset.UTC)
    assertEquals(listOf("14:31", "明天 03:00", "1月6日 09:00"), listOf("2027-01-01T14:31:00Z", "2027-01-02T03:00:00Z", "2027-01-06T09:00:00Z").map { clock(it) })
    assertEquals(listOf("at 14:31", "tomorrow 03:00", "on Jan 6 at 09:00"), listOf("2027-01-01T14:31:00Z", "2027-01-02T03:00:00Z", "2027-01-06T09:00:00Z").map { clock(it, zh = false) })
    assertEquals("14:31 发送", LimitTime.sends(Instant.parse("2027-01-01T14:31:00Z").toEpochMilli(), now, true, ZoneOffset.UTC))
  }
}
