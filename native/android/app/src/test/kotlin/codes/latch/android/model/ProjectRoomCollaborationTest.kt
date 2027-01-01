package codes.latch.android.model

import codes.latch.android.ui.roomProgress
import codes.latch.core.InlineRun
import codes.latch.core.ProjectRequests
import codes.latch.core.RichBlock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ProjectRoomCollaborationTest {
  private val roomId = "rm_" + "a".repeat(22)
  private val holdId = "rmsg_" + "h".repeat(16)

  private val cases: List<JsonObject> by lazy {
    val name = "packages/testkit/vectors/room-fold-v1.json"
    val file = listOf("../../../$name", "../../$name", name).map(::File).firstOrNull { it.isFile }
      ?: error("$name not found from ${File(".").absolutePath}")
    Json.parseToJsonElement(file.readText()).jsonObject.getValue("cases").jsonArray.map { it.jsonObject }
  }

  private fun posts(case: JsonObject) =
    ProjectRoomPage.read(buildJsonObject { put("messages", case.getValue("messages")) }).messages

  private fun posts(name: String) = posts(cases.single { it.getValue("name").jsonPrimitive.content == name })

  private fun JsonElement.strings() = jsonArray.map { it.jsonPrimitive.content }

  private fun id(short: String) = "rmsg_$short".padEnd(21, '-')

  private fun summary(rows: List<RoomRow>) = rows.map { row ->
    when (row) {
      is RoomRow.Fold -> if (row.open) "open" else "fold"
      is RoomRow.Post -> row.post.id.removePrefix("rmsg_").trimEnd('-') + if (row.step) "|" else ""
    }
  }

  @Test
  fun foldsEverySharedCaseAsEveryOtherClientDoes() {
    assertEquals(41, cases.size)
    for (case in cases) {
      val name = case.getValue("name").jsonPrimitive.content
      val posts = posts(case)
      assertEquals(name, case.getValue("messages").jsonArray.size, posts.size)
      val folding = foldRoom(posts)
      val expected = case.getValue("folds").jsonArray.map { it.jsonObject }
      assertEquals(name, expected.map { it.getValue("round").jsonPrimitive.content }, folding.folds.map { it.round })
      assertEquals(name, expected.map { it.getValue("messages").strings() }, folding.folds.map { it.messages })
      assertEquals(name, expected.map { it.getValue("steps").jsonPrimitive.int }, folding.folds.map { it.steps })
      assertEquals(name, expected.map { it.getValue("agents").strings() }, folding.folds.map { fold -> fold.speakers.map { it.id } })
      assertEquals(name, expected.map { it.getValue("files").jsonPrimitive.int }, folding.folds.map { it.files })
      assertEquals(name, case.getValue("hidden").strings().toSet(), folding.hidden)
    }
  }

  @Test
  fun everyMessageKeepsItsPlaceAndKeyWhenItsRoundOpensAndCloses() {
    for (case in cases) {
      val posts = posts(case)
      val folding = foldRoom(posts)
      val visible = posts.filterNot { it.id in folding.hidden }.map { "p:${it.id}" }
      val folded = folding.folds.flatMap { it.messages }.toSet()
      val closed = roomRows(posts, folding, emptySet())
      val open = roomRows(posts, folding, folded)
      assertEquals(visible, open.filterIsInstance<RoomRow.Post>().map { it.key })
      assertEquals(visible.filterNot { it.removePrefix("p:") in folded }, closed.filterIsInstance<RoomRow.Post>().map { it.key })
      for (rows in listOf(closed, open)) {
        assertEquals(folding.folds.size, rows.count { it is RoomRow.Fold })
        assertEquals(rows.size, rows.map { it.key }.distinct().size)
      }
    }
  }

  @Test
  fun aFoldRowStandsWhereItsFirstMessageWasAndNotesStayBetweenOpenedSteps() {
    val posts = posts("other notes stay where they were")
    val folding = foldRoom(posts)
    assertEquals(listOf("you1", "fold", "note1", "a2"), summary(roomRows(posts, folding, emptySet())))
    assertEquals(listOf("you1", "open", "a1|", "note1", "b1|", "a2"),
      summary(roomRows(posts, folding, folding.folds.single().messages.toSet())))
    assertEquals(listOf("阿甲", "阿乙"), folding.folds.single().speakers.map { it.name })
  }

  @Test
  fun anOpenedRoundStaysOpenWhenItsQuestionLeavesThePageAndOpensNoOther() {
    val posts = posts("two rounds fold on their own")
    val first = foldRoom(posts).folds.first()
    assertEquals(id("you1"), first.round)
    val opened = first.messages.toSet()
    assertEquals(listOf("you1", "open", "a1|", "b1|", "a2", "you2", "fold", "b3"), summary(roomRows(posts, foldRoom(posts), opened)))

    val slid = posts.drop(1)
    assertEquals("head", foldRoom(slid).folds.first().round)
    assertEquals(listOf("open", "a1|", "b1|", "a2", "you2", "fold", "b3"), summary(roomRows(slid, foldRoom(slid), opened)))

    val later = posts.dropWhile { it.id != id("you2") }.drop(1)
    assertEquals("head", foldRoom(later).folds.single().round)
    assertEquals(listOf("fold", "b3"), summary(roomRows(later, foldRoom(later), opened)))
  }

  @Test
  fun theReadersLineStaysWhereItIsWhenTheRowsAroundItChange() {
    val posts = posts("two rounds fold on their own")
    val rows = roomRows(posts, foldRoom(posts), emptySet())
    assertEquals(listOf("you1", "fold", "a2", "you2", "fold", "b3"), summary(rows))
    fun key(short: String) = "p:" + id(short)

    assertNull(roomPlace(rows, listOf(key("you1") to -10, key("a1") to 90)))
    assertEquals(1 to 40, roomPlace(rows, listOf(key("a1") to 40, key("b1") to 500)))
    assertEquals("past its start, the round's row comes into sight", 1 to 0, roomPlace(rows, listOf(key("b1") to -500, key("a2") to 200)))
    assertEquals("a round's row is named anew when its question leaves the page", 2 to 90, roomPlace(rows, listOf("f:gone" to -20, key("a2") to 90)))
    assertEquals("the list itself moved down", 0 to -94, roomPlace(rows, listOf(key("you1") to -10, key("a1") to 90), 84))
    assertEquals("and back up", 2 to 174, roomPlace(rows, listOf("f:gone" to -20, key("a2") to 90), -84))
    assertEquals("a round's row stays in sight all the same", 1 to 0, roomPlace(rows, listOf(key("b1") to 40), 84))
    assertNull(roomPlace(rows, listOf(key("gone") to 0)))
    assertNull(roomPlace(rows, emptyList()))
  }

  private val access = ProjectAccess("host", "device", "process", true, true, true, true, "standard", false, false)

  @Test
  fun theHostsStandInGivesWayToTheReason() {
    fun post(text: String, error: String?, status: String = "failed") = ProjectRoomPage.read(buildJsonObject {
      putJsonArray("messages") {
        addJsonObject {
          put("id", id("a1"))
          put("text", text)
          put("status", status)
          if (error != null) put("error", error)
          putJsonObject("author") { put("kind", "agent") }
        }
      }
    }).messages.single()
    assertEquals("", post("（本轮未完成：failed）", "额度用完了。").words)
    assertEquals("（本轮未完成：failed）", post("（本轮未完成：failed）", null).words)
    assertEquals("写到一半", post("写到一半", "额度用完了。").words)
    assertEquals("（本轮未完成：cancelled）", post("（本轮未完成：cancelled）", null, "cancelled").words)
  }

  @Test
  fun repliesAreLaidOutAndYourOwnWordsStayAsTyped() {
    fun post(kind: String, text: String, status: String? = null, error: String? = null) = ProjectRoomPage.read(buildJsonObject {
      putJsonArray("messages") {
        addJsonObject {
          put("id", id("a1"))
          put("text", text)
          if (status != null) put("status", status)
          if (error != null) put("error", error)
          putJsonObject("author") { put("kind", kind) }
        }
      }
    }).messages.single()
    fun kinds(post: RoomPost) = post.blocks.map { it::class.simpleName }

    val text = "**结论**\n\n- 第一项\n\n```ts\nconst a = 1\n```"
    val reply = post("agent", text, "completed")
    assertEquals(listOf("Paragraph", "BulletList", "CodeFence"), kinds(reply))
    assertEquals(listOf(InlineRun.Bold("结论")), (reply.blocks.first() as RichBlock.Paragraph).runs)
    assertEquals("a reply that ends changes nothing on screen", post("agent", text, "running").blocks, reply.blocks)

    val mine = post("person", text)
    assertEquals(listOf("Paragraph", "CodeFence"), kinds(mine))
    assertEquals(listOf(InlineRun.Plain("**结论**\n\n- 第一项")), (mine.blocks.first() as RichBlock.Paragraph).runs)

    assertEquals("the line itself is drawn", emptyList<String>(), kinds(post("system", "已停下 **这一步**")))
    assertEquals(emptyList<String>(), kinds(post("agent", "（本轮未完成：failed）", "failed", "额度用完了。")))
    assertEquals(listOf("Paragraph", "CodeFence"), kinds(post("agent", "写到一半\n```ts\nconst a", "failed", "额度用完了。")))
  }

  @Test
  fun onlyTheCoordinatorsOwnRepliesAreLaidOut() {
    fun message(text: String, mine: Boolean = false, outside: Boolean = false, streaming: Boolean = false) =
      ProjectMessage("m1", text, mine, outside, streaming)
    val text = "**结论**\n- 第一项"
    assertEquals(listOf("Paragraph", "BulletList"), message(text).blocks().map { it::class.simpleName })
    assertEquals(message(text).blocks(), message(text, streaming = true).blocks())
    assertTrue(message(text, mine = true).blocks().isEmpty())
    assertTrue(message(text, outside = true).blocks().isEmpty())
  }

  @Test
  fun aReplyWhoseBeginningIsMissingStaysAsWritten() {
    fun cut(vararg texts: String, olderEnd: Int? = null, streaming: Boolean = false) = ProjectDetail.read(buildJsonObject {
      put("projectId", "project")
      put("revision", 1)
      put("milestone", 1)
      if (olderEnd != null) put("olderEnd", olderEnd)
      putJsonArray("messages") {
        for ((index, text) in texts.withIndex()) addJsonObject {
          put("id", "m$index")
          put("text", text)
          put("streaming", streaming)
        }
      }
    }, access, emptyList(), emptyList())!!.messages.map { it.cut to it.blocks().isEmpty() }
    // Laid out from here, the code would turn into words and the words into code.
    val rest = "const a = 1\n```\n**结论** " + "。".repeat(4_000)
    val asWritten = true to true
    val laidOut = false to false
    assertEquals(listOf(laidOut, laidOut), cut(rest, "**好**"))
    assertEquals("only the first one of a page can go on before it", listOf(asWritten, laidOut), cut(rest, "**好**", olderEnd = 900))
    assertEquals(listOf(asWritten), cut("…$rest", streaming = true))
    assertEquals(listOf(laidOut), cut(rest, streaming = true))
    assertEquals("an ellipsis of its own", listOf(laidOut), cut("…好的。", streaming = true))
    assertEquals(listOf(laidOut), cut("a".repeat(64_000)))
    assertEquals(listOf(asWritten), cut("a".repeat(64_001)))
  }

  @Test
  fun anUnfinishedReplySaysWhereItHasGotTo() {
    fun post(fields: String, waiting: Boolean = false) = ProjectRoomPage.read(Json.parseToJsonElement("""{
      "room":{"activeSpeakers":[{"agentId":"a","messageId":"${id("a1")}"${if (waiting) ""","waitingApproval":true""" else ""}}]},
      "messages":[{"id":"${id("a1")}","author":{"kind":"agent"}$fields}]
    }""").jsonObject).messages.single()
    fun says(post: RoomPost) = roomProgress(post, true) to roomProgress(post, false)

    val approval = post(""","status":"running","liveActivity":"需要你审批"""", waiting = true)
    assertTrue(approval.waiting)
    assertEquals("需要你审批" to "Needs you", says(approval))
    assertEquals("等你处理" to "Needs you", says(post(""","remote":{"status":"waiting-approval"}""")))

    val busy = post(""","status":"running","liveActivity":"正在执行 Read"""")
    assertFalse(busy.waiting)
    assertEquals("正在执行 Read" to "Replying…", says(busy))
    assertEquals("正在回复…" to "Replying…", says(post(""","status":"sending"""")))
    assertEquals(null to null, says(post(""","status":"running","text":"写到一半"""")))
    assertEquals("工作电脑离线" to "Computer offline", says(post(""","remote":{"status":"offline"}""")))
    assertEquals("未确认送达" to "Delivery unconfirmed", says(post(""","remote":{"status":"unknown"}""")))
    assertEquals(null to null, says(post(""","status":"completed","liveActivity":"需要你审批"""")))
  }

  private fun room(fields: String): ProjectRoom = ProjectRoom.list(Json.parseToJsonElement("""{
    "catalog":{"features":{"agentRooms":true}},
    "agentRooms":[{"id":"$roomId","title":"Room","workspaceId":"shared","memberIds":[],"autoRelay":true,"relayLimit":6$fields}]
  }""").jsonObject, access, setOf("shared")).single()

  @Test
  fun readsOnlyBoundedValidHeldLines() {
    assertTrue(room("").held.isEmpty())
    assertTrue(room(""","held":"$holdId"""").held.isEmpty())
    assertEquals(setOf(holdId), room(""","held":["$holdId","../control",7,null,"rmsg_short"]""").held)
    val many = (0 until 100).map { "rmsg_" + it.toString().padStart(16, '0') }
    assertEquals(many.takeLast(64).toSet(), room(""","held":[${many.joinToString(",") { "\"$it\"" }}]""").held)
  }

  @Test
  fun theOldPauseCountsOnlyWhenTheHostListsNoHeldLine() {
    val old = room(""","pausedReason":"relay-limit"""")
    assertEquals("relay-limit", old.pausedReason)
    assertEquals(false, old.relay)
    val current = room(""","pausedReason":"relay-limit","held":["$holdId"],"attention":{"kind":"limit","count":1,"messageId":"$holdId"}""")
    assertNull(current.pausedReason)
    assertEquals(true, current.relay)
    assertEquals("limit", current.attentionKind)
    assertEquals("manual", room(""","pausedReason":"manual","held":["$holdId"]""").pausedReason)
  }

  @Test
  fun continuingNamesTheLine() {
    val resume = ProjectRequests.roomControl("proj_1", roomId, "resume", holdId, "继续")
    assertEquals(roomId, ProjectRequests.roomControlOf(resume))
    val body = checkNotNull(ProjectRequests.payload(resume))
    assertEquals("resume", body.getValue("action").jsonPrimitive.content)
    assertEquals(holdId, body.getValue("messageId").jsonPrimitive.content)
    assertNotNull(ProjectRequests.payload(ProjectRequests.roomControl("proj_1", roomId, "continue-limit", null, "继续")))
  }
}
