package codes.latch.core

import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Only a live detail can offer a change. Names are for display, values are passed back byte for byte. */
data class SessionConfig(
  val session: String,
  val harness: String,
  val account: String?,
  val controls: List<Control>,
  val locked: Boolean,
) {
  enum class Kind(val category: String) { PERMISSION("mode"), MODEL("model"), THINKING("thought_level") }

  data class Row(
    val value: String,
    val name: String,
    val description: String?,
    val group: String?,
    val unavailable: String?,
    val tier: String? = null,
    val unclassified: Boolean = false,
    val sets: String? = null,
    val more: Boolean = false,
  ) {
    val amber: Boolean get() = tier == "never" || unclassified

    fun label(zh: Boolean): String = name.ifBlank {
      when (tier) {
        "plan" -> if (zh) "只看不改" else "Read only"
        "ask" -> if (zh) "先问你" else "Ask first"
        "rule" -> if (zh) "按规则放行" else "Allow by rules"
        "model" -> if (zh) "由模型判断" else "Model decides"
        "never" -> if (zh) "不再询问" else "Never ask"
        else -> if (zh) "默认" else "Default"
      }
    }
  }

  data class Control(val kind: Kind, val id: String, val current: String, val rows: List<Row>, val launch: Boolean) {
    val selected: Row? get() = rows.firstOrNull { it.value == current }
  }

  /** Built-in levels answer approvals for the person. External modes require run and the Host checks each change. */
  fun allows(control: Control, row: Row, run: Boolean, approve: Boolean, elevated: Boolean): Boolean {
    if (!run || locked || row.unavailable != null) return false
    if (harness != "standard" || control.kind != Kind.PERMISSION) return true
    return when (row.value) {
      "plan", "ask" -> true
      "rule" -> approve
      "model", "never" -> approve && elevated
      else -> false
    }
  }

  fun choose(id: String, value: String): ConfigChange? {
    val control = controls.singleOrNull { it.id == id } ?: return null
    if (locked || control.rows.none { it.value == value && it.unavailable == null }) return null
    if (control.current == value && control.kind != Kind.PERMISSION && !control.launch) return null
    return ConfigChange(session, id, value)
  }

  companion object {
    private val tiers = listOf("plan", "ask", "rule", "model", "never")
    private val space = Regex("\\s+")
    private fun shown(text: String) = SecurityText.escapeSecurityText(text.trim().replace(space, " "))
    private fun JsonObject.text(key: String) = this[key]?.strOrNull()
    private fun JsonObject.label(key: String) = text(key)?.takeIf { it.isNotBlank() }?.let(::shown)

    /** A malformed start list cannot override even one independently reported setting. */
    private fun held(detail: JsonObject): Map<String, String> {
      val choices = (detail["startChoices"] as? JsonArray)?.takeIf { it.size in 1..32 } ?: return emptyMap()
      val result = mutableMapOf<String, String>()
      for (entry in choices) {
        val row = entry as? JsonObject ?: return emptyMap()
        val id = row.text("configId")?.takeIf { it.length in 1..128 } ?: return emptyMap()
        val value = row.text("value")?.takeIf { it.length <= 1024 } ?: return emptyMap()
        fun valid(name: String, size: Int) = (row[name] ?: JsonNull) == JsonNull || row.text(name)?.let { it.length <= size } == true
        if (!valid("category", 128) || !valid("label", 512)) return emptyMap()
        result.putIfAbsent(id, value)
      }
      return result
    }

    fun read(detail: JsonObject): SessionConfig? {
      val options = detail["config"] as? JsonArray ?: return null
      val summary = detail["summary"] as? JsonObject ?: return null
      val session = summary.text("id")?.takeIf(ConfigChange.sessionId::matches) ?: return null
      val harness = summary.text("harnessId") ?: return null
      val permission = detail["permission"] as? JsonObject
      val external = (summary.text("level") ?: permission?.text("level")) == "L3"
      val personal = harness == "standard" && PersonalAgentChats.owner(summary) != null
      val held = held(detail)
      val offered = options.filterIsInstance<JsonObject>()
      val controls = Kind.entries.mapNotNull { kind ->
        val mode = kind == Kind.PERMISSION
        if (mode && (summary.text("mode") == "chat" || !external && !personal)) return@mapNotNull null
        val option = offered.firstOrNull { it.text("category") == kind.category } ?: return@mapNotNull null
        val id = option.text("id")?.takeIf { it.length in 1..128 } ?: return@mapNotNull null
        if (offered.count { it.text("id") == id } != 1) return@mapNotNull null
        val rows = rows(option, permission.takeIf { mode }, builtInMode = mode && personal)
        if (rows.isEmpty()) return@mapNotNull null
        val pending = held[id] ?: held["~mode"].takeIf { mode }
        val current = pending?.takeIf { value -> rows.any { it.value == value } } ?: option.text("currentValue").orEmpty()
        Control(kind, id, current, if (mode) ladder(rows, current) else rows, option.text("source") == "launch")
      }
      if (controls.isEmpty()) return null
      val locked = summary["archived"] == JsonPrimitive(true) || summary["permissionDrift"] == JsonPrimitive(true) ||
        (permission?.get("drift") ?: JsonNull) != JsonNull
      return SessionConfig(session, harness, summary.text("account")?.takeUnless { it == harness }, controls, locked)
    }

    private fun rows(option: JsonObject, permission: JsonObject?, builtInMode: Boolean): List<Row> {
      val ranked = permission?.get("modeTiers") as? JsonObject
      val known = (permission?.get("knownModes") as? JsonArray)?.mapNotNull { it.strOrNull() }?.toSet()
      val seen = mutableSetOf<String>()
      return (option["options"] as? JsonArray).orEmpty().take(500).mapNotNull { entry ->
        val row = entry as? JsonObject ?: return@mapNotNull null
        val value = row.text("value")?.takeIf { it.length <= 1024 && seen.add(it) } ?: return@mapNotNull null
        val info = ranked?.get(value) as? JsonObject
        val tier = info?.text("tier")?.takeIf { it in tiers } ?: value.takeIf { builtInMode && it in tiers }
        val sets = info?.label("sets")
        val own = row.label("name")?.takeIf { row.text("name") != value && sets == null }
        val group = if (ranked.isNullOrEmpty()) row.label("group")?.take(80) else null
        val name = own ?: info?.label("name") ?: if (tier == null) shown(value) else ""
        Row(value, name, info?.label("line") ?: row.label("description"),
          group, row.label("unavailable"), tier, known != null && value !in known, sets)
      }
    }

    private fun ladder(rows: List<Row>, current: String): List<Row> {
      val ranked = rows.any { it.tier != null }
      val ordered = rows.sortedBy { if (it.unclassified) tiers.size + 1 else tiers.indexOf(it.tier).takeIf { rank -> rank >= 0 } ?: tiers.size }
      if (ordered.size <= 3) return ordered
      fun first(tier: String) = ordered.firstOrNull { it.tier == tier && !it.unclassified }
      val main = if (ranked) listOfNotNull(first("ask"), first("model") ?: first("rule"), first("never")) else ordered.take(3)
      val visible = main.ifEmpty { ordered.take(1) }.toMutableList()
      ordered.firstOrNull { it.value == current && it !in visible }?.let {
        if (visible.size == 3) visible.removeAt(1)
        visible.add(it)
      }
      return ordered.map { if (it in visible) it else it.copy(more = true) }
    }
  }
}

/** A saved intent is scoped to the original session and request, including when the menu has since changed. */
@ConsistentCopyVisibility
data class ConfigChange internal constructor(
  val session: String, val id: String, val value: String, val request: String = UUID.randomUUID().toString(),
) {
  val path: String get() = "/link/api/tasks/$session/config"
  val receipt: String get() = "/link/api/tasks/$session/config-requests/$request"
  fun body(check: Boolean = false) = buildJsonObject {
    put("configId", id)
    put("value", value)
    if (!check) put("requestId", request)
  }

  fun pending(description: String) = PendingWriteRecord(request, KIND, "POST", path, session, description, bodyJson = body().toString())

  companion object {
    const val KIND = "session-config"
    internal val sessionId = Regex("[A-Za-z0-9_-]{1,160}")
    private val requestId = Regex("[A-Za-z0-9_-]{8,128}")

    fun restore(record: PendingWriteRecord): ConfigChange? {
      val session = record.sessionId?.takeIf(sessionId::matches) ?: return null
      if (record.kind != KIND || record.method != "POST" || !requestId.matches(record.requestId)) return null
      val saved = record.bodyJson ?: return null
      val body = runCatching { NativeJson.decodeString(saved) as? JsonObject }.getOrNull() ?: return null
      val id = body["configId"]?.strOrNull()?.takeIf { it.length in 1..128 } ?: return null
      val value = body["value"]?.strOrNull()?.takeIf { it.length <= 1024 } ?: return null
      return ConfigChange(session, id, value, record.requestId).takeIf { it.path == record.path && it.body() == body }
    }
  }
}
