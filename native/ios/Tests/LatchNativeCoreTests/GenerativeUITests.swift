import Foundation
import Testing
@testable import LatchNativeCore

struct GenerativeUITests {
    @Test func acceptsUntitledCardsAndLegacyExpressionDelimiters() throws {
        let source = #"{"state":{"rate":3},"blocks":[{"type":"text","text":"Hi"}]}"#
        let document = try #require(LatchUIParser.parseFence(language: "latch-ui", source: source))
        #expect(document.title == nil)
        #expect(LatchUIParser.parseStreaming(language: "latch-ui", partialSource: source).document == document)
        let tool = try NativeJSON.decode(Data(source.utf8))
        #expect(LatchUIParser.decodeDocument(from: tool) == document)
        let state = ["rate": LatchUIStateValue.number(3)]
        #expect(LatchUIExpression.resolveChartNumber(fallback: 0, expr: "{{ rate * 2 }}", state: state) == 6)
        #expect(LatchUIExpression.evaluateCondition(" {{ rate < 5 }} ", state: state))
        #expect(!LatchUIExpression.evaluateCondition("{{ rate > 5 }}", state: state))
        #expect(LatchUIExpression.evaluate("{{rate}} {{rate}}", state: state) == nil)
        #expect(LatchUIParser.parseFence(language: "latch-widget", source: #"{"summary":"Hi","html":"Hello"}"#) == nil)
    }

    @Test func parsesDeclarativeDocumentAndEvaluatesReactiveExpressions() throws {
        let json = """
        {
          "title": "Cost Estimator",
          "state": { "seats": 10, "annual": true },
          "blocks": [
            { "type": "controls", "items": [{ "type": "slider", "bind": "seats", "label": "Seats", "min": 1, "max": 100 }] },
            { "type": "metrics", "items": [{ "label": "Total", "value": "${{ fmt(seats * (annual ? 12 : 15)) }}" }] },
            { "type": "callout", "when": "annual == true", "tone": "ok", "text": "20% off" }
          ]
        }
        """
        let doc = try #require(LatchUIParser.parseFence(language: "latch-ui", source: json))
        guard case let .declarative(decl) = doc else {
            Issue.record("Expected declarative document")
            return
        }
        #expect(decl.title == "Cost Estimator")
        #expect(decl.blocks.count == 3)

        var state = decl.state
        #expect(LatchUIExpression.resolveTemplate("${{ fmt(seats * (annual ? 12 : 15)) }}", state: state) == "$120")
        #expect(LatchUIExpression.evaluateCondition("annual == true", state: state) == true)

        state["seats"] = .number(50)
        state["annual"] = .bool(false)
        #expect(LatchUIExpression.resolveTemplate("${{ fmt(seats * (annual ? 12 : 15)) }}", state: state) == "$750")
        #expect(LatchUIExpression.evaluateCondition("annual == true", state: state) == false)
    }

    @Test func progressivelyParsesStreamingPartialJsonAndDropsIncompleteTrailingBlock() throws {
        let partial = #"{"title":"Live","blocks":[{"type":"metrics","items":[{"label":"Pass","value":"12"}]},{"type":"facts","items":[{"label":"St"#
        let result = LatchUIParser.parseStreaming(language: "latch-ui", partialSource: partial)
        #expect(result.title == "Live")
        let doc = try #require(result.document)
        guard case let .declarative(decl) = doc else {
            Issue.record("Expected declarative document")
            return
        }
        #expect(decl.blocks.count == 1)
    }

    @Test func rejectsUnsafeUrlsPathTraversalPrototypeKeysAndDetectsSecrets() {
        let badUrl = #"{"title":"Bad","blocks":[{"type":"actions","items":[{"label":"Go","action":{"type":"open-url","url":"javascript:alert(1)"}}]}]}"#
        #expect(LatchUIParser.parseFence(language: "latch-ui", source: badUrl) == nil)

        let badPath = #"{"title":"Bad","blocks":[{"type":"actions","items":[{"label":"Read","action":{"type":"open-file","path":"../../etc/passwd"}}]}]}"#
        #expect(LatchUIParser.parseFence(language: "latch-ui", source: badPath) == nil)

        #expect(LatchUIExpression.evaluate("__proto__", state: [:]) == nil)
        #expect(LatchUIExpression.evaluate("constructor", state: [:]) == nil)
        let fakeToken = "sk-" + String(repeating: "a", count: 24)
        #expect(LatchUIParser.containsSecret(fakeToken) == true)
        #expect(LatchUIParser.containsSecret("normal message") == false)
    }

    @Test func emitsStandaloneUiBlockInPhoneConversationBlocks() throws {
        let uiMsg = try NativeJSON.decode(Data(#"{"id":"tool:ui1","role":"tool","tool":{"ui":{"title":"Chart","blocks":[{"type":"text","text":"Hi"}]}}}"#.utf8))
        let turn = PhoneTurn(id: "u1", user: nil, replies: [uiMsg])
        let blocks = PhoneConversation.blocks(turn, settled: true, includeWork: false)
        #expect(blocks.count == 1)
        if case let .ui(msg) = blocks.first {
            #expect(msg["id"].string == "tool:ui1")
        } else {
            Issue.record("Expected standalone .ui block")
        }
    }

    @Test func supportsReactiveChartsDiffSelectBindAndRowLevelStreamingSalvage() throws {
        let json = """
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
        """
        let doc = try #require(LatchUIParser.parseFence(language: "latch-ui", source: json))
        guard case let .declarative(decl) = doc else {
            Issue.record("Expected declarative document")
            return
        }
        #expect(decl.id == "sim-1")
        #expect(decl.blocks.count == 3)
        if case let .chart(.barRows(_, _, rows), _) = decl.blocks[0] {
            let v = LatchUIExpression.resolveChartNumber(fallback: rows[0].value, expr: rows[0].valueExpr, state: decl.state)
            #expect(v == 100)
        } else {
            Issue.record("Expected barRows chart")
        }

        // Row-level streaming salvage keeps completed leading rows inside a still-streaming table.
        let streamingTable = #"{"title":"Rows","blocks":[{"type":"table","columns":[{"key":"name","label":"Name"}],"rows":[{"name":"a"},{"name":"b"},{"na"#
        let streamed = LatchUIParser.parseStreaming(language: "latch-ui", partialSource: streamingTable)
        guard case let .declarative(partialDoc) = streamed.document,
              case let .table(_, _, rows, _, _, _, _, _) = partialDoc.blocks.first else {
            Issue.record("Expected salvaged partial table")
            return
        }
        #expect(rows.count == 2)
    }
}
