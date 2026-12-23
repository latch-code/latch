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

    @Test func sliderDomainsAreAlwaysDrawable() throws {
        #expect(LatchUISliderDomain(min: 200, max: nil, step: nil) == nil)
        #expect(LatchUISliderDomain(min: nil, max: -5, step: nil) == nil)
        #expect(LatchUISliderDomain(min: 50, max: 2, step: 1) == nil)
        #expect(LatchUISliderDomain(min: 50, max: 50, step: 1) == nil)
        for bad in [Double.nan, .infinity, -.infinity] {
            #expect(LatchUISliderDomain(min: bad, max: 10, step: 1) == nil)
            #expect(LatchUISliderDomain(min: 0, max: bad, step: 1) == nil)
        }
        #expect(LatchUISliderDomain(min: -1e308, max: 1e308, step: 1) == nil)

        let plain = try #require(LatchUISliderDomain(min: nil, max: nil, step: nil))
        #expect(plain.bounds == 0...100)
        #expect(plain.step == 1)
        let given = try #require(LatchUISliderDomain(min: -2, max: 3, step: 0.25))
        #expect(given.bounds == -2...3)
        #expect(given.step == 0.25)
        #expect(LatchUISliderDomain(min: 0, max: 1_000_000, step: 1)?.step == 1)

        #expect(LatchUISliderDomain(min: 0, max: 0.5, step: nil)?.step == 0.5)
        #expect(LatchUISliderDomain(min: 0, max: 10, step: 11)?.step == 10)
        for bad in [0, -1, Double.nan, .infinity, -.infinity] {
            #expect(LatchUISliderDomain(min: 0, max: 10, step: bad)?.step == 1)
            #expect(LatchUISliderDomain(min: 0, max: 0.5, step: bad)?.step == 0.5)
        }
        // More steps than SwiftUI can count.
        #expect(LatchUISliderDomain(min: 0, max: 1e19, step: 1)?.step == 1e13)
        #expect(LatchUISliderDomain(min: 0, max: 1e6, step: 0.0001)?.step == 1)
        let tiny = try #require(LatchUISliderDomain(min: 0, max: .leastNonzeroMagnitude, step: 1))
        #expect(tiny.step == .leastNonzeroMagnitude)

        #expect(given.clamp(nil) == -2)
        #expect(given.clamp(.nan) == -2)
        #expect(given.clamp(-9) == -2)
        #expect(given.clamp(1.5) == 1.5)
        #expect(given.clamp(9) == 3)
        #expect(given.clamp(.infinity) == 3)
    }

    @Test func streamedRangePrefixesKeepTheRestOfTheDocument() throws {
        func blocks(_ source: String) throws -> [LatchUIBlock] {
            guard case let .declarative(document) = LatchUIParser.parseStreaming(language: "latch-ui", partialSource: source).document else { return [] }
            return document.blocks
        }
        func domain(_ block: LatchUIBlock?) throws -> LatchUISliderDomain? {
            switch block {
            case let .form(form, _):
                let field = try #require(form.fields.first)
                return LatchUISliderDomain(min: field.min, max: field.max, step: field.step)
            case let .controls(items, _):
                guard case let .slider(_, _, min, max, step, _) = try #require(items.first) else { return nil }
                return LatchUISliderDomain(min: min, max: max, step: step)
            default: return nil
            }
        }
        let form = #"{"blocks":[{"type":"text","text":"Hi"},{"type":"form","fields":[{"type":"range","label":"Size","min":50,"max":200"#
        // The digits of `max` arrive one by one: 2, 20, 200.
        let first = try blocks(String(form.dropLast(2)))
        #expect(first.count == 2)
        #expect(try domain(first.last) == nil)
        #expect(try domain(blocks(String(form.dropLast())).last) == nil)
        #expect(try domain(blocks(form).last)?.bounds == 50...200)

        let controls = #"{"blocks":[{"type":"text","text":"Hi"},{"type":"controls","items":[{"type":"slider","bind":"x","label":"X","min":0,"max":0.5"#
        #expect(try domain(blocks(controls).last)?.step == 0.5)
        #expect(try domain(blocks(controls + #","step":0.1"#).last)?.step == 0.1)

        // A finished range without a span keeps its document too, and its field.
        let finished = #"{"blocks":[{"type":"form","fields":[{"type":"range","label":"Size","min":200}]},{"type":"text","text":"Hi"}]}"#
        guard case let .declarative(document) = LatchUIParser.parseFence(language: "latch-ui", source: finished) else {
            Issue.record("Expected declarative document")
            return
        }
        #expect(document.blocks.count == 2)
        #expect(try domain(document.blocks.first) == nil)
    }

    @Test func formatsAnyNumberWithoutOverflow() {
        for (value, one, two) in [(0, "0", "0"), (-0.0, "0", "0"), (42, "42", "42"), (-7, "-7", "-7"), (1.25, "1.2", "1.25"), (-3.5, "-3.5", "-3.50"),
                                  (999_999_999_999_999, "999999999999999", "999999999999999")] as [(Double, String, String)] {
            #expect(LatchUIStateValue.numberText(value, decimals: 1) == one)
            #expect(LatchUIStateValue.numberText(value) == two)
            #expect(LatchUIStateValue.number(value).displayString == two)
        }
        let grown = LatchUIExpression.resolveChartNumber(fallback: 0, expr: "pow(10, 20)", state: [:])
        #expect(grown == 1e20)
        #expect(LatchUIStateValue.numberText(grown, decimals: 1) == "100000000000000000000.0")
        #expect(LatchUIStateValue.numberText(-1e20) == "-100000000000000000000.00")
        #expect(LatchUIStateValue.numberText(.greatestFiniteMagnitude).hasSuffix(".00"))
        for value in [Double.nan, .infinity, -.infinity] {
            #expect(LatchUIStateValue.numberText(value) == "0")
            #expect(LatchUIStateValue.numberText(value, decimals: 1) == "0")
        }
    }
}
