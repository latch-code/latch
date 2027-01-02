package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionCommandsTest {
  private fun json(text: String): JsonElement = Json.parseToJsonElement(text)

  /** Every name that is also one of Latch's own actions, as several Harnesses have them. */
  private val reserved = SlashAction.entries.map { SessionCommand(it.key, "The Harness's own ${it.key}") }
  private val external = SlashContext(builtIn = false, projectId = "p1", harnessId = "codex", offered = SlashAction.entries.toSet())
  private val builtIn = external.copy(builtIn = true, listsCommands = false, harnessId = "standard")

  private fun menu(
    draft: String, context: SlashContext = external, commands: List<SessionCommand>? = emptyList(),
    templates: List<PromptTemplate> = emptyList(), caret: Int = draft.length, isZh: Boolean = true,
  ) = SlashMenus.menu(draft, caret, commands, templates, context, isZh)

  @Test fun aDraftCatalogueBelongsToOneOfTheTwoHostSources() {
    val body = """{"catalogue":{"source":"previous-session","commands":[{"name":"clear"}],
      "skills":[{"name":"review","invocation":"/review","scope":"user"}]}}"""
    val previous = DraftCommands.read(json(body).jsonObject)!!
    assertTrue(previous.previous)
    assertEquals(listOf("clear"), previous.commands.map { it.name })
    assertEquals(listOf("/review"), previous.skills.map { it.invocation })
    assertFalse(DraftCommands.read(json(body.replace("previous-session","harness")).jsonObject)!!.previous)
    assertNull(DraftCommands.read(json(body.replace("previous-session","unknown")).jsonObject))
    assertNull(DraftCommands.read(json("""{"catalogue":null}""").jsonObject))
  }

  @Test fun oneHiddenNameCannotRemoveTheOtherPublicSkills() {
    val report = json("""[{"name":"a\u200Bb","invocation":"/a\u200Bb"},{"name":"check","invocation":"/check"}]""")
    assertEquals(listOf("/check"), SessionSkill.list(report).map { it.invocation })
    val withPath = json("""[{"name":"hidden","invocation":"/hidden","path":"private"},{"name":"check","invocation":"/check"}]""")
    assertTrue(SessionSkill.list(withPath).isEmpty())
  }

  @Test fun skillsKeepTheirOwnSpellingAndAGivenSlashAliasIsNeverCalledUnsupported() {
    val skills = SessionSkill.list(json("""[
      {"name":"audit","invocation":"${'$'}audit","scope":"project"},
      {"name":"notes","invocation":"/skill:notes","scope":"user"},
      {"name":"compact","invocation":"/compact","scope":"temporary"}]"""))
    val commands = listOf(SessionCommand("audit"), SessionCommand("skill:notes","公开说明"),
      SessionCommand("compact", inputHint = "保留", aliases = listOf("shrink")))
    fun found(text: String) = SlashMenus.menu(text, text.length, commands, emptyList(), external, true, skills)!!
    assertEquals(listOf("/audit", "\$audit", "/skill:notes", "/compact"), found("/").options.map { it.label })
    assertEquals("公开说明", found("/公开").options.single().description)
    val inline = found("请 /aud")
    assertEquals("没有匹配的命令，文字会照常发送", found("请 /nothing").notice)
    assertEquals(listOf("/audit" to true, "\$audit" to false), inline.options.map { it.label to it.head })
    val audit = inline.options.last()
    assertEquals("项目", audit.scope)
    assertEquals("请 \$audit ", SlashMenus.complete(inline, audit, "请 /aud")?.text)
    val notes = found("请 /notes")
    assertEquals(SlashEdit("/skill:notes 请 ", 15), SlashMenus.complete(notes, notes.options.single(), "请 /notes"))
    val alias = found("/shrink").options.single()
    assertEquals(SlashOption.Kind.SKILL, alias.kind)
    assertEquals("/shrink", alias.alias)
    assertEquals("保留", alias.inputHint)
    assertEquals("/compact ", SlashMenus.complete(found("/shrink"), alias, "/shrink")?.text)
    assertEquals(1, menu("/compact", commands = listOf(SessionCommand("shorten", aliases = listOf("compact"))))!!.options.size)
    val only = SlashMenus.menu("/compact", 8, emptyList(), emptyList(), external, true, skills)!!
    assertEquals(SlashOption.Kind.SKILL, only.options.single().kind)
    assertFalse(only.options.single().unavailable)
    assertNull(SlashMenus.menu("/", 1, null, emptyList(), external, true, skills)?.notice)
    assertTrue(SessionSkill.list(json("""[{"name":"ok","invocation":"/other"}]""")).isEmpty())
    assertTrue(SessionSkill.list(json("""[{"name":"ok","invocation":"/ok","path":"private"}]""")).isEmpty())
    assertTrue(SessionSkill.list(json("""[{"name":"ok","invocation":"/ok\n/clear"}]""")).isEmpty())
  }

  @Test
  fun anotherHarnessKeepsTheNamesOfLatchsActions() {
    val listed = menu("/", commands = reserved)!!
    assertEquals(reserved.map { "/" + it.name }, listed.options.map { it.label })
    assertTrue(listed.options.all { it.kind == SlashOption.Kind.COMMAND && !it.unavailable })
    for (command in reserved) {
      val typed = menu("/" + command.name, commands = reserved)!!.options.first()
      assertEquals("/" + command.name to command.description, typed.label to typed.description)
      for (draft in listOf("/${command.name}", "/${command.name} now", "／${command.name}"))
        assertSame(draft, SlashDecision.Send, SlashMenus.decide(draft, external, isZh = true))
    }
    // Nothing of Latch's shows up where the Harness has no such command, either.
    val none = menu("/clear")!!
    assertTrue(none.options.isEmpty())
    assertEquals("没有匹配的命令，文字会照常发送", none.notice)
  }

  @Test
  fun theBuiltInHarnessHasLatchsActions() {
    val all = menu("/", builtIn, commands = reserved)!!
    assertEquals(SlashAction.entries.map { "/" + it.key }, all.options.map { it.label })
    assertTrue("A command under a reserved name could not be sent there", all.options.all { it.kind == SlashOption.Kind.ACTION })
    assertEquals(SlashDecision.Open(SlashAction.SIDE_QUESTION, "why this?"), SlashMenus.decide(" /BTW  why this? ", builtIn, isZh = true))
    assertSame(SlashDecision.Send, SlashMenus.decide("/unknown words", builtIn, isZh = true))
    assertSame(SlashDecision.Send, SlashMenus.decide("read /clear", builtIn, isZh = true))
    assertFalse(menu("/", builtIn.copy(projectId = null))!!.options.any { it.label == "/changes" })
  }

  @Test
  fun anActionSaysWhyItCannotBeUsed() {
    fun reason(context: SlashContext, draft: String = "/clear") = (SlashMenus.decide(draft, context, isZh = true) as? SlashDecision.Unavailable)?.reason
    assertNull(reason(builtIn))
    assertEquals("先核对未确认的提交", reason(builtIn.copy(pending = true, canRun = false, running = true)))
    assertEquals("这台设备只能查看", reason(builtIn.copy(canRun = false, running = true)))
    assertEquals("这一轮结束后可用", reason(builtIn.copy(running = true)))
    assertNull("A side question runs beside the turn", reason(builtIn.copy(running = true), "/btw why"))
    assertEquals("Android 尚未实现", reason(builtIn.copy(offered = emptySet(), running = true)))
    val why = mapOf(SlashAction.CLEAR to "上下文已经清空")
    assertEquals("上下文已经清空", reason(builtIn.copy(reasons = why)))
    assertEquals("这一轮结束后可用", reason(builtIn.copy(reasons = why, running = true)))

    val offered = builtIn.copy(offered = setOf(SlashAction.CLEAR, SlashAction.NEW), reasons = why)
    val options = menu("/", offered)!!.options
    assertEquals("What can be used comes first, and nothing that never can", listOf("/new", "/clear"), options.map { it.label })
    assertEquals("上下文已经清空", options.last().description)
    val named = menu("/model", offered)!!
    val model = named.options.single()
    assertTrue(model.unavailable)
    assertEquals("/model" to "Android 尚未实现", model.label to model.description)
    assertNull(SlashMenus.complete(named, model, "/model"))
    assertTrue(menu("/", external.copy(pending = true), commands = reserved)!!.options.all { it.unavailable && it.description == "先核对未确认的提交" })
  }

  @Test
  fun findsCommandsByNameOtherNameAndDescription() {
    val commands = SessionCommand.list(json("""[
      {"name":"compact","description":"Summarize the conversation","inputHint":"[focus]"},
      {"name":"goal","description":"Keep working","aliases":["objective","g"]},
      {"name":"team:deploy","description":"Ship it","scope":"project"},
      {"name":"docs","description":"Read the compact guide","scope":"elsewhere"}
    ]"""))!!
    val compact = menu("/comp", commands = commands)!!
    assertEquals(listOf("/compact", "/docs"), compact.options.map { it.label })
    assertEquals(listOf(1, 2, 3, 4), compact.options.first().matched)
    assertEquals("[focus]", compact.options.first().inputHint)
    val alias = menu("/obj", commands = commands)!!.options.single()
    assertEquals("/goal" to "/objective", alias.label to alias.alias)
    assertNull("Its own name already says it", menu("/goal", commands = commands)!!.options.first().alias)
    assertEquals("项目", menu("/deploy", commands = commands)!!.options.single().scope)
    assertEquals("Project", menu("/deploy", commands = commands, isZh = false)!!.options.single().scope)
    assertNull(menu("/docs", commands = commands)!!.options.single().scope)
  }

  @Test
  fun choosingOnlyEditsTheDraft() {
    val commands = listOf(SessionCommand("compact"))
    val menu = menu("/com", commands = commands)!!
    assertEquals(SlashEdit("/compact ", 9), SlashMenus.complete(menu, menu.options.single(), "/com"))
    assertNull("The person went on typing", SlashMenus.complete(menu, menu.options.single(), "/comp"))

    val before = menu("/com the tests", commands = commands, caret = 4)!!
    assertEquals(SlashEdit("/compact  the tests", 9), SlashMenus.complete(before, before.options.single(), "/com the tests"))
    assertNull("No menu while the caret stands in the words after it", menu("/com the tests", commands = commands))
  }

  @Test
  fun aSlashWordAfterOtherWordsListsTheSameAndEachGoesWhereItIsRead() {
    fun chosen(draft: String, name: String, commands: List<SessionCommand> = listOf(SessionCommand(name)), caret: Int = draft.length): SlashEdit? {
      val menu = menu(draft, commands = commands, caret = caret)!!
      return SlashMenus.complete(menu, menu.options.single { it.label == "/$name" }, draft)
    }
    // Read only as the first word: it goes to the start, and the caret stays where the person was writing.
    assertEquals(SlashEdit("/compact 帮我总结 ", 14), chosen("帮我总结 /comp", "compact"))
    assertEquals("One space stays between the words", SlashEdit("/x a b", 5), chosen("a /x b", "x", caret = 4))
    assertEquals(SlashEdit("/x b", 3), chosen("  /x b", "x", caret = 4))
    assertEquals("The line stays", SlashEdit("/x 第一行\n\n第三行", 7), chosen("第一行\n/x\n第三行", "x", caret = 6))
    // Carried out anywhere: it stays where it was written.
    val design = listOf(SessionCommand("frontend-design", inline = true))
    assertEquals(SlashEdit("用 /frontend-design ", 19), chosen("用 /fro", "frontend-design", design))

    val commands = listOf(SessionCommand("compact"), SessionCommand("tidy", inline = true), SessionCommand("plain"))
    val skills = listOf(SessionSkill("tidy", "/tidy", null, null), SessionSkill("plain", "/plain", null, null), SessionSkill("notes", "\$notes", null, null))
    val templates = listOf(PromptTemplate("fix", "修复", "修复它"))
    fun listed(draft: String, context: SlashContext = external) =
      SlashMenus.menu(draft, draft.length, commands, templates, context, true, skills)!!.options.map { it.label to it.head }
    val all = listOf("/compact" to true, "/tidy" to false, "/plain" to true, "\$notes" to false, "/fix · 修复" to false)
    assertEquals(all, listed("先 /"))
    assertEquals(listed("/"), listed("先 /"))
    assertEquals(all + SlashAction.entries.map { "/" + it.key to true }, listed("先 /", builtIn))
    val merged = SlashMenus.menu("先 /tid", 6, commands, templates, external, true, skills)!!
    assertEquals(SlashEdit("先 /tidy ", 8), SlashMenus.complete(merged, merged.options.single(), "先 /tid"))

    val action = menu("做什么 /bt", builtIn)!!
    val edit = SlashMenus.complete(action, action.options.single(), "做什么 /bt")!!
    assertEquals(SlashEdit("/btw 做什么 ", 9), edit)
    assertEquals(SlashDecision.Open(SlashAction.SIDE_QUESTION, "做什么"), SlashMenus.decide(edit.text, builtIn, isZh = true))

    val missing = menu("先 /compact", commands = listOf(SessionCommand("status")))!!.options.single()
    assertTrue(missing.unavailable && missing.head)
  }

  @Test
  fun promptTemplatesKeepTheirScopeAndSelectTheArgument() {
    val templates = PromptTemplate.list(json("""[
      {"id":"fix","name":"修复","content":"\n  \n修复 ${'$'}ARGUMENTS，并补上测试","scope":{"kind":"all"}},
      {"id":"1f0c5c1e-0000-4000-8000-00000000000a","name":"发布说明","content":"写发布说明","scope":{"kind":"project","id":"p1"}},
      {"id":"other","name":"别的项目","content":"x","scope":{"kind":"project","id":"p2"}},
      {"id":"agent","name":"只给 Codex","content":"y","scope":{"kind":"agent","id":"codex"}},
      {"id":"lost","name":"没有范围的","content":"z","scope":{"kind":"team","id":"t"}}
    ]"""))
    val all = menu("/", templates = templates)!!
    assertEquals(listOf("/fix · 修复", "/发布说明", "/agent · 只给 Codex"), all.options.map { it.label })
    assertEquals("修复 \$ARGUMENTS，并补上测试", all.options.first().description)
    assertFalse(menu("/", builtIn, templates = templates)!!.options.any { it.label == "/agent · 只给 Codex" })

    val draft = "先看一下 /fix"
    val inline = menu(draft, templates = templates, commands = reserved)!!
    assertEquals(listOf("/fix · 修复"), inline.options.map { it.label })
    val edit = SlashMenus.complete(inline, inline.options.single(), draft)!!
    assertEquals("\$ARGUMENTS", edit.text.substring(edit.selectionStart, edit.selectionEnd))
    assertTrue(edit.text.startsWith("先看一下 \n  \n修复 "))
    assertEquals("/发布说明", menu("/fbsm", templates = templates)!!.options.single().label)
    assertEquals("没有匹配的命令，文字会照常发送", menu("看 /nothing", templates = templates)!!.notice)
    assertEquals("当前会话没有可用的 Harness 命令", menu("看 /")!!.notice)
  }

  @Test
  fun saysWhatIsMissing() {
    assertEquals("当前会话没有可用的 Harness 命令", menu("/")!!.notice)
    assertEquals("当前连接尚未提供命令列表", menu("/", commands = null)!!.notice)
    assertEquals("发送第一条消息后，可查看 Harness 返回的命令", menu("/", external.copy(started = false), commands = null)!!.notice)
    assertEquals("当前接入方式不提供 Harness 命令", menu("/", external.copy(listsCommands = false), commands = null)!!.notice)
    // Latch's own actions are the built-in Harness's commands: nothing says that it has none.
    assertNull(menu("/", builtIn, commands = reserved)!!.notice)
    assertNull(menu("/", builtIn.copy(listsCommands = false), commands = null)!!.notice)
    assertNull(menu("/", commands = listOf(SessionCommand("compact")))!!.notice)

    val compact = menu("/compact", commands = listOf(SessionCommand("status")))!!.options.single()
    assertEquals("/compact" to "这个 Harness 尚不支持", compact.label to compact.description)
    assertTrue(compact.unavailable)
    assertTrue("Not claimed while nothing is known", menu("/compact", commands = null)!!.options.isEmpty())
  }

  @Test
  fun aListIsReadWithinItsLimits() {
    assertNull(SessionCommand.list(null))
    assertNull(SessionCommand.list(json("{}")))
    assertEquals(emptyList<SessionCommand>(), SessionCommand.list(json("[]")))
    val long = "x".repeat(101)
    val read = SessionCommand.list(json("""[
      {"name":""},{"name":"two words"},{"name":"a\u202Eb"},{"name":"tab\tname"},{"name":"$long"},{"description":"no name"},"text",
      {"name":"ok","aliases":["","$long","fine",3],"description":"Runs\u202E it"}
    ]"""))!!
    assertEquals(listOf("ok"), read.map { it.name })
    assertEquals(listOf("fine"), read.single().aliases)
    assertEquals("What misleads is written out", "Runs\\u{202E} it", menu("/", commands = read)!!.options.single().description)
    val inline = json("""[{"name":"a","inline":true},{"name":"b"},{"name":"c","inline":false},{"name":"d","inline":"true"}]""")
    assertEquals(listOf(true, false, false, false), SessionCommand.list(inline)!!.map { it.inline })
    assertEquals(500, SessionCommand.list(json((1..600).joinToString(",", "[", "]") { """{"name":"c$it"}""" }))!!.size)
    assertTrue(PromptTemplate.list(json((1..201).joinToString(",", "[", "]") { """{"id":"t$it","name":"n","content":"c","scope":{"kind":"all"}}""" })).isEmpty())
  }

  @Test
  fun aHarnesssOwnTurnOpensATurn() {
    fun row(id: String, role: String, text: String, more: String = "") = json("""{"id":"$id","role":"$role","text":"$text"$more}""").jsonObject
    val rows = listOf(
      row("u1", "user", "Run it", ""","turnId":"r1","createdAt":"2026-12-31T09:00:00Z""""),
      row("a1", "assistant", "Started"),
      row("s1", "system", "", ""","turnId":"r2","ownTurn":{"cause":"timer","after":"r1"}"""),
      row("a2", "assistant", "Checked"),
      row("s2", "system", "", ""","turnId":"r3","ownTurn":{"cause":"a-new-one"}"""),
      row("u2", "user", "Start over", ""","turnId":"r4","freshContext":true"""),
    )
    val turns = TranscriptTurnProjector.projectMessages(rows)
    assertEquals(listOf("u1", "s1", "s2", "u2"), turns.map { it.id })
    assertEquals(listOf(null, OwnTurnCause.TIMER, OwnTurnCause.OTHER, null), turns.map { it.ownTurn })
    assertEquals(listOf("r1", "r2", "r3", "r4"), turns.map { it.turnRecordId })
    assertEquals("Started", turns[0].assistantText)
    val own = turns[1]
    assertEquals("Checked", own.assistantText)
    assertEquals("Nobody wrote it", listOf(null, "", null), listOf(own.userMessageId, own.userText, own.userTimestamp))
    assertEquals(listOf(false, false, false, true), turns.map { it.freshContext })
    val again = TranscriptTurnProjector.projectMessages(rows, turns)
    turns.zip(again).forEach { (before, after) -> assertSame(before, after) }
    val changed = TranscriptTurnProjector.projectMessages(rows.dropLast(2) + row("s2", "system", "", ""","turnId":"r3","ownTurn":{"cause":"goal"}"""), turns)
    assertEquals(OwnTurnCause.GOAL, changed.last().ownTurn)
    assertNotEquals(turns[2].contentVersion, changed.last().contentVersion)
  }

  @Test
  fun aNewCommandListOrGoalIsProjected() {
    val gate = ConversationProjectionGate()
    fun detail(more: String = "") = json("""{"summary":{"id":"s1","status":"completed"},"messages":[]$more}""").jsonObject
    assertNotNull(gate.begin(detail()))
    assertNull(gate.begin(detail()))
    for (more in listOf(
      ""","commands":[{"name":"compact"}]""", ""","goal":{"objective":"Ship","status":"active"}""", ""","clearContext":true""", ""","contextCleared":true""",
      ""","background":[{"id":"b1","kind":"command","label":"pnpm dev"}]""", ""","activity":{"phase":"cancelling"}""",
    )) assertNotNull(more, gate.begin(detail(more)))
    for (more in listOf(""""runEnd":{"reason":"process-exited"}""", """"runOutcome":"failed"""", """"board":{"reason":"done"}"""))
      assertNotNull(more, gate.begin(json("""{"summary":{"id":"s1","status":"completed",$more},"messages":[]}""").jsonObject))
  }

  @Test
  fun aRefusedCommandIsExplainedInTheHostsWords() {
    val said = "/logout 会改变这台电脑上的登录，没有发送。"
    val body = json("""{"error":"command-refused","message":"$said"}""")
    assertEquals(said, NativeHostRefusal.words(NativeFailureCode.CHANGED_ELSEWHERE, "command-refused", body))
    assertNull("A code this screen acts on keeps its own words", NativeHostRefusal.words(NativeFailureCode.TERMINAL_OPEN, "terminal-open", body))
    assertNull(NativeHostRefusal.words(NativeFailureCode.CHANGED_ELSEWHERE, "stale-revision", body))
    assertNull(NativeHostRefusal.words(NativeFailureCode.REVOKED, "command-refused", body))
    assertNull(NativeHostRefusal.words(NativeFailureCode.CHANGED_ELSEWHERE, "command-refused", json("""{"error":"command-refused"}""")))
    assertNull(NativeHostRefusal.words(NativeFailureCode.CHANGED_ELSEWHERE, "command-refused", json("""{"message":"${"x".repeat(401)}"}""")))
    assertEquals("a\\u{202E}b", NativeHostRefusal.words(NativeFailureCode.CHANGED_ELSEWHERE, "queue-full", json("""{"message":"a\u202Eb"}""")))
  }

  @Test
  fun saysWhatBecameOfAMessageAndWhetherACommandIsInItsWay() {
    fun turn(opening: String, added: String) = TranscriptTurnProjector.projectMessages(listOf(
      json("""{"id":"u1","role":"user","text":"Go"$opening}"""),
      json("""{"id":"u2","role":"user","steered":true,"text":"And the tests"$added}"""),
    ).map { it.jsonObject }).single()

    val waits = turn(""","steerDelivery":"not-delivered"""", ""","steerDelivery":"pending","steerWaitsFor":"command"""")
    assertTrue(waits.undelivered)
    assertEquals("u2", waits.steeredNotes.single().takeIf { it.waitsForCommand }?.id)
    assertEquals("已提交，等待读取", waits.steeredNotes.single().words(isZh = true))
    val read = turn("", ""","steerDelivery":"consumed","steerWaitsFor":"command"""")
    assertFalse("Nothing is left to wait for", read.undelivered || read.steeredNotes.single().waitsForCommand)
  }

  @Test
  fun anOpenQuestionStandsOnlyInItsCard() {
    fun turn(state: String, text: String) = TranscriptTurnProjector.projectMessages(listOf(
      json("""{"id":"u1","role":"user","text":"Set it up"}"""),
      json("""{"id":"tool:q","role":"tool","toolName":"AskUserQuestion","state":"$state","tool":{"id":"q","title":"Ask the user","kind":"other"}}"""),
      json("""{"id":"tool:ask-1","role":"tool","toolName":"ask_user","state":"$state","text":$text,
        "tool":{"id":"ask-1","title":"Which fruit?","input":"{\"forCall\":\"q\"}"}}"""),
    ).map { it.jsonObject }).single()

    val open = turn("running", "\"\"")
    assertEquals("The Harness's own call names no question", listOf("Ask the user"), open.toolCalls.map { it.displayCommand })
    assertTrue(open.questionRecords.isEmpty() && "fruit" !in open.assistantText)
    val answered = turn("completed", """"{\"kind\":\"latch.question-result\",\"answers\":[{\"questionId\":\"q0\",\"label\":\"Which fruit?\",\"choices\":[\"Apple\"]}]}"""")
    assertEquals(listOf("Apple"), answered.questionRecords.single().rows.map { it.answer })
  }

  @Test
  fun aRefusalIsSaidInTheLanguageOfTheScreen() {
    assertEquals("它已经结束，或者不能单独停止。", NativeHostRefusal.spoken("background-not-stoppable", isZh = true))
    assertEquals("It has already ended, or cannot be stopped by itself.", NativeHostRefusal.spoken("background-not-stoppable", isZh = false))
    assertEquals("这一轮没有正常结束，这条消息没有发出。请核对后再发送。", NativeHostRefusal.spoken("queue-run-unsettled", isZh = true))
    assertNull(NativeHostRefusal.spoken("queue-full", isZh = true))
    assertNull(NativeHostRefusal.spoken(null, isZh = true))
  }
}
