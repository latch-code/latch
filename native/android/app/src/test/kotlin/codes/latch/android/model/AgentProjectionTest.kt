package codes.latch.android.model

import codes.latch.core.PersonalAgentChats
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentProjectionTest {
  private val id = "agt_00000000-0000-0000-0000-000000000001"
  private val access = ProjectAccess("host", "device", "process", true, true, true, true, "standard", false, false)
  private fun read(text: String) = Json.parseToJsonElement(text).jsonObject
  private val snapshot = read("""{
    "device":{"status":"active","dataScope":"all","scopes":["view","run"]},
    "catalog":{"features":{"singleAgentChat":true}},
    "customAgents":[{"id":"$id","name":"Pat","harnessId":"standard","available":true,"sessionId":"history"}],
    "generalAgent":{"id":"general","name":"General","harnessId":"standard","available":true},
    "tasks":[{"id":"main","agent":{"customAgentId":"$id"}},{"id":"history","agent":{"customAgentId":"$id"}},{"id":"general-main","generalChat":true}],
    "agentChats":{"$id":{"state":"ready","sessionId":"main"},"general":{"state":"ready","sessionId":"general-main"}},
    "handoffs":[
      {"agentDispatched":true,"sourceSessionId":"main","targetSessionId":"code","status":"started"},
      {"agentDispatched":true,"sourceSessionId":"main","targetSessionId":"code","status":"returned"},
      {"agentDispatched":true,"sourceSessionId":"main","targetSessionId":"hidden","status":"started"},
      {"agentDispatched":true,"sourceSessionId":"main","targetSessionId":"removed","status":"withdrawn"},
      {"agentDispatched":true,"sourceSessionId":"main","targetSessionId":"gone","status":"closed"},
      {"agentDispatched":true,"sourceSessionId":"history","targetSessionId":"old","status":"started"},
      {"sourceSessionId":"main","targetSessionId":"person","status":"started"}
    ]
  }""")
  private val code = SessionSummaryItem("code", "Task", "running", "standard", "Project", updatedAt = "now",
    pinned = false, archived = false, waitKind = null, pendingQuestions = 0, evidenceProject = "test")
  private val sessions = listOf(code, code.copy(id = "history", customAgentId = id, evidenceProject = null),
    code.copy(id = "hidden", evidenceProject = null), code.copy(id = "removed"), code.copy(id = "old"),
    code.copy(id = "person"), code.copy(id = "gone"), code.copy(id = "archived", archived = true))
  private fun roster(view: JsonObject = snapshot) = AgentProjection.read(view, access, sessions, true).agents

  @Test fun usesOnlyTheCurrentChatAndLiveVisibleDispatches() {
    val agents = roster()
    assertEquals("general-main", agents.first().chatSessionId)
    val pat = agents.single { it.id == id }
    assertEquals("main", pat.chatSessionId)
    assertEquals(setOf("code"), pat.dispatched)
    assertEquals(1, pat.activeCodeSessions)
    assertTrue(AgentProjection.read(snapshot, access.copy(full = false), sessions, true).agents.isEmpty())
    val uncertain = roster(JsonObject(snapshot - "agentChats")).single { it.id == id }
    assertEquals(PersonalAgentChats.Phase.UNCONFIRMED, uncertain.phase)
    assertNull(uncertain.chatSessionId)
    assertTrue(uncertain.dispatched.isEmpty())
    val malformed = JsonObject(snapshot + ("agentChats" to JsonPrimitive("invalid")))
    assertNull(roster(malformed).first().chatSessionId)
  }

  @Test fun refreshesOnlyTheOwnerWhoseSuggestionsChangedOnAnotherDevice() {
    fun withSuggestions(count: Int, at: String) = roster(JsonObject(snapshot + ("agentProposals" to
      read("""{"$id":{"pending":0,"suggestions":$count,"at":"$at"}}"""))))
    val first = withSuggestions(1, "now")
    val replaced = withSuggestions(1, "later")
    val cleared = withSuggestions(0, "later")
    assertEquals(first.first().profileVersion, cleared.first().profileVersion)
    assertFalse(first.last().profileVersion == replaced.last().profileVersion)
    assertFalse(replaced.last().profileVersion == cleared.last().profileVersion)
  }

  @Test fun isolatesHomeAndOnlyPresentsMemoryActionsForMemories() {
    val agent = roster().single { it.id == id }
    val profile = read("""{"agent":{"id":"$id","instructions":"Review"},"memories":[
      {"id":"one","content":"a","source":{"external":true}},
      {"id":"two","content":"b","source":{"origin":"agent","automatic":true}},
      {"id":"three","content":"c","source":{"origin":"user","automatic":true}}]}""")
    val suggestions = read("""{"proposals":[{"id":"a","state":"pending","content":"memo","external":true},
      {"id":"b","state":"saved"},{"id":"c","kind":"schedule","state":"pending"},{"id":"d","kind":"skill","state":"pending"}]}""")
    val batches = read("""{"batches":[{"id":"batch","revision":4,"sourceAgentId":"$id","sourceSessionId":"main","items":[
      {"id":"one","name":"one","status":"running","kind":"code","targetSessionId":"code"},
      {"id":"two","name":"two","status":"queued","kind":"code","targetSessionId":"hidden"},
      {"id":"three","name":"three","status":"returned","kind":"consult","targetSessionId":"code"},
      {"id":"four","name":"four","status":"completed","kind":"code","targetSessionId":"archived"}]},
      {"id":"old","revision":1,"sourceAgentId":"$id","sourceSessionId":"history","items":[{"id":"x","status":"running"}]}]}""")
    assertNull(AgentProfile.read(agent.copy(id = "another"), profile, suggestions, batches, sessions, true))
    val data = requireNotNull(AgentProfile.read(agent, profile, suggestions, batches, sessions, true))
    assertEquals("Review", data.instructions)
    assertTrue(data.memories.first().externalSource)
    assertEquals(listOf("two"), data.memories.filter { it.inferred }.map { it.id })
    assertTrue(data.proposals.single().external)
    assertEquals("memo", data.proposals.single().text)
    val batch = data.batches.single()
    assertEquals(4L, batch.revision)
    assertEquals(2, batch.completedCount)
    assertEquals(listOf("code"), batch.tasks.mapNotNull { it.sessionId })
  }

  @Test fun retriesOnlyTheOriginalPromptAndUploadsWithoutClearingLaterEdits() {
    val captured = codes.latch.core.SessionSend.capture("s", false, true, false, false, listOf("sent"))
    val record = captured.pending("original", "pending")
    val send = requireNotNull(codes.latch.core.SessionSend.restore(record))
    assertEquals(captured, send)
    assertNull(codes.latch.core.SessionSend.restore(record.metadataIndexCopy()))
    assertNull(codes.latch.core.SessionSend.restore(record.copy(kind = "card-prompt")))
    assertNull(codes.latch.core.SessionSend.restore(record.copy(sessionId = "another")))
    assertTrue(send.confirms(read("""{"queued":{"id":"queued"}}""")))
    assertFalse(send.confirms(read("""{"accepted":true,"requestId":"unrelated"}""")))
    val file = ComposerAttachmentItem("a", "file", "file", "1", uploadedAttachmentId = "sent")
    val latest = file.copy(localId = "b", uploadedAttachmentId = "other")
    val state = LatchUiState(drafts = mapOf("s" to "next"), composerAttachments = mapOf("s" to listOf(file, latest)))
    val delivered = state.afterSessionSend(send, "original")
    assertEquals(state.drafts, delivered.drafts)
    assertEquals(listOf(latest), delivered.composerAttachments["s"])
    val later = codes.latch.core.SessionSend.capture("s", true, true, false, false, emptyList(), "2027-01-01T14:31:00Z")
    assertEquals("The time is part of the original request", later, codes.latch.core.SessionSend.restore(later.pending("go on", "pending")))
    assertNull(codes.latch.core.SessionSend.restore(later.copy(queue = false).pending("go on", "pending")))
    val card = codes.latch.core.SessionSend.capture("s", true, false, false, false, listOf("sent"))
    assertTrue(card.attachments.isEmpty())
    assertEquals(state, state.afterSessionSend(card, "next"))
    assertFalse(codes.latch.core.OutboxCodec.wasDeliveredOnHost(record, read("""{"messages":[{"role":"user","requestId":"other","text":"original"}]}""")))
  }

  @Test fun doesNotSendOrClobberDraftsWhenTheOtherDeviceStartsFirst() {
    val ready = roster().single { it.id == id }
    val pending = ready.copy(phase = PersonalAgentChats.Phase.EMPTY, chatSessionId = null)
    val key = "agent_$id"
    val state = LatchUiState(activeHostId = "host", connectionState = "direct", projectAccess = access, contentWindowOpen = true,
      personalAgents = listOf(pending), drafts = mapOf(key to "Local", "code" to "Other"))
    assertTrue(state.canEditAgent())
    assertFalse(state.copy(privacyCurtainVisible = true).canEditAgent())
    assertFalse(state.copy(contentWindowOpen = false).canEditAgent())
    assertFalse(state.copy(activeHostId = "elsewhere").canEditAgent())
    assertFalse(state.copy(agentRequest = "first").canEditAgent())
    assertFalse(state.copy(projectAccess = access.copy(full = false)).canEditAgent())
    assertEquals(mapOf("main" to "Local", "code" to "Other"), agentDrafts(state, listOf(ready), true))
    val occupied = state.copy(drafts = state.drafts + ("main" to "Existing"))
    assertEquals(occupied.drafts, agentDrafts(occupied, listOf(ready), true))
    assertEquals(state.drafts, agentDrafts(state.copy(agentRequest = "sending"), listOf(ready), true))
    assertEquals(mapOf("code" to "Other"), agentDrafts(occupied.copy(personalAgents = listOf(ready)), emptyList(), false))
  }

  @Test fun purgesRetainedBackgroundPrivateDraftsOnScopeLossOrAgentRemovalWhilePreservingActiveOnes() {
    val ready = roster().single { it.id == id }
    val key = "agent_$id"
    val backgrounded = LatchUiState(
      activeHostId = "host",
      connectionState = "direct",
      projectAccess = null,
      contentWindowOpen = false,
      privacyCurtainVisible = true,
      personalAgents = emptyList(),
      retainedPrivateDraftIds = setOf("main", "deleted-chat"),
      drafts = mapOf("main" to "Secret chat draft", "deleted-chat" to "Removed agent draft", key to "Unsent first", "code" to "Code draft"),
    )
    // Returning with `same = true` keeps `main` (still active), drops `deleted-chat` (agent gone), and keeps `code`.
    assertEquals(
      mapOf("main" to "Secret chat draft", key to "Unsent first", "code" to "Code draft"),
      agentDrafts(backgrounded, listOf(ready), true),
    )
    // Returning after scope downgrade (`same = false`) purges every `agent_*` and `retainedPrivateDraftIds` entry.
    assertEquals(
      mapOf("code" to "Code draft"),
      agentDrafts(backgrounded, emptyList(), false),
    )
  }
}
