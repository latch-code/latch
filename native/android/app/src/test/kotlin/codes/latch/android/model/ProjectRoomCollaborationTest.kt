package codes.latch.android.model

import codes.latch.core.ProjectRequests
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectRoomCollaborationTest {
  private val roomId = "rm_" + "a".repeat(22)
  private fun msgId(n: Int) = "rmsg_" + n.toString().padStart(16, '0')

  @Test
  fun foldsIntermediateStepsKeepsLastSubstantiveReplyAndAutoExpandsOnQuestion() {
    val p1 = RoomPost(msgId(1), mine = true, by = null, text = "@Reviewer @Architect 讨论", attachments = 0, status = null, kind = "person")
    val m1 = RoomPost(
      msgId(2), mine = false, by = "Reviewer", text = "初稿一", attachments = 0, status = "completed",
      trigger = p1.id, kind = "agent", agentId = "agt_1", sideSessionId = "s1",
    )
    val m2 = RoomPost(
      msgId(3), mine = false, by = "Architect", text = "初稿二", attachments = 0, status = "completed",
      trigger = p1.id, kind = "agent", agentId = "agt_2", sideSessionId = "s2",
    )
    val m3 = RoomPost(
      msgId(4), mine = false, by = "Recommender", text = "已完成官网更新", attachments = 0, status = "completed",
      trigger = m2.id, kind = "agent", agentId = "agt_3", sideSessionId = "s3", relayDepth = 1, changedFiles = 2,
    )
    val m4Silent = RoomPost(
      msgId(5), mine = false, by = "Reviewer", text = ROOM_SILENT_REPLY_TEXT, attachments = 0, status = "completed",
      trigger = m3.id, kind = "agent", agentId = "agt_1", sideSessionId = "s1",
    )

    val folded = foldProjectRoomTimeline(listOf(p1, m1, m2, m3, m4Silent))
    assertEquals(2, folded.size)
    val fold = folded[1] as RoomDisplayEntry.Fold
    assertEquals(3, fold.stepCount)
    assertEquals(listOf("Reviewer", "Architect"), fold.participantNames)
    assertFalse(fold.autoExpand)
    assertEquals(listOf(m3), fold.featuredPosts)
    assertEquals(listOf(m4Silent), fold.afterPosts)

    val autoQ = foldProjectRoomTimeline(listOf(p1, m1, m2, m3), questionSessionIds = setOf("s2"))
    val expandedFold = autoQ[1] as RoomDisplayEntry.Fold
    assertTrue(expandedFold.autoExpand)
    assertEquals("question", expandedFold.attentionKind)
  }

  @Test
  fun detectsResumableSystemHoldsAndValidatesControlPayloads() {
    val p1 = RoomPost(msgId(1), mine = true, by = null, text = "开始", attachments = 0, status = null, kind = "person")
    val m1 = RoomPost(
      msgId(2), mine = false, by = "Reviewer", text = "@Recommender 开工", attachments = 0, status = "completed",
      trigger = p1.id, kind = "agent", agentId = "agt_1",
    )
    val sysHold = RoomPost(
      msgId(3), mine = false, by = null, text = "你刚发了新消息，还没有开始。", attachments = 0, status = null,
      trigger = m1.id, kind = "system",
    )
    val resumed = RoomPost(
      msgId(4), mine = false, by = "Recommender", text = "已开工", attachments = 0, status = "completed",
      trigger = m1.id, kind = "agent", agentId = "agt_2", relayDepth = 1,
    )

    assertTrue(isResumableProjectRoomHold(listOf(p1, m1, sysHold), 2))
    assertFalse(isResumableProjectRoomHold(listOf(p1, m1, sysHold, resumed), 2))

    val resumeRecord = ProjectRequests.roomControl("proj_1", roomId, "resume", sysHold.id, "继续")
    assertEquals(roomId, ProjectRequests.roomControlOf(resumeRecord))
    assertNotNull(ProjectRequests.payload(resumeRecord))

    val limitRecord = ProjectRequests.roomControl("proj_1", roomId, "continue-limit", null, "继续")
    assertNotNull(ProjectRequests.payload(limitRecord))
  }
}
