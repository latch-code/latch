import XCTest
@testable import LatchNativeCore

/** A long list from an external Harness, as a project with many plugins reports it. */
final class PhoneSlashListTests: XCTestCase {
    private let commands: [NativeJSON] = (0..<300).map { index in
        let scopes = ["", "project", "user", "plugin", "mcp"]
        var fields: [String: NativeJSON] = ["name": .string("tool-\(index)"), "description": .string("第 \(index) 项"),
            "aliases": .array([.string("Shortcut\(index)")]), "inputHint": .string("参数 \(index)")]
        if index >= 60 { fields["scope"] = .string(scopes[index / 60]) }
        return .object(fields)
    } + [.object(["name": .string("newer"), "scope": .string("somewhere-new"), "aliases": .string("tool-1")])]
    private var context: PhoneSlashContext {
        var value = PhoneSlashContext(bodyOpen: true, canRun: true, harness: .null)
        value.session = true
        return value
    }
    private func menu(_ draft: String) throws -> PhoneSlashMenu {
        try XCTUnwrap(PhoneSlash.menu(draft, commands: commands, templates: [], context: context))
    }

    func testOneHiddenNameCannotRemoveTheOtherPublicSkills() throws {
        var live = context
        live.skills = try NativeJSON.decode(Data(#"""
            [{"name":"a\u200Bb","invocation":"/a\u200Bb"},{"name":"check","invocation":"/check"}]
            """#.utf8)).array
        func labels() throws -> [String] {
            try XCTUnwrap(PhoneSlash.menu("/", commands: [], templates: [], context: live)).options.map(\.label)
        }
        XCTAssertEqual(try labels(), ["/check"])
        live.skills.append(.object(["name": .string("bad"), "invocation": .string("/bad"), "path": .string("private")]))
        XCTAssertEqual(try labels(), [])
    }

    func testSkillsKeepTheirNativeInvocationAndCommandAliases() throws {
        var live = context
        live.skills = try NativeJSON.decode(Data(#"""
            [{"name":"audit","invocation":"$audit","scope":"project"},
             {"name":"notes","invocation":"/skill:notes","scope":"user"},
             {"name":"compact","invocation":"/compact","scope":"temporary"}]
            """#.utf8)).array
        let list = try NativeJSON.decode(Data(#"""
            [{"name":"audit"},{"name":"skill:notes","description":"读取说明"},
             {"name":"compact","aliases":["shrink"],"inputHint":"保留"}]
            """#.utf8)).array
        func search(_ text: String, _ commands: [NativeJSON] = []) throws -> PhoneSlashMenu {
            try XCTUnwrap(PhoneSlash.menu(text, commands: commands, templates: [], context: live))
        }
        let all = try search("/", list)
        XCTAssertEqual(all.sections, [.command, .skill])
        XCTAssertEqual(all.options.map(\.label), ["/audit", "$audit", "/skill:notes", "/compact"])
        XCTAssertEqual(try search("/说明", list).options.first?.label, "/skill:notes")
        XCTAssertEqual(try search("/compact").options.map(\.kind), [.skill])
        XCTAssertNil(try search("/").commandNotice)
        let inline = try search("请 /aud", list)
        XCTAssertTrue(try search("请 /nothing", list).offersInlineSkills)
        XCTAssertFalse(all.offersInlineSkills)
        let option = try XCTUnwrap(inline.options.first)
        XCTAssertEqual(option.scope?.label, "项目")
        XCTAssertEqual(PhoneSlash.complete(inline, optionId: option.id, draft: "请 /aud", caret: 6, enabled: true)?.text, "请 $audit ")
        XCTAssertTrue(try search("请 /notes", list).options.isEmpty)
        let synonym = try XCTUnwrap(search("/shrink", list).options.first)
        XCTAssertEqual(synonym.alias, "shrink")
        XCTAssertEqual(synonym.inputHint, "保留")
        live.skills = [.object(["name": .string("bad"), "invocation": .string("/different")])]
        XCTAssertTrue(try search("/").options.isEmpty)
        live.skills = [.object(["name": .string("bad"), "invocation": .string("/bad"), "path": .string("private")])]
        XCTAssertTrue(try search("/").options.isEmpty)
        let alias: NativeJSON = .object(["name": .string("shorten"), "aliases": .array([.string("compact")])])
        XCTAssertEqual(try search("/compact", [alias]).options.map(\.label), ["/shorten"])
    }

    func testAnOpenMenuListsAllInTheHostsOrderWithTheirScopes() throws {
        let options = try menu("/").options
        XCTAssertEqual(options.map(\.label), (0..<300).map { "/tool-\($0)" } + ["/newer"])
        XCTAssertEqual([0, 60, 120, 180, 240, 300].map { options[$0].scope?.label }, [nil, "项目", "个人", "插件", "MCP", nil])
        XCTAssertTrue(options.allSatisfy { $0.alias == nil })
    }

    func testASearchFindsAnotherNameAndSaysWhichOne() throws {
        let found = try menu("/shortcut250").options
        XCTAssertEqual(found.map(\.label), ["/tool-250"])
        XCTAssertEqual(found.first?.alias, "Shortcut250")
        XCTAssertNil(try menu("/tool-250").options.first?.alias)
        let edit = PhoneSlash.complete(try menu("/shortcut250"), optionId: try XCTUnwrap(found.first).id, draft: "/shortcut250", caret: 12, enabled: true)
        XCTAssertEqual(edit?.text, "/tool-250 ")
    }

    func testARefusedCommandIsExplainedInTheHostsWords() throws {
        let body = Data(#"{"error":"command-refused","message":"/logout 会退出登录，没有发送。","command":"logout","why":"account"}"#.utf8)
        let refusal = try XCTUnwrap(NativeHostRefusal.parse(status: 409, body: body))
        XCTAssertTrue(refusal.explainsQueueFailure(.busy))
        XCTAssertEqual(refusal.message, "/logout 会退出登录，没有发送。")
    }

    func testWhatOnlyTheHostKnowsIsSaidInItsWords() throws {
        for code in ["harness-version-unsupported", "queue-timed"] {
            let body = Data(#"{"error":"\#(code)","message":"这个 Harness 需要 2.0 或更高版本（当前 1.9）。"}"#.utf8)
            XCTAssertTrue(try XCTUnwrap(NativeHostRefusal.parse(status: 409, body: body)).explainsQueueFailure(.unsupported))
        }
    }

    func testTheHintFollowsAnotherNameToo() {
        XCTAssertEqual(PhoneSlash.inputHint("TOOL-7", commands: commands), "参数 7")
        XCTAssertEqual(PhoneSlash.inputHint("shortcut7", commands: commands), "参数 7")
        XCTAssertNil(PhoneSlash.inputHint("short", commands: commands))
    }
}
