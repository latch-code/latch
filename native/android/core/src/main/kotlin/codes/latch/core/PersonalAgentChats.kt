package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Resolve only the Host's fixed one-to-one chat. A history row never supplies a missing slot. */
object PersonalAgentChats {
  enum class Phase { EMPTY, STARTING, READY, UNCONFIRMED }
  data class Slot(val phase: Phase, val sessionId: String? = null)
  private val opaque = Regex("[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}")
  private val auxiliary = listOf("automationId", "roomOf", "reviewOf", "projectCoordinatorOf", "forkOf")
  private val unknown = Slot(Phase.UNCONFIRMED)

  fun owner(task: JsonObject): String? {
    if (auxiliary.any { (task[it] ?: JsonNull) != JsonNull }) return null
    val agent = (task["agent"] as? JsonObject)?.get("customAgentId")?.strOrNull()
    if (task["generalChat"] == JsonPrimitive(true)) return if (agent == null) "general" else null
    return agent?.takeIf { it != "general" && ProjectRequests.validAgent(it) }
  }

  fun slots(snapshot: JsonObject): Map<String, Slot> {
    val device = snapshot["device"] as? JsonObject ?: return emptyMap()
    val scopes = device["scopes"] as? JsonArray ?: return emptyMap()
    if (device["status"] != JsonPrimitive("active") || device["dataScope"] != JsonPrimitive("all") ||
      JsonPrimitive("view") !in scopes) return emptyMap()
    val features = (snapshot["catalog"] as? JsonObject)?.get("features") as? JsonObject
    if (features?.get("singleAgentChat") != JsonPrimitive(true)) return emptyMap()
    val slots = snapshot["agentChats"] as? JsonObject ?: return emptyMap()
    val owners = mutableMapOf<String, String?>()
    for (element in (snapshot["tasks"] as? JsonArray).orEmpty()) {
      val task = element as? JsonObject ?: continue
      val id = task["id"]?.strOrNull() ?: continue
      owners[id] = if (id in owners) null else owner(task)
    }
    return slots.mapValues { (id, value) ->
      val slot = value as? JsonObject ?: return@mapValues unknown
      val session = slot["sessionId"]?.strOrNull()
      when (slot["state"]?.strOrNull()) {
        "empty" -> if ("sessionId" !in slot) Slot(Phase.EMPTY) else unknown
        "starting" -> Slot(Phase.STARTING)
        "ready" -> if (session != null && opaque.matches(session) && owners[session] == id) Slot(Phase.READY, session) else unknown
        else -> unknown
      }
    }
  }
}
