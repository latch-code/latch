package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionConfigTest {
  private fun detail(json: String) = SessionConfig.read(Json.parseToJsonElement(json).jsonObject)

  private val options = """[
    {"category":"model","id":"model_id","currentValue":"a","options":[
      {"value":"a","name":"Alpha","group":"  Team   A "},{"value":"b","name":"Beta","group":"Team B"},
      {"value":"b","name":"Duplicated"},{"value":"locked","name":"Locked","unavailable":"Not available"}]},
    {"category":"thought_level","id":"reasoning","source":"launch","currentValue":"high","options":[
      {"value":"high","name":"High"},{"value":"low","name":"Low"}]},
    {"category":"mode","id":"approval","currentValue":"ask","options":[
      {"value":"full"},{"value":"custom","name":"Custom"},{"value":"safe","name":"Look"},
      {"value":"rules"},{"value":"ask","name":"Default"},{"value":"judge"}]}]"""

  private val summary = """{"id":"s1","harnessId":"codex","account":"work","level":"L3","mode":"agent"}"""
  private val choices = """[{"configId":"model_id","value":"b"},{"configId":"~mode","value":"full"}]"""

  @Test fun shownValuesComeFromTheHostAndOnlyValidHeldChoicesOverrideThem() {
    val config = detail("""{"summary":$summary,"config":$options,"startChoices":$choices}""")!!
    val model = config.controls.single { it.kind == SessionConfig.Kind.MODEL }
    assertEquals("work", config.account)
    assertEquals(listOf("Alpha", "Beta", "Locked"), model.rows.map { it.name })
    assertEquals(listOf("Team A", "Team B", null), model.rows.map { it.group })
    assertEquals("b", model.current)
    assertEquals("full", config.controls.single { it.kind == SessionConfig.Kind.PERMISSION }.current)
    assertTrue(config.controls.single { it.kind == SessionConfig.Kind.THINKING }.launch)
    assertNull(config.choose("model_id", "locked"))
    assertNull(config.choose("model_id", "b"))
    assertNull(config.choose("reasoning", "other"))
    assertEquals("high", config.choose("reasoning", "high")?.value)
    assertEquals("a", config.choose("model_id", "a")?.value)
    for (held in listOf("""[{"configId":"model_id","value":"absent"}]""",
      """[{"configId":"model_id","value":"b"},{"configId":"bad","value":1}]""")) {
      val original = detail("""{"summary":$summary,"config":$options,"startChoices":$held}""")!!
      assertEquals("a", original.controls.single { it.id == "model_id" }.current)
    }
    assertNull(detail("""{"summary":$summary}"""))
  }

  @Test fun theLadderKeepsTheCurrentModeAndWarnsAboutUnclassifiedAndNeverAsk() {
    val config = detail("""{"summary":$summary,"config":$options,"startChoices":[{"configId":"~mode","value":"safe"}],
      "permission":{"knownModes":["safe","ask","judge","rules","full"],"modeTiers":{
        "safe":{"tier":"plan"},"ask":{"tier":"ask"},"rules":{"tier":"rule"},
        "judge":{"tier":"model"},"full":{"tier":"never","name":"Always","sets":"all"}}}}""")!!
    val mode = config.controls.single { it.kind == SessionConfig.Kind.PERMISSION }
    assertEquals(listOf("safe","ask","rules","judge","full","custom"), mode.rows.map { it.value })
    assertEquals(listOf("safe","ask","full"), mode.rows.filterNot { it.more }.map { it.value })
    assertEquals("Look", mode.selected?.name)
    assertEquals("Look", mode.selected?.label(zh = true))
    assertEquals("Default", mode.rows.single { it.value == "ask" }.label(zh = false))
    assertEquals("按规则放行", mode.rows.single { it.value == "rules" }.label(zh = true))
    assertEquals("Model decides", mode.rows.single { it.value == "judge" }.label(zh = false))
    assertEquals("Always", mode.rows.single { it.value == "full" }.label(zh = true))
    assertEquals(listOf("Always","Custom"), mode.rows.filter { it.amber }.map { it.name })
    assertTrue(mode.rows.last().unclassified)
    assertFalse(config.allows(mode, mode.rows.last(), run = false, approve = true, elevated = true))
    assertTrue(config.allows(mode, mode.rows.last(), run = true, approve = false, elevated = false))
    val chat = detail("""{"summary":{"id":"s1","harnessId":"codex","level":"L3","mode":"chat"},"config":$options}""")!!
    assertFalse(chat.controls.any { it.kind == SessionConfig.Kind.PERMISSION })
    val drift = detail("""{"summary":$summary,"permission":{"drift":{}},"config":$options}""")!!
    assertNull(drift.choose("approval", "full"))
  }

  @Test fun builtinApprovalLevelsNeedTheCorrespondingScopes() {
    val config = detail("""{"summary":{"id":"s1","harnessId":"standard","generalChat":true,"mode":"agent"},
      "config":[{"id":"mode","category":"mode","currentValue":"ask",
        "options":[{"value":"plan"},{"value":"ask"},{"value":"rule"},{"value":"model"},{"value":"never"},{"value":"new"}]}]}""")!!
    val mode = config.controls.single()
    assertTrue(mode.rows.single { it.value == "never" }.amber)
    assertEquals("Never ask", mode.rows.single { it.value == "never" }.label(zh = false))
    assertEquals("先问你", mode.selected?.label(zh = true))
    fun allowed(approve: Boolean, elevated: Boolean) = mode.rows.filter { config.allows(mode, it, true, approve, elevated) }.map { it.value }
    assertEquals(listOf("plan","ask"), allowed(false, true))
    assertEquals(listOf("plan","ask","rule"), allowed(true, false))
    assertEquals(listOf("plan","ask","rule","model","never"), allowed(true, true))
  }

  @Test fun limitAndEscapeDisplayedOptionsWithoutChangingTheValueSentOrLeakingItToTheIndex() {
    val rows = (1..501).joinToString(",") { """{"value":"v$it","name":"Label\u202e$it"}""" }
    val config = detail("""{"summary":$summary,"config":[{"category":"model","id":"model","currentValue":"v1","options":[$rows]}]}""")!!
    assertEquals(500, config.controls.single().rows.size)
    assertFalse(config.controls.single().rows[1].name.contains('\u202e'))
    assertNull(config.choose("model", "v501"))
    val change = config.choose("model", "v500")!!
    val saved = change.pending("Pending")
    assertEquals("/link/api/tasks/s1/config", saved.path)
    assertEquals("""{"configId":"model","value":"v500","requestId":"${saved.requestId}"}""", saved.bodyJson)
    assertEquals("""{"configId":"model","value":"v500"}""", change.body(check = true).toString())
    val restored = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(saved))!!
    assertEquals(change, ConfigChange.restore(restored))
    assertNull(ConfigChange.restore(restored.metadataIndexCopy()))
    assertNull(ConfigChange.restore(restored.copy(sessionId = "other")))
    assertNull(ConfigChange.restore(restored.copy(requestId = "different")))
    assertNull(ConfigChange.restore(restored.copy(bodyJson = """{"configId":"model","value":"v1"}""")))
    assertNull(SessionSend.restore(restored))
  }

  @Test fun aSettingAloneRefreshesTheControlsButLiveTextDoesNot() {
    val gate = ConversationProjectionGate()
    fun change(fields: String) = gate.begin(Json.parseToJsonElement("""{"summary":$summary,"config":$options,$fields}""").jsonObject)
    assertTrue(change(""""liveText":"a"""") != null)
    assertNull(change(""""liveText":"ab""""))
    assertTrue(change(""""startChoices":$choices""") != null)
    assertTrue(change(""""startChoices":$choices,"permission":{"knownModes":["ask"]}""") != null)
  }
}
