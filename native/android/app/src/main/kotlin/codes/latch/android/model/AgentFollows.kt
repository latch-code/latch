package codes.latch.android.model

import codes.latch.core.FollowSource
import codes.latch.core.SessionFollow
import codes.latch.core.SessionFollows

internal data class FollowOwner(val agent: String, val chat: String, val access: ProjectAccess)

internal fun LatchUiState.followOwner(): FollowOwner? {
  val owner = chatOwner ?: return null
  val access = projectAccess ?: return null
  if (!hasAgentSources() || !access.full || !access.writable || !access.follows || projectAgents.none { it.id == owner.id }) return null
  return FollowOwner(owner.id, owner.chatSessionId ?: return null, access)
}

internal fun SessionSummaryItem.followSource(): FollowSource? =
  if (!archived && runId != null && evidenceProject != null && updatedAt.isNotBlank()) FollowSource(id, updatedAt, runId) else null

/** Capture the exact target the user saw. A new turn or a new owner must never inherit a click. */
internal sealed class FollowEdit(val owner: FollowOwner, val project: String) {
  abstract fun valid(state: LatchUiState): Boolean
  abstract fun pending(label: String): codes.latch.core.PendingWriteRecord

  class Start(owner: FollowOwner, project: String, val source: FollowSource, val events: String, val duration: String) : FollowEdit(owner, project) {
    override fun valid(state: LatchUiState): Boolean = state.followOwner() == owner &&
      project !in state.unavailableProjects &&
      state.sessions.any { it.evidenceProject == project && it.followSource() == source } &&
      state.sessionFollows.none { it.agentId == owner.agent && !it.finished && source.sessionId in it.sessions }
    override fun pending(label: String) = SessionFollows.start(owner.agent, project, source, events, duration, label)
  }

  class Change(owner: FollowOwner, val row: SessionFollow, val notice: SessionFollow.Notice?) : FollowEdit(owner, row.projectId) {
    override fun valid(state: LatchUiState): Boolean = state.followOwner() == owner && row.agentId == owner.agent &&
      row in state.sessionFollows && (notice == null || notice in row.notices) &&
      row.sessions.all { id -> state.sessions.any { it.id == id && !it.archived && it.evidenceProject == project } }
    override fun pending(label: String) = SessionFollows.change(row, notice, label)
  }
}
