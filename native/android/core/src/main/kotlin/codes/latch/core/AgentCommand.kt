package codes.latch.core

import java.util.UUID
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Only an encrypted, device-bound, typed action can be retried. The index contains no Agent or message. */
@Serializable
sealed class AgentCommand {
  abstract val owner: String?

  @Serializable @SerialName("create")
  data class Create(val name: String, val instructions: String, val description: String, val harness: String, val hue: String, val bracket: String = "round", val eyes: String = "dot") : AgentCommand() {
    override val owner: String? get() = null
  }

  @Serializable @SerialName("first")
  data class First(override val owner: String, val harness: String, val prompt: String) : AgentCommand()

  @Serializable @SerialName("remember")
  data class Remember(override val owner: String, val content: String) : AgentCommand()

  @Serializable @SerialName("remove")
  data class Remove(override val owner: String, val memory: String) : AgentCommand()

  @Serializable @SerialName("proposal")
  data class Proposal(override val owner: String, val id: String, val save: Boolean) : AgentCommand()

  @Serializable @SerialName("batch")
  data class Batch(override val owner: String, val chat: String, val id: String, val revision: Long, val action: String) : AgentCommand()

  @Serializable @SerialName("schedule")
  data class Schedule(override val owner: String, val id: String, val revision: Long, val enabled: Boolean?) : AgentCommand()

  @Serializable
  private data class Envelope(val device: String, val request: String, val action: AgentCommand)

  fun pending(device: String, description: String): PendingWriteRecord {
    val request = UUID.randomUUID().toString()
    return PendingWriteRecord(request, kind, if (this is Remove) "DELETE" else "POST", indexPath,
      description = description, bodyJson = Json.encodeToString(Envelope(device, request, this)))
  }

  private fun valid(): Boolean {
    if (this !is Create && owner?.let(ProjectRequests::validAgent) != true) return false
    return when (this) {
      is Create -> name.isNotBlank() && instructions.isNotBlank() && opaque.matches(harness) && hue in hues &&
        bracket in setOf("square", "round", "curly", "angle") && eyes in setOf("dot", "arc", "oval", "sleepy")
      is First -> prompt.isNotBlank() && opaque.matches(harness)
      is Remember -> content.isNotBlank()
      is Remove -> memory.startsWith("mem_") && uuid(memory.drop(4))
      is Proposal -> id.startsWith("prp_") && uuid(id.drop(4))
      is Batch -> uuid(id) && opaque.matches(chat) && revision > 0 && action in setOf("pause", "resume", "stop")
      is Schedule -> id.startsWith("auto_") && uuid(id.drop(5)) && revision > 0
    }
  }

  internal fun path(): String = when (this) {
    is Create -> indexPath
    is First -> "/link/api/tasks"
    is Remember -> "$indexPath/$owner/memories"
    is Remove -> "$indexPath/$owner/memories/$memory"
    is Proposal -> "$indexPath/$owner/proposals/$id/" + if (save) "save" else "dismiss"
    is Batch -> "$indexPath/$owner/batches/$id"
    is Schedule -> "/link/api/automations/$id/" + if (enabled == null) "run" else "enabled"
  }

  fun payload(request: String): JsonObject = buildJsonObject {
    put("requestId", request)
    when (val command = this@AgentCommand) {
      is Create -> {
        put("name", command.name)
        if (command.description.isNotBlank()) put("description", command.description)
        put("instructions", command.instructions)
        put("mode", "agent")
        put("harnessId", command.harness)
        put("avatar", buildJsonObject {
          put("kind", "face")
          put("bracket", command.bracket)
          put("eyes", command.eyes)
          put("hue", command.hue)
        })
      }
      is First -> {
        put("customAgentId", command.owner)
        put("harnessId", command.harness)
        put("prompt", command.prompt)
      }
      is Remember -> put("content", command.content)
      is Batch -> {
        put("revision", command.revision)
        put("action", command.action)
      }
      is Schedule -> command.enabled?.let {
        put("baseRevision", command.revision)
        put("enabled", it)
      }
      is Remove, is Proposal -> Unit
    }
  }

  fun confirmed(request: String, reply: JsonObject, snapshot: JsonObject? = null): Boolean {
    if ("requestId" in reply && reply["requestId"] != JsonPrimitive(request)) return false
    val result = reply["id"]?.strOrNull()
    return when (this) {
      is First -> {
        val session = reply["sessionId"]?.strOrNull() ?: return false
        snapshot != null && PersonalAgentChats.slots(snapshot)[owner]?.sessionId == session
      }
      is Create -> result != null && result != "general" && ProjectRequests.validAgent(result)
      is Remember -> result?.startsWith("mem_") == true && uuid(result.drop(4))
      is Remove -> result == memory
      is Proposal -> reply["proposalId"] == JsonPrimitive(id)
      is Batch -> reply["accepted"] == JsonPrimitive(true)
      is Schedule -> result == id && reply["customAgentId"] == JsonPrimitive(owner)
    }
  }

  companion object {
    const val kind = "agent-command"
    private const val indexPath = "/link/api/custom-agents"
    private val opaque = Regex("[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}")
    private val hues = setOf("ink", "slate", "pine", "plum", "wisteria", "cocoa", "sand", "moss", "mist", "cobalt", "teal", "rose", "coral")
    private fun uuid(id: String) = runCatching { UUID.fromString(id).toString() }.getOrNull() == id

    fun recover(record: PendingWriteRecord, device: String): AgentCommand? {
      if (record.kind != kind || record.path != indexPath || record.sessionId != null || record.workspaceId != null ||
        record.queue || record.steer || record.promptPreview != null || !uuid(record.requestId) || device.isBlank()) return null
      val saved = record.bodyJson ?: return null
      val body = runCatching { Json.decodeFromString<Envelope>(saved) }.getOrNull() ?: return null
      val command = body.action
      if (record.method != (if (command is Remove) "DELETE" else "POST")) return null
      return command.takeIf { body.device == device && body.request == record.requestId && it.valid() }
    }
  }
}
