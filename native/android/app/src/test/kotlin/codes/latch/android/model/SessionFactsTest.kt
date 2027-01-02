package codes.latch.android.model

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import codes.latch.android.ui.ComposerText
import codes.latch.android.ui.asyncQuestionDraft
import codes.latch.core.PromptTemplate
import codes.latch.core.QuestionLimits
import codes.latch.core.OutboxCodec
import codes.latch.core.PendingControlRecord
import codes.latch.core.SessionCommand
import codes.latch.core.SessionSend
import codes.latch.core.TurnEnd
import codes.latch.core.SlashAction
import codes.latch.core.SlashDecision
import codes.latch.core.SlashMenus
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionFactsTest {
  private fun session(harness: String, project: String? = "latch") = SessionSummaryItem(
    "main", "Task", "idle", harness, "Project", workspaceId = project, updatedAt = "now",
    pinned = false, archived = false, waitKind = null, pendingQuestions = 0,
  )
  private val catalog = Json.parseToJsonElement("""[
    {"id":"standard","capabilities":{"permission":{"enforcement":"latch"}}},
    {"id":"codex","capabilities":{"permission":{"enforcement":"native"}},"extensionSupport":{"reports":["commands","mcp"]}},
    {"id":"plain","capabilities":{"permission":{"enforcement":"native"}},"extensionSupport":{"reports":["mcp"]}},
    {"id":"older","capabilities":{}},
    {"name":"no id"}
  ]""").jsonArray
  private fun state(harness: String, facts: SessionFacts? = SessionFacts(clearContext = true), project: String? = "latch") = LatchUiState(
    sessions = listOf(session(harness, project)), selectedSessionId = "main",
    slashHarnesses = SlashHarnesses.read(catalog), sessionFacts = facts,
  )
  private fun LatchUiState.press(draft: String, running: Boolean = false) = SlashMenus.decide(draft, slashContext(running), isZh = true)

  @Test fun readsWhatTheHarnessOffersAndKeepsNoListApartFromAnEmptyOne() {
    fun read(text: String) = SessionFacts.read(Json.parseToJsonElement(text).jsonObject, emptyList())
    assertEquals(SessionFacts(), read("{}"))
    assertEquals(emptyList<SessionCommand>(), read("""{"commands":[]}""").commands)
    val live = read("""{"commands":[{"name":"review"}],"goal":{"objective":"Ship","status":"active"},"clearContext":true,"contextCleared":"yes"}""")
    assertEquals(listOf("review"), live.commands?.map { it.name })
    assertEquals("Ship", live.goal?.objective)
    assertTrue(live.clearContext)
    assertFalse(live.contextCleared)
  }

  @Test fun aLateCommandListBelongsOnlyToTheDraftThatAskedForIt() {
    val access = ProjectAccess("host", "device", "instance", true, true, true, true, "codex", false, false)
    val harnesses = SlashHarnesses.read(Json.parseToJsonElement("""[
      {"id":"codex","status":"ready","commandCatalogue":{"generation":"g1"}},
      {"id":"pi","status":"ready","commandCatalogue":{"generation":"g2"}},
      {"id":"other","status":"unavailable","commandCatalogue":{"generation":"g3"}}]""").jsonArray)
    val session = session("codex", "one").copy(commandsVersion = "v1")
    val open = state("codex").copy(activeHostId = "host", projectAccess = access, contentWindowOpen = true, connectionState = "direct",
      privacyCurtainVisible = false, availableProjects = listOf("one" to "One", "two" to "Two"),
      slashHarnesses = harnesses, sessions = listOf(session))
    fun LatchUiState.target() = commandTarget("codex", "one", false)
    val asked = requireNotNull(open.target())
    assertEquals(asked, open.copy(sessions = listOf(session.copy(title = "renamed"))).target())
    assertNotEquals(asked, open.commandTarget("pi","one", false))
    assertNotEquals(asked, open.commandTarget("codex","two", false))
    assertNotEquals(asked, open.commandTarget("codex","one", true))
    assertNotEquals(asked, open.copy(projectAccess = access.copy(deviceId = "second")).target())
    assertNotEquals(asked, open.copy(sessions = listOf(session.copy(commandsVersion = "v2"))).target())
    assertNotEquals(asked, open.copy(sessions = emptyList()).target())
    assertNull(open.copy(contentWindowOpen = false).target())
    assertNull(open.copy(activeHostId = "other").target())
    assertNull(open.copy(unavailableProjects = setOf("one")).target())
    assertNull(open.commandTarget("other", "one", false))
  }

  @Test fun settingsStayBoundToTheCurrentSessionDeviceAndVerificationWindow() {
    val facts = SessionFacts.read(Json.parseToJsonElement("""{"summary":{"id":"main","harnessId":"codex","level":"L3"},
      "config":[{"category":"model","id":"model","currentValue":"a","options":[{"value":"a"},{"value":"b"}]}]}""").jsonObject, emptyList())
    val access = ProjectAccess("host", "device", "instance", true, true, true, true, "codex", false, false)
    val open = state("codex", facts).copy(activeHostId = "host", projectAccess = access, contentWindowOpen = true,
      privacyCurtainVisible = false, connectionState = "direct", features = setOf("configReceipts"))
    val change = open.shownConfig()!!.choose("model", "b")!!
    assertTrue(open.offers(change))
    val reading = open.copy(projectAccess = access.copy(writable = false))
    assertEquals("a", reading.shownConfig()!!.controls.single().current)
    assertFalse(reading.offers(change))
    val saving = open.copy(configFlight = change)
    assertTrue(saving.sendingPrompt)
    assertEquals("a", saving.shownConfig()!!.controls.single().current)
    assertFalse(open.copy(projectAccess = null).offers(change))
    assertFalse(open.copy(connectionState = "offline").offers(change))
    assertFalse(open.copy(activeHostId = "other").offers(change))
    assertFalse(open.copy(sessions = listOf(session("codex").copy(archived = true))).offers(change))
    assertNull(open.copy(features = emptySet()).shownConfig())
    assertNull(open.copy(contentWindowOpen = false).shownConfig())
    assertNull(open.copy(privacyCurtainVisible = true).shownConfig())
    assertNull(open.copy(selectedSessionId = "other").shownConfig())
    assertNull(open.copy(sessions = listOf(session("standard"))).shownConfig())
  }

  @Test fun sendsAndForksOnlyWhereThisDeviceAndItsHostCan() {
    val open = state("codex")
    assertEquals(TurnEnd.Can(send = true), open.onward())
    val able = open.copy(features = setOf("fork", "sendLater"))
    assertEquals(TurnEnd.Can(send = true, fork = true, later = true), able.onward())
    assertFalse("One waits already", able.copy(queuedPrompts = listOf(QueuedPromptItem("q", "Later", sendAt = 1))).onward().later)
    assertFalse("It has no project", state("codex", project = null).copy(features = able.features).onward().fork)
    val closed = able.copy(sessions = able.sessions.map { it.copy(archived = true) }).onward()
    assertFalse(closed.send || closed.fork)
  }

  @Test fun anApprovalsOptionCarriesTheAgentsWarning() {
    fun warning(value: String) = ApprovalOptionItem.fromJson(buildJsonObject {
      put("id", "once")
      put("label", "Run it")
      put("warning", value)
    })!!.warning
    assertEquals("Deletes a\\u{202E}b", warning("  Deletes a\u202Eb "))
    assertEquals(300, warning("x".repeat(400))?.length)
    assertNull(warning("  "))
  }

  private fun running(vararg features: String) = state("codex").let { open ->
    open.copy(sessions = open.sessions.map { it.copy(status = "running", runId = "r1") }, features = features.toSet())
  }

  @Test fun aStopAndTheOneThatEndsTheRunAreTwoRequests() {
    val stop = PendingControlRecord.stop(emptyList(), "main", "r1")
    val open = running().copy(pendingControls = listOf(stop))
    assertNull(running().stoppingRun())
    assertEquals("r1", open.stoppingRun())
    assertEquals("It was stopped on another device", "r1", running().copy(sessionFacts = SessionFacts(stopping = true)).stoppingRun())
    assertNull("Another run", open.copy(sessions = open.sessions.map { it.copy(runId = "r2") }).stoppingRun())
    assertNull(open.copy(sessions = open.sessions.map { it.copy(status = "idle") }).stoppingRun())
    val now = PendingControlRecord.stop(listOf(stop), "main", "r1", force = true)
    assertTrue(now.force && now.requestId != stop.requestId)
    assertEquals("No answer yet: the same request again", now, PendingControlRecord.stop(listOf(now, stop), "main", "r1", force = true))
    assertEquals(stop, PendingControlRecord.stop(listOf(now, stop), "main", "r1"))
    assertEquals(listOf(now, stop), OutboxCodec.decodeControls(OutboxCodec.encodeControls(listOf(now, stop))))
  }

  @Test fun stopsTheRunForTheFirstMessageItCannotTake() {
    val first = QueuedPromptItem("q1", "First")
    val rows = listOf(QueuedPromptItem("q0", "Held", status = QueueStatus.PAUSED), first, QueuedPromptItem("q2", "Second"))
    val open = running("queueInterrupt").copy(queuedPrompts = rows)
    assertEquals(first, open.interrupting())
    assertNull("The run takes it as it is", open.copy(queuedPrompts = listOf(first.copy(canSteer = true), rows[2])).interrupting())
    assertNull("It waits for a time", open.copy(queuedPrompts = listOf(first.copy(sendAt = 1))).interrupting())
    assertNull(open.copy(features = emptySet()).interrupting())
    assertNull(open.copy(sessions = open.sessions.map { it.copy(status = "idle") }).interrupting())
    val stopping = open.copy(pendingControls = listOf(PendingControlRecord.stop(emptyList(), "main", "r1")))
    assertNull("It stops already", stopping.interrupting())
    assertEquals("Its own request stops the run", first, stopping.copy(interruptedBy = "q1").interrupting())
  }

  @Test fun startsOnlyAnExternalHarnessAtRestWhileThePersonWrites() {
    val open = state("codex").copy(features = setOf("sessionWarm"), contentWindowOpen = true)
    assertTrue(open.mayWarm())
    for (state in listOf(
      open.copy(features = emptySet()), open.copy(contentWindowOpen = false), open.copy(privacyCurtainVisible = true),
      state("standard").copy(features = open.features, contentWindowOpen = true), running("sessionWarm").copy(contentWindowOpen = true),
      open.copy(sessions = open.sessions.map { it.copy(archived = true) }),
    )) assertFalse(state.mayWarm())
  }

  @Test fun onlyTheHarnessWhosePermissionsLatchEnforcesHasItsActions() {
    val read = SlashHarnesses.read(catalog)
    assertEquals(setOf("standard"), read.builtIn)
    assertEquals(setOf("standard", "plain"), read.unlisted)
    assertEquals(SlashHarnesses(), SlashHarnesses.read(null))
    assertEquals(SlashDecision.Open(SlashAction.CLEAR, "next"), state("standard").press("/clear next"))
    // The same names typed to any other Harness are that Harness's, one missing from the catalog included.
    for (harness in listOf("codex", "plain", "older", "unknown")) for (name in listOf("/clear", "/model x", "/new", "/btw why", "/changes"))
      assertEquals("$harness $name", SlashDecision.Send, state(harness).press(name))
  }

  @Test fun anActionSaysWhyThisPageCannotOpenIt() {
    fun reason(state: LatchUiState, draft: String, running: Boolean = false) = (state.press(draft, running) as SlashDecision.Unavailable).reason
    val plain = state("standard")
    assertEquals("Android 尚未实现", reason(plain, "/model"))
    assertEquals("Android 尚未实现", reason(plain, "/btw why"))
    assertEquals("这一轮结束后可用", reason(plain, "/clear", running = true))
    assertEquals("这个 Harness 尚不支持", reason(state("standard", SessionFacts()), "/clear"))
    assertEquals("上下文已经清空", reason(state("standard", SessionFacts(clearContext = true, contextCleared = true)), "/clear"))
    // Nothing is known of the session yet, which is not the Harness's doing.
    assertEquals("请先恢复连接并解锁。", reason(state("standard", facts = null), "/clear"))
    assertEquals("这个动作在当前页面不可用", reason(state("standard", project = null), "/changes"))
    val viewing = plain.copy(projectAccess = ProjectAccess("host", "device", "process", full = true, readable = true, writable = false,
      files = true, harness = "standard", approve = false, elevated = false))
    assertEquals("这台设备只能查看", reason(viewing, "/new"))
    assertEquals(SlashDecision.Open(SlashAction.NEW, ""), plain.press("/new"))
  }

  @Test fun aMarkForTheNextMessageGoesWithTheMessageThatUsedIt() {
    val state = state("codex").copy(clearingSessions = setOf("main", "other"), drafts = mapOf("main" to "next"))
    fun send(fresh: Boolean, card: Boolean) =
      SessionSend("request", "main", card = card, queue = false, steer = false, freshContext = fresh, attachments = emptyList())
    assertEquals(setOf("other"), state.afterSessionSend(send(fresh = true, card = false), "next").clearingSessions)
    val card = state.afterSessionSend(send(fresh = true, card = true), "next")
    assertEquals(setOf("other"), card.clearingSessions)
    assertEquals("next", card.drafts["main"])
    assertEquals(state, state.afterSessionSend(send(fresh = false, card = true), "next"))
  }

  @Test fun aMarkEndsOnceTheNextMessageCannotUseIt() {
    val marked = setOf("main", "other")
    val clearable = SessionFacts(clearContext = true)
    assertEquals(marked, marked.keptFor("main", clearable, running = false))
    // A saved transcript says nothing of it, so the choice stays.
    assertEquals(marked, marked.keptFor("main", null, running = true))
    for (kept in listOf(
      marked.keptFor("main", clearable, running = true),
      marked.keptFor("main", SessionFacts(), running = false),
      marked.keptFor("main", clearable.copy(contextCleared = true), running = false),
    )) assertEquals(setOf("other"), kept)
  }

  @Test fun anAnswerOutsideTheLimitsCannotBeSent() {
    val options = listOf("a", "b", "c").map { ApprovalOptionItem(it, it) }
    val several = QuestionPromptItem("q", "Which?", true, options, input = "options", limits = QuestionLimits(minAnswers = 2, maxAnswers = 2))
    assertFalse(several.answered(listOf("a"), ""))
    assertTrue(several.answered(listOf("a", "b"), ""))
    assertFalse(several.answered(listOf("a", "b", "c"), ""))
    val mail = QuestionPromptItem("q", "Where?", false, emptyList(), optional = true, limits = QuestionLimits(format = QuestionLimits.Format.EMAIL))
    assertTrue(mail.answered(emptyList(), " "))
    assertFalse(mail.answered(emptyList(), "someone"))
    assertTrue(mail.answered(emptyList(), "someone@example.com"))
  }

  @Test fun aCardOpensWithWhatTheAgentProposes() {
    val options = listOf("a", "b").map { ApprovalOptionItem(it, it) }
    val choice = QuestionPromptItem("choice", "Which?", false, options, initialText = "words", initialOptionIds = listOf("a"))
    val note = choice.copy(id = "note", input = "note")
    val words = QuestionPromptItem("words", "Why?", false, emptyList(), initialText = "because")
    val draft = asyncQuestionDraft(listOf(QuestionCardItem("id", "main", "", listOf(choice, note, words), asyncReply = "run")))!!
    assertEquals(mapOf("choice" to listOf("a"), "note" to listOf("a")), draft.selected.toMap())
    // One answer is a choice or words. A note stands beside the choice.
    assertEquals(mapOf("note" to "words", "words" to "because"), draft.other.toMap())
  }

  @Test fun theCaretFollowsTypingAChosenCommandAndWordsFromElsewhere() {
    var draft = "/re"
    val composer = ComposerText({ draft }, { if (it.length <= 40) draft = it })
    assertEquals(3, composer.caret)
    val context = state("codex").slashContext(running = false)
    fun menu() = SlashMenus.menu(composer.text, composer.caret!!, listOf(SessionCommand("review")), listOf(
      PromptTemplate("notes", "Notes", "Sum up \$ARGUMENTS for me"),
    ), context, isZh = false)
    composer.place(SlashMenus.complete(menu()!!, menu()!!.options.first(), composer.text)!!)
    assertEquals("/review ", draft)
    assertEquals(8, composer.caret)
    composer.follow()
    assertEquals("the echo of its own words moves nothing", 8, composer.caret)

    composer.replace("先看看 /rev")
    composer.place(SlashMenus.complete(menu()!!, menu()!!.options.first(), composer.text)!!)
    assertEquals("/review 先看看 ", draft)
    assertEquals("the caret stays behind the words already written", 12, composer.caret)

    composer.replace("/notes")
    composer.place(SlashMenus.complete(menu()!!, menu()!!.options.single { it.label.startsWith("/notes") }, composer.text)!!)
    assertEquals("Sum up \$ARGUMENTS for me", draft)
    assertEquals("the blank to fill in is selected", TextRange(7, 17), composer.value.selection)
    assertNull(composer.caret)

    composer.type(TextFieldValue("Sum up it for me", TextRange(9)))
    assertEquals(9, composer.caret)
    draft = "from a card"
    composer.follow()
    assertEquals(TextFieldValue("from a card", TextRange(11)), composer.value)
    composer.type(TextFieldValue("x".repeat(41), TextRange(41)))
    assertEquals("words the draft cannot hold are not shown as typed", "from a card", composer.text)
  }
}
