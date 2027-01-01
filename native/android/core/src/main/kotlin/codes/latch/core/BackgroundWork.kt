package codes.latch.core

import java.util.Locale
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** What a session's Harness goes on with beside or after its turn (`BackgroundWork` in `packages/protocol`). */
data class BackgroundWork(
  val id: String,
  val kind: Kind,
  val label: String,
  val since: Long? = null,
  val stoppable: Boolean = false,
  /** A stop was sent, and the Harness has not said yet that it ended. */
  val stopping: Boolean = false,
) {
  enum class Kind { COMMAND, AGENT, TASK, TIMER }

  /** How long it has run. A timer runs nothing until it is due. */
  fun clock(now: Long): String? {
    if (since == null || kind == Kind.TIMER) return null
    val seconds = ((now - since) / 1000).coerceAtLeast(0)
    val hours = seconds / 3600
    return if (hours == 0L) "%d:%02d".format(Locale.ROOT, seconds / 60, seconds % 60)
    else "%d:%02d:%02d".format(Locale.ROOT, hours, seconds / 60 % 60, seconds % 60)
  }

  companion object {
    fun list(value: JsonElement?): List<BackgroundWork> = (value as? JsonArray).orEmpty().take(64).mapNotNull { row ->
      val work = row as? JsonObject ?: return@mapNotNull null
      BackgroundWork(
        id = work["id"]?.strOrNull()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null,
        kind = Kind.entries.firstOrNull { it.name.lowercase() == work["kind"]?.strOrNull() } ?: Kind.TASK,
        label = work["label"]?.strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.take(2_000)?.let(SecurityText::escapeSecurityText)
          ?: return@mapNotNull null,
        since = FastTime.parseIsoEpochMs(work["since"]?.strOrNull()),
        stoppable = work["stoppable"] == JsonPrimitive(true),
        stopping = work["stopping"] == JsonPrimitive(true),
      )
    }

    /** How much of it a session at rest still has (`summary.background`). A running one shows that it works. */
    fun count(summary: JsonObject): Int {
      if (summary["status"]?.strOrNull() in setOf("running", "waiting-approval")) return 0
      val count = summary["background"] as? JsonObject ?: return 0
      return listOf("tasks", "commands").sumOf { (count[it] as? JsonPrimitive)?.intOrNull?.coerceIn(0, 999) ?: 0 }
    }

    fun words(count: Int, isZh: Boolean): String = if (isZh) "后台 $count 项" else "$count in the background"
  }
}
