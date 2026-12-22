package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GenerativeUiTest {
  @Test
  fun acceptsUntitledCardsAndLegacyExpressionDelimiters() {
    val source = """{"state":{"rate":3},"blocks":[{"type":"text","text":"Hi"}]}"""
    val doc = LatchUiParser.parseFence("latch-ui", source) as LatchUiDocument.Declarative
    assertNull(doc.title)
    assertEquals(doc, LatchUiParser.parseStreaming("latch-ui", source).document)
    val msg = Json.parseToJsonElement("""{"id":"tool:ui1","role":"tool","tool":{"ui":$source}}""") as JsonObject
    assertEquals(doc, TranscriptTurnProjector.projectMessages(listOf(msg)).single().uiCards.single().document)
    assertEquals(6.0, LatchUiExpression.resolveChartNumber(0.0, "{{ rate * 2 }}", doc.state), 0.001)
    assertTrue(LatchUiExpression.evaluateCondition(" {{ rate < 5 }} ", doc.state))
    assertFalse(LatchUiExpression.evaluateCondition("{{ rate > 5 }}", doc.state))
    assertNull(LatchUiExpression.evaluate("{{rate}} {{rate}}", doc.state))
    assertNull(LatchUiParser.parseFence("latch-widget", """{"summary":"Hi","html":"Hello"}"""))
  }

  @Test
  fun parsesDeclarativeDocumentAndEvaluatesReactiveExpressions() {
    val json = """
      {
        "title": "Cost Estimator",
        "state": { "seats": 10, "annual": true },
        "blocks": [
          { "type": "controls", "items": [{ "type": "slider", "bind": "seats", "label": "Seats", "min": 1, "max": 100 }] },
          { "type": "metrics", "items": [{ "label": "Total", "value": "${'$'}{{ fmt(seats * (annual ? 12 : 15)) }}" }] },
          { "type": "callout", "when": "annual == true", "tone": "ok", "text": "20% off" }
        ]
      }
    """.trimIndent()
    val doc = LatchUiParser.parseFence("latch-ui", json) as? LatchUiDocument.Declarative
    assertNotNull(doc)
    assertEquals("Cost Estimator", doc!!.title)
    assertEquals(3, doc.blocks.size)

    val state = doc.state.toMutableMap()
    assertEquals("\$120", LatchUiExpression.resolveTemplate("\${{ fmt(seats * (annual ? 12 : 15)) }}", state))
    assertTrue(LatchUiExpression.evaluateCondition("annual == true", state))

    state["seats"] = LatchUiStateValue.Num(50.0)
    state["annual"] = LatchUiStateValue.Bool(false)
    assertEquals("\$750", LatchUiExpression.resolveTemplate("\${{ fmt(seats * (annual ? 12 : 15)) }}", state))
    assertFalse(LatchUiExpression.evaluateCondition("annual == true", state))
  }

  @Test
  fun progressivelyParsesPartialStreamingJsonAndKeepsStableRichBlockKey() {
    val partial = """{"title":"Live","blocks":[{"type":"metrics","items":[{"label":"Pass","value":"12"}]},{"type":"facts","items":[{"label":"St"""
    val streamed = LatchUiParser.parseStreaming("latch-ui", partial)
    assertEquals("Live", streamed.title)
    val doc = streamed.document as? LatchUiDocument.Declarative
    assertNotNull(doc)
    assertEquals(1, doc!!.blocks.size)

    val streamSession = StreamingMarkdownSession("turn-1")
    val first = streamSession.parseIncremental("```latch-ui\n$partial")
    val second = streamSession.parseIncremental("```latch-ui\n{\"title\":\"Live\",\"blocks\":[{\"type\":\"text\",\"text\":\"Done\"}]}\n```")
    val b1 = first.single() as RichBlock.GenerativeUi
    val b2 = second.single() as RichBlock.GenerativeUi
    assertFalse(b1.closed)
    assertTrue(b2.closed)
    assertEquals(b1.stableKey, b2.stableKey)
  }

  @Test
  fun rejectsUnsafeActionsPrototypeAccessAndDetectsSecrets() {
    val badUrl = """{"title":"Bad","blocks":[{"type":"actions","items":[{"label":"Go","action":{"type":"open-url","url":"javascript:alert(1)"}}]}]}"""
    assertNull(LatchUiParser.parseFence("latch-ui", badUrl))

    val badPath = """{"title":"Bad","blocks":[{"type":"actions","items":[{"label":"Read","action":{"type":"open-file","path":"../secret.txt"}}]}]}"""
    assertNull(LatchUiParser.parseFence("latch-ui", badPath))

    assertNull(LatchUiExpression.evaluate("__proto__", emptyMap()))
    assertNull(LatchUiExpression.evaluate("constructor", emptyMap()))
    val fakeToken = "sk-" + "a".repeat(24)
    assertTrue(LatchUiParser.containsSecret(fakeToken))
    assertFalse(LatchUiParser.containsSecret("ordinary prompt text"))
  }

  @Test
  fun projectsStandaloneToolUiCardInTurnProjector() {
    val msg = Json.parseToJsonElement(
      """{"id":"tool:ui1","role":"tool","tool":{"ui":{"title":"Build Matrix","blocks":[{"type":"text","text":"All green"}]}}}""",
    ) as JsonObject
    val turns = TranscriptTurnProjector.projectMessages(listOf(msg))
    assertEquals(1, turns.size)
    assertEquals(1, turns[0].uiCards.size)
    assertEquals("Build Matrix", turns[0].uiCards[0].document?.title)
  }

  @Test
  fun supportsReactiveChartsDiffSelectBindAndRowLevelStreamingSalvage() {
    val json = """
      {
        "id": "sim-1",
        "title": "Live Sim",
        "state": { "scale": 2, "picked": "api" },
        "blocks": [
          { "type": "chart", "variant": "bar-rows", "rows": [{ "label": "API", "valueExpr": "scale * 50" }] },
          { "type": "table", "selectBind": "picked", "columns": [{ "key": "id", "label": "ID" }], "rows": [{ "id": "api" }] },
          { "type": "diff", "path": "src/app.ts", "oldText": "const a = 1", "newText": "const a = 2" }
        ]
      }
    """.trimIndent()
    val doc = LatchUiParser.parseFence("latch-ui", json) as? LatchUiDocument.Declarative
    assertNotNull(doc)
    assertEquals("sim-1", doc!!.id)
    assertEquals(3, doc.blocks.size)
    val chartBlock = (doc.blocks[0] as LatchUiBlock.Chart).chart as LatchUiChart.BarRows
    assertEquals(100.0, LatchUiExpression.resolveChartNumber(chartBlock.rows[0].value, chartBlock.rows[0].valueExpr, doc.state), 0.001)

    val streamingTable = """{"title":"Rows","blocks":[{"type":"table","columns":[{"key":"name","label":"Name"}],"rows":[{"name":"a"},{"name":"b"},{"na"""
    val streamed = LatchUiParser.parseStreaming("latch-ui", streamingTable)
    val partialDoc = streamed.document as? LatchUiDocument.Declarative
    assertNotNull(partialDoc)
    val table = partialDoc!!.blocks.first() as LatchUiBlock.Table
    assertEquals(2, table.rows.size)
  }
}
