package codes.latch.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** A command the session's Harness listed (`SessionCommand`). What goes out is `/name`, however it is shown. */
data class SessionCommand(
  val name: String,
  val description: String = "",
  val inputHint: String? = null,
  /** Other names the Harness takes for the same command. */
  val aliases: List<String> = emptyList(),
  /** Null: the Harness's own. */
  val scope: Scope? = null,
  /** The Harness carries it out wherever it stands alone in a message. Otherwise only as the message's first word. */
  val inline: Boolean = false,
) {
  enum class Scope(val key: String, private val zh: String, private val en: String) {
    PROJECT("project", "项目", "Project"),
    USER("user", "个人", "Personal"),
    PLUGIN("plugin", "插件", "Plugin"),
    MCP("mcp", "MCP", "MCP"),
    ;

    fun label(isZh: Boolean): String = if (isZh) zh else en
  }

  companion object {
    private const val MOST = 500

    /** Null when the Host has no list to give, which is not the same as an empty one. */
    fun list(reported: JsonElement?): List<SessionCommand>? = (reported as? JsonArray)?.take(MOST)?.mapNotNull { row ->
      val command = row as? JsonObject ?: return@mapNotNull null
      val name = command["name"]?.strOrNull()?.takeIf { it.isNotEmpty() && it.length <= 100 && it.all(::visible) } ?: return@mapNotNull null
      val description = command["description"]?.strOrNull().orEmpty()
      val hint = command["inputHint"]?.strOrNull()
      if (description.length > 1000 || (hint?.length ?: 0) > 500) return@mapNotNull null
      SessionCommand(
        name, description, hint,
        aliases = (command["aliases"] as? JsonArray).orEmpty().take(16).mapNotNull { it.strOrNull()?.takeIf { alias -> alias.length in 1..100 } },
        scope = command["scope"]?.strOrNull()?.let { key -> Scope.entries.firstOrNull { it.key == key } },
        inline = (command["inline"] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull == true,
      )
    }

    private fun visible(ch: Char) =
      !SlashMatcher.isJsWhitespace(ch) && Character.getType(ch) != Character.CONTROL.toInt() && Character.getType(ch) != Character.FORMAT.toInt()
  }
}

/** The public skill catalogue, with the exact invocation chosen by the Harness. */
data class SessionSkill(val name: String, val invocation: String, val description: String?, val scope: String?) {
  fun source(zh: Boolean): String? = when (scope) {
    "project" -> if (zh) "项目" else "Project"
    "user" -> if (zh) "个人" else "Personal"
    "system" -> if (zh) "系统" else "System"
    "admin" -> if (zh) "管理" else "Administrator"
    "temporary" -> if (zh) "临时" else "Temporary"
    else -> null
  }

  companion object {
    private val fields = setOf("name", "invocation", "description", "scope")
    private val scopes = setOf("project", "user", "system", "admin", "temporary")

    fun list(value: JsonElement?): List<SessionSkill> {
      val report = (value as? JsonArray)?.takeIf { it.size <= 200 } ?: return emptyList()
      val seen = mutableSetOf<String>()
      return report.mapNotNull { entry ->
        val item = entry as? JsonObject ?: return emptyList()
        if (item.keys.any { it !in fields }) return emptyList()
        val name = item["name"]?.strOrNull()?.takeIf { it.length in 1..100 } ?: return emptyList()
        if (name.any { SlashMatcher.isJsWhitespace(it) || it.code < 32 || it.code == 127 }) return emptyList()
        val invocation = item["invocation"]?.strOrNull() ?: return emptyList()
        if (invocation != "\$$name" && invocation != "/$name" && invocation != "/skill:$name" || !seen.add(invocation)) return emptyList()
        val description = item["description"]?.let { it.strOrNull()?.takeIf { text -> text.length <= 1000 } ?: return emptyList() }
        val scope = item["scope"]?.let { it.strOrNull()?.takeIf(scopes::contains) ?: return emptyList() }
        // A valid report may include a name with hidden formatting. Keep the other callable skills.
        if (name.codePoints().anyMatch { Character.isISOControl(it) || Character.getType(it) == Character.FORMAT.toInt() }) return@mapNotNull null
        SessionSkill(name, invocation, description, scope)
      }
    }
  }
}

/** Suggestions of the selected project or the Harness itself. A missing cache entry is not an empty report. */
data class DraftCommands(val commands: List<SessionCommand>, val skills: List<SessionSkill>, val previous: Boolean) {
  companion object {
    fun read(response: JsonObject): DraftCommands? {
      val entry = response["catalogue"] as? JsonObject ?: return null
      val previous = when (entry["source"]?.strOrNull()) {
        "previous-session" -> true
        "harness" -> false
        else -> return null
      }
      return DraftCommands(SessionCommand.list(entry["commands"]) ?: return null, SessionSkill.list(entry["skills"]), previous)
    }
  }
}

/** A prompt saved on the computer (`PromptTemplate`). Without a project or an Agent it is for every session. */
data class PromptTemplate(
  val id: String,
  val name: String,
  val content: String,
  val projectId: String? = null,
  val harnessId: String? = null,
) {
  companion object {
    fun list(reported: JsonElement?): List<PromptTemplate> = (reported as? JsonArray)?.takeIf { it.size <= 200 }.orEmpty().mapNotNull { row ->
      val item = row as? JsonObject ?: return@mapNotNull null
      val scope = item["scope"] as? JsonObject ?: return@mapNotNull null
      val kind = scope["kind"]?.strOrNull()
      val owner = scope["id"]?.strOrNull()
      if (kind != "all" && (kind != "project" && kind != "agent" || owner == null)) return@mapNotNull null
      PromptTemplate(
        id = item["id"]?.strOrNull()?.takeIf { it.length in 1..128 } ?: return@mapNotNull null,
        name = item["name"]?.strOrNull()?.takeIf { it.length in 1..80 } ?: return@mapNotNull null,
        content = item["content"]?.strOrNull()?.takeIf { it.length <= 20_000 } ?: return@mapNotNull null,
        projectId = owner.takeIf { kind == "project" },
        harnessId = owner.takeIf { kind == "agent" },
      )
    }
  }
}

/** Latch's own slash actions. They exist only in a session of the built-in Harness (`SlashContext.builtIn`). */
enum class SlashAction(
  val key: String,
  private val zh: String,
  private val en: String,
  private val zhHint: String? = null,
  private val enHint: String? = null,
) {
  CLEAR("clear", "清空上下文", "Clear context"),
  SIDE_QUESTION("btw", "旁支提问", "Side question", "问题", "Question"),
  FORK("fork", "从最新一轮分叉", "Fork from the latest turn", "第一句（可选）", "First message (optional)"),
  NEW("new", "新会话", "New session", "第一句（可选）", "First message (optional)"),
  MODEL("model", "选择模型", "Choose model", "筛选（可选）", "Filter (optional)"),
  THINKING("think", "选择思考深度", "Choose thinking level"),
  PERMISSIONS("permissions", "选择权限", "Choose permissions"),
  CHANGES("changes", "打开改动", "Open changes"),
  ;

  fun label(isZh: Boolean): String = if (isZh) zh else en
  fun hint(isZh: Boolean): String? = if (isZh) zhHint else enHint
}

/** What the open page knows about its session. These are facts for the menu, never a permission. */
data class SlashContext(
  /**
   * The built-in Harness, the one Latch enforces permissions for. In a session of any other Harness `/` is that
   * Harness's own: nothing of Latch's is listed, reserved or intercepted there, whatever its name.
   */
  val builtIn: Boolean,
  /** This connection lists the commands of its Harness at all. */
  val listsCommands: Boolean = true,
  val canRun: Boolean = true,
  /** An earlier submission's outcome is not known yet. */
  val pending: Boolean = false,
  val running: Boolean = false,
  /** The session had a first message, from which a Harness can have reported its commands. */
  val started: Boolean = true,
  val projectId: String? = null,
  val harnessId: String? = null,
  /** The actions this client has something to open for. Any other is only named when it is searched for. */
  val offered: Set<SlashAction> = emptySet(),
  /** Why an offered one cannot be used in this session. */
  val reasons: Map<SlashAction, String> = emptyMap(),
)

data class SlashOption(
  /** Unique within one menu. */
  val id: String,
  val kind: Kind,
  /** Everything here but `insert` is ready to be shown: characters that could mislead are written out. */
  val label: String,
  val description: String,
  val inputHint: String?,
  /** UTF-16 offsets in `label` that the query matched. */
  val matched: List<Int>,
  val scope: String?,
  /** Another name of the command that the query found better than its own. */
  val alias: String?,
  /** Why it cannot be chosen now; `description` says it. */
  val unavailable: Boolean,
  /** Read only as the message's first word: chosen after other words it goes to the start, and they follow it. */
  val head: Boolean,
  internal val insert: String,
  internal val score: Int,
) {
  enum class Kind { COMMAND, SKILL, TEMPLATE, ACTION }
}

data class SlashMenu(
  val token: SlashToken,
  val options: List<SlashOption>,
  /** Said instead of a list, or above one that has no command of the Harness in it. */
  val notice: String?,
  internal val draft: String,
)

data class SlashEdit(val text: String, val selectionStart: Int, val selectionEnd: Int = selectionStart)

/** What pressing send does with a draft. */
sealed interface SlashDecision {
  /** It goes out as typed, also when it starts with `/`. */
  data object Send : SlashDecision
  data class Open(val action: SlashAction, val argument: String) : SlashDecision
  data class Unavailable(val reason: String) : SlashDecision
}

/** The menu behind `/`, by the rules of the other clients (`slash-options.ts`, `PhoneSlash.swift`). Nothing here sends. */
object SlashMenus {
  private const val ARGUMENTS = "\$ARGUMENTS"
  private val randomId = Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

  fun decide(draft: String, context: SlashContext, isZh: Boolean): SlashDecision {
    val typed = (if (context.builtIn) SlashMatcher.actionOf(draft) else null) ?: return SlashDecision.Send
    val action = SlashAction.entries.first { it.key == typed.name }
    val reason = refusal(action, context, isZh) ?: return SlashDecision.Open(action, typed.argument)
    return SlashDecision.Unavailable(reason)
  }

  /** `commands`: null when the Host has no list for the session. */
  fun menu(
    draft: String,
    caret: Int,
    commands: List<SessionCommand>?,
    templates: List<PromptTemplate>,
    context: SlashContext,
    isZh: Boolean,
    skills: List<SessionSkill> = emptyList(),
  ): SlashMenu? {
    val token = SlashMatcher.token(draft, caret) ?: return null
    val blocked = blocked(context, isZh)
    val options = LinkedHashMap<String, SlashOption>()

    fun add(
      kind: SlashOption.Kind, id: String, label: String, description: String, insert: String, match: SlashMatch?,
      head: Boolean, hint: String? = null, reason: String? = null, scope: String? = null, alias: String? = null,
    ) {
      if (match == null) return
      val shown = SecurityText.escapeSecurityText(label)
      val why = blocked ?: reason
      val option = SlashOption(
        id = "${kind.name}:$id", kind = kind, label = shown,
        description = SecurityText.escapeSecurityText(why ?: description),
        inputHint = hint?.takeIf { it.isNotBlank() }?.let(SecurityText::escapeSecurityText),
        // Found again in what is shown: writing a character out moves the ones after it.
        matched = SlashMatcher.match(shown.substring(1), token.query)?.positions.orEmpty().map { it + 1 },
        scope = scope, alias = alias?.let(SecurityText::escapeSecurityText),
        unavailable = why != null, head = head, insert = insert, score = match.score,
      )
      options.putIfAbsent(option.id, option)
    }

    val byInvocation = if (skills.isEmpty()) emptyMap() else skills.associateBy { it.invocation }
    val duplicates = mutableMapOf<String, SessionCommand>()
    for (command in commands.orEmpty()) {
      if (context.builtIn && SlashMatcher.actionOf("/" + command.name) != null) continue
      val spelling = "/" + command.name
      if (spelling in byInvocation) {
        duplicates.putIfAbsent(spelling, command)
        continue
      }
      var best = SlashMatcher.match(command.name, token.query, command.description)
      var alias: String? = null
      for (other in command.aliases) {
        val found = SlashMatcher.match(other, token.query) ?: continue
        if (found.score < (best?.score ?: Int.MAX_VALUE)) { best = found; alias = "/$other" }
      }
      add(
        SlashOption.Kind.COMMAND, command.name, "/" + command.name, command.description, "/${command.name} ", best,
        head = !command.inline, hint = command.inputHint, scope = command.scope?.label(isZh), alias = alias,
      )
    }

    for (skill in skills) {
      val invocation = skill.invocation
      if (context.builtIn && SlashMatcher.actionOf(invocation) != null) continue
      val command = duplicates[invocation]
      val description = skill.description ?: command?.description.orEmpty()
      var best = SlashMatcher.match(skill.name, token.query, description)
      var alias: String? = null
      fun consider(name: String, other: Boolean) {
        val found = SlashMatcher.match(name, token.query) ?: return
        if (found.score < (best?.score ?: Int.MAX_VALUE)) {
          best = found
          alias = if (other) "/$name" else null
        }
      }
      if (invocation.startsWith("/skill:")) consider(invocation.drop(1), false)
      for (other in command?.aliases.orEmpty()) consider(other, true)
      add(SlashOption.Kind.SKILL, invocation, invocation, description, "$invocation ", best,
        // `$name` is found anywhere in a message; a skill taken by a slash is, unless its command says otherwise.
        head = !invocation.startsWith('$') && command?.inline != true, hint = command?.inputHint, scope = skill.source(isZh), alias = alias)
    }

    for (template in templates) {
      if (template.projectId != null && template.projectId != context.projectId) continue
      if (template.harnessId != null && template.harnessId != context.harnessId) continue
      val first = template.content.lineSequence().firstOrNull { it.isNotBlank() }.orEmpty()
      val unnamed = randomId.matches(template.id)
      val best = listOfNotNull(
        SlashMatcher.match(template.name, token.query, first),
        if (unnamed) null else SlashMatcher.match(template.id, token.query, first),
      ).minByOrNull { it.score }
      add(
        SlashOption.Kind.TEMPLATE, template.id, if (unnamed) "/" + template.name else "/${template.id} · ${template.name}",
        first, template.content, best, head = false,
      )
    }

    if (context.builtIn) for (action in SlashAction.entries) {
      if (action == SlashAction.CHANGES && context.projectId == null || token.query.isEmpty() && action !in context.offered) continue
      val label = action.label(isZh)
      val best = SlashMatcher.match(action.key, token.query, label)
        // The initials of a Chinese label find it too, behind every match of a name.
        ?: SlashMatcher.match(label, token.query)?.takeIf { it.score == 3 }?.let { SlashMatch(6, emptyList()) }
      add(
        SlashOption.Kind.ACTION, action.key, "/" + action.key, label, "/${action.key} ", best,
        head = true, hint = action.hint(isZh), reason = refusal(action, context, isZh),
      )
    }
    // Asked for by name so often that its absence is said.
    if (commands != null && token.query == "compact" && "/compact" !in byInvocation &&
      commands.none { it.name == "compact" || "compact" in it.aliases }) {
      val label = if (isZh) "压缩上下文" else "Compact context"
      add(
        SlashOption.Kind.COMMAND, "compact", "/compact", label, "/compact ", SlashMatcher.match("compact", token.query, label),
        head = true, reason = if (isZh) "这个 Harness 尚不支持" else "This Harness does not support it yet",
      )
    }

    val order = if (token.query.isEmpty()) compareBy<SlashOption>({ it.kind }, { it.unavailable })
    else compareBy<SlashOption>({ it.unavailable }, { it.score }, { it.kind })
    val sorted = options.values.sortedWith(order)
    return SlashMenu(token, sorted, notice(token, sorted, commands, context, isZh), draft)
  }

  /**
   * The draft with the option in place of what was typed, or at its start when it is read only there. Null once the
   * draft is no longer the one the menu was made for.
   */
  fun complete(menu: SlashMenu, option: SlashOption, draft: String): SlashEdit? {
    if (option.unavailable || menu.draft != draft) return null
    if (option.head && !menu.token.initial) {
      val before = draft.substring(0, menu.token.start).dropWhile(SlashMatcher::isJsWhitespace)
      val after = draft.substring(menu.token.end)
      // One space stays where the word stood between two.
      val spaced = before.isEmpty() || SlashMatcher.isJsWhitespace(before.last())
      val rest = if (spaced && (after.startsWith(' ') || after.startsWith('\t'))) after.substring(1) else after
      return SlashEdit(option.insert + before + rest, option.insert.length + before.length)
    }
    val text = draft.replaceRange(menu.token.start, menu.token.end, option.insert)
    val asked = if (option.kind == SlashOption.Kind.TEMPLATE) option.insert.indexOf(ARGUMENTS) else -1
    return if (asked < 0) SlashEdit(text, menu.token.start + option.insert.length)
    else SlashEdit(text, menu.token.start + asked, menu.token.start + asked + ARGUMENTS.length)
  }

  private fun blocked(context: SlashContext, isZh: Boolean): String? = when {
    context.pending -> if (isZh) "先核对未确认的提交" else "Check the unconfirmed submission first"
    !context.canRun -> if (isZh) "这台设备只能查看" else "This device can only view"
    else -> null
  }

  private fun refusal(action: SlashAction, context: SlashContext, isZh: Boolean): String? = blocked(context, isZh) ?: when {
    action !in context.offered -> if (isZh) "Android 尚未实现" else "Not available on Android yet"
    context.running && (action == SlashAction.CLEAR || action == SlashAction.FORK) -> if (isZh) "这一轮结束后可用" else "Available after this turn"
    else -> context.reasons[action]
  }

  private fun notice(
    token: SlashToken, options: List<SlashOption>, commands: List<SessionCommand>?, context: SlashContext, isZh: Boolean,
  ): String? {
    if (token.query.isNotEmpty()) return when {
      options.isNotEmpty() -> null
      context.builtIn && SlashMatcher.actionOf("/" + token.query) != null ->
        if (isZh) "这个动作在当前页面不可用" else "This action is unavailable here"
      else -> if (isZh) "没有匹配的命令，文字会照常发送" else "No matching command. It is sent as typed."
    }
    return when {
      // Latch's own actions are the built-in Harness's commands: nothing is missing beside them.
      context.builtIn || options.any { it.kind == SlashOption.Kind.COMMAND || it.kind == SlashOption.Kind.SKILL } -> null
      commands != null -> if (isZh) "当前会话没有可用的 Harness 命令" else "No commands available"
      !context.listsCommands -> if (isZh) "当前接入方式不提供 Harness 命令" else "This connection does not provide Harness commands"
      !context.started -> if (isZh) "发送第一条消息后，可查看 Harness 返回的命令" else "Commands are listed after the first message"
      else -> if (isZh) "当前连接尚未提供命令列表" else "This connection has not supplied a command list"
    }
  }
}
