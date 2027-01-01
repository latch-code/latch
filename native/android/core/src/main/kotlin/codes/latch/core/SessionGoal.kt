package codes.latch.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** The goal a Harness keeps for the session, as the Host last reported it. Changing it is sending the Harness's own command. */
data class SessionGoal(
  /** Written out for showing, line breaks kept. */
  val objective: String,
  val status: Status,
  val reason: String?,
  val actions: List<Action>,
) {
  enum class Status(val key: String) { ACTIVE("active"), PAUSED("paused"), BLOCKED("blocked"), LIMITED("limited"), COMPLETE("complete") }
  enum class Kind(val key: String) { PAUSE("pause"), RESUME("resume"), CLEAR("clear") }

  /** `command`: the exact words that a press sends. */
  data class Action(val kind: Kind, val command: String)

  /** The objective on one line. */
  val line: String get() = objective.split(blank).filter { it.isNotEmpty() }.joinToString(" ")

  companion object {
    private val blank = Regex("\\s+")

    fun read(reported: JsonElement?): SessionGoal? {
      val goal = reported as? JsonObject ?: return null
      val objective = shown(goal["objective"]?.strOrNull()) ?: return null
      val status = goal["status"]?.strOrNull()?.let { key -> Status.entries.firstOrNull { it.key == key } } ?: return null
      val commands = goal["commands"] as? JsonObject
      val offered = when (status) {
        Status.ACTIVE -> listOf(Kind.PAUSE, Kind.CLEAR)
        Status.PAUSED, Status.BLOCKED, Status.LIMITED -> listOf(Kind.RESUME, Kind.CLEAR)
        Status.COMPLETE -> listOf(Kind.CLEAR)
      }
      return SessionGoal(
        objective, status, shown(goal["reason"]?.strOrNull()),
        offered.mapNotNull { kind ->
          // Only a slash command goes out under the person's name, whatever the Harness put there.
          commands?.get(kind.key)?.strOrNull()
            ?.takeIf { it.startsWith("/") && it.length <= 200 && it.none { ch -> ch == '\n' || ch == '\r' || ch == '\u2028' || ch == '\u2029' } }
            ?.let { Action(kind, it) }
        },
      )
    }

    private fun shown(text: String?): String? = text?.trim()?.takeIf { it.isNotEmpty() }
      ?.lineSequence()?.joinToString("\n") { SecurityText.escapeSecurityText(it.replace('\t', ' ')) }
  }
}
