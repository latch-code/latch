package codes.latch.core

import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A retry is a replay of the original send, including attachments. Never sample a later composer. */
@Serializable
data class SessionSend(
  val request: String,
  val session: String,
  val card: Boolean,
  val queue: Boolean,
  val steer: Boolean,
  val freshContext: Boolean,
  val attachments: List<String>,
  /** The Host sends it then, to a session that is still at rest. */
  val sendAt: String? = null,
) {
  fun pending(text: String, description: String) = PendingWriteRecord(
    request, if (card) "card-prompt" else "prompt", "POST", "/link/api/tasks/$session/prompt", session, description,
    bodyJson = Json.encodeToString(this), promptPreview = text, queue = queue, steer = steer,
  )

  fun confirms(reply: JsonObject): Boolean {
    if ("requestId" in reply && reply["requestId"] != JsonPrimitive(request)) return false
    if ("sessionId" in reply && reply["sessionId"] != JsonPrimitive(session)) return false
    if (reply["accepted"] == JsonPrimitive(true)) return true
    if (steer && reply["steered"] == JsonPrimitive(true)) return true
    return (queue || steer) && !(reply["queued"] as? JsonObject)?.get("id")?.strOrNull().isNullOrBlank()
  }

  companion object {
    private val opaque = Regex("[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}")

    fun capture(session: String, card: Boolean, queue: Boolean, steer: Boolean, fresh: Boolean, uploaded: List<String>, sendAt: String? = null) =
      SessionSend(UUID.randomUUID().toString(), session, card, queue, steer, fresh, if (card) emptyList() else uploaded.toList(), sendAt)

    fun restore(record: PendingWriteRecord): SessionSend? {
      val session = record.sessionId ?: return null
      val text = record.promptPreview ?: return null
      if (record.method != "POST" || record.path != "/link/api/tasks/$session/prompt" || !opaque.matches(session) ||
        (!record.isCardPrompt && record.kind != "prompt") || record.workspaceId != null) return null
      val send = if (record.bodyJson != null) runCatching { Json.decodeFromString<SessionSend>(record.bodyJson) }.getOrNull()
      else if (record.isCardPrompt) SessionSend(record.requestId, session, true, record.queue, record.steer, false, emptyList())
      else null // Older ordinary records do not say which attachments they had.
      return send?.takeIf {
        it.request == record.requestId && it.session == session && it.card == record.isCardPrompt &&
          it.queue == record.queue && it.steer == record.steer && (!it.card || it.attachments.isEmpty()) && (it.sendAt == null || it.queue) &&
          (text.isNotBlank() || it.attachments.isNotEmpty()) && it.attachments.all(opaque::matches)
      }
    }
  }
}
