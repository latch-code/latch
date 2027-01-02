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
        // After other words the command is listed too, and goes to the start; the skill is still taken where it stands.
        XCTAssertEqual(inline.options.map(\.label), ["/audit", "$audit"])
        XCTAssertEqual(inline.options.map(\.head), [true, false])
        let option = try XCTUnwrap(inline.options.last)
        XCTAssertEqual(option.scope?.label, "项目")
        XCTAssertEqual(PhoneSlash.complete(inline, optionId: option.id, draft: "请 /aud", caret: 6, enabled: true)?.text, "请 $audit ")
        XCTAssertEqual(try search("请 /notes", list).options.map(\.label), ["/skill:notes"])
        XCTAssertEqual(try search("请 /notes", list).options.map(\.head), [true])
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

    private static let builtin = NativeJSON.object(["capabilities": .object(["permission": .object(["enforcement": .string("latch")])])])
    private static let templates: [NativeJSON] = [.object(["id": .string("check"), "name": .string("检查"),
        "content": .string("检查 $ARGUMENTS"), "scope": .object(["kind": .string("all")])])]
    private static let offered: [NativeJSON] = [.object(["name": .string("compact")]),
        .object(["name": .string("frontend-design"), "scope": .string("user"), "inline": .bool(true)]),
        .object(["name": .string("tidy-templates"), "scope": .string("user"), "inline": .bool(true)])]
    /** Chooses `label` at the caret, which is the end of the draft unless given. */
    private func choose(_ label: String, in draft: String, caret: Int? = nil, commands: [NativeJSON] = offered,
            templates: [NativeJSON] = [], context: PhoneSlashContext? = nil) throws -> PhoneSlashEdit {
        let menu = try XCTUnwrap(PhoneSlash.menu(draft, caret: caret, commands: commands, templates: templates, context: context ?? self.context))
        let option = try XCTUnwrap(menu.options.first { $0.label == label })
        return try XCTUnwrap(PhoneSlash.complete(menu, optionId: option.id, draft: draft, caret: caret ?? draft.utf16.count, enabled: true))
    }

    func testASlashWordAfterOtherWordsListsTheSameAndSaysWhatGoesToTheStart() throws {
        var live = PhoneSlashContext(bodyOpen: true, canRun: true, harness: Self.builtin)
        live.session = true; live.actions = [.model]
        live.skills = try NativeJSON.decode(Data(#"""
            [{"name":"audit","invocation":"$audit"},{"name":"notes","invocation":"/skill:notes"},
             {"name":"frontend-design","invocation":"/frontend-design"}]
            """#.utf8)).array
        let commands = Array(Self.offered.prefix(2))
        let first = try XCTUnwrap(PhoneSlash.menu("/", commands: commands, templates: Self.templates, context: live))
        let after = try XCTUnwrap(PhoneSlash.menu("先看 /", commands: commands, templates: Self.templates, context: live))
        XCTAssertEqual(after.options.map(\.label), first.options.map(\.label))
        XCTAssertEqual(after.sections, [.command, .skill, .template, .action])
        XCTAssertEqual(after.options.prefix(5).map(\.label), ["/compact", "$audit", "/skill:notes", "/frontend-design", "/check · 检查"])
        // A skill its Harness carries out anywhere stays where it is written, as its command says.
        XCTAssertEqual(after.options.prefix(5).map(\.head), [true, false, true, false, false])
        XCTAssertTrue(after.options.filter { $0.kind == .action }.allSatisfy(\.head))
        XCTAssertEqual(PhoneSlash.menu("先看 /fro", commands: commands, templates: [], context: context)?.options.map(\.head), [false])
        let missing = try XCTUnwrap(PhoneSlash.menu("先 /compact", commands: [], templates: [], context: context)?.options.first)
        XCTAssertEqual(missing.unavailable, "这个 Harness 尚不支持")
        XCTAssertTrue(missing.head)
        XCTAssertEqual(PhoneSlash.menu("先看 /", commands: [], templates: [], context: context)?.commandNotice, "当前会话没有可用的 Harness 命令")
    }

    func testWhatIsReadOnlyAsTheFirstWordGoesToTheStartAndTheWordsFollowIt() throws {
        func check(_ draft: String, _ caret: Int?, _ text: String, _ at: Int, line: UInt = #line) throws {
            let edit = try choose("/x", in: draft, caret: caret, commands: [.object(["name": .string("x")])])
            XCTAssertEqual(edit.text, "/x " + text, line: line)
            XCTAssertEqual(edit.selectionStart, 3 + at, line: line)
            XCTAssertEqual(edit.selectionEnd, edit.selectionStart, line: line)
        }
        let edit = try choose("/compact", in: "帮我总结 /comp")
        XCTAssertEqual(edit.text, "/compact 帮我总结 ")
        XCTAssertEqual(edit.selectionStart, 14)
        try check("a /x b", 4, "a b", 2)
        try check("  /x b", 4, "b", 0)
        try check("第一行\n/x\n第三行", 6, "第一行\n\n第三行", 4)
        try check("🙂 /x", nil, "🙂 ", 3)
    }

    func testWhatIsReadAnywhereStaysWhereItWasWritten() throws {
        let command = try choose("/frontend-design", in: "用 /fro")
        XCTAssertEqual(command.text, "用 /frontend-design ")
        XCTAssertEqual(command.selectionStart, 19)
        XCTAssertNil(command.between)
        var live = context
        live.skills = [.object(["name": .string("notes"), "invocation": .string("$notes")])]
        XCTAssertEqual(try choose("$notes", in: "整理今天的 /no", commands: [], context: live).text, "整理今天的 $notes ")
        live.skills = [.object(["name": .string("notes"), "invocation": .string("/skill:notes")])]
        XCTAssertEqual(try choose("/skill:notes", in: "整理今天的 /no", commands: [], context: live).text, "/skill:notes 整理今天的 ")
        let template = try choose("/check · 检查", in: "先 /che", templates: Self.templates)
        XCTAssertEqual(template.text, "先 检查 $ARGUMENTS")
        XCTAssertEqual(template.selectionEnd - template.selectionStart, 10)
        // The first word is completed in place, as before.
        XCTAssertEqual(try choose("/compact", in: "/comp 保留结论", caret: 5).text, "/compact  保留结论")
    }

    func testAPathAfterOtherWordsChoosesNothing() throws {
        // `tmp` is found in `tidy-templates` letter by letter, which lists it and chooses nothing.
        let path = try XCTUnwrap(PhoneSlash.menu("cd /tmp", commands: Self.offered, templates: [], context: context))
        XCTAssertEqual(path.options.map(\.label), ["/tidy-templates"])
        XCTAssertNil(path.initialSelection)
        XCTAssertEqual(path.moved(from: nil, down: true), 0)
        XCTAssertEqual(PhoneSlash.menu("/tmp", commands: Self.offered, templates: [], context: context)?.initialSelection, 0)
        for draft in ["用 /frontend-design", "用 /fro", "用 /design"] {
            XCTAssertEqual(PhoneSlash.menu(draft, commands: Self.offered, templates: [], context: context)?.initialSelection, 0, draft)
        }
        XCTAssertNil(PhoneSlash.menu("用 /", commands: Self.offered, templates: [], context: context)?.initialSelection)
        // A name that only holds the letters is no choice either; the initials of a Chinese name are one.
        let fetch: [NativeJSON] = [.object(["name": .string("fetch")])]
        let held = try XCTUnwrap(PhoneSlash.menu("cat /etc", commands: fetch, templates: [], context: context))
        XCTAssertEqual(held.options.map(\.label), ["/fetch"])
        XCTAssertNil(held.initialSelection)
        let review: [NativeJSON] = [.object(["id": .string("65aad3f9-54a6-43a4-a9df-ccd0bb1cb6cc"), "name": .string("代码审查"),
            "content": .string("审查这次改动。"), "scope": .object(["kind": .string("all")])])]
        XCTAssertEqual(PhoneSlash.menu("请 /dmsc", commands: [], templates: review, context: context)?.initialSelection, 0)
    }

    func testReturnKeepsTheWordsBeforeAModelAction() throws {
        var live = PhoneSlashContext(bodyOpen: true, canRun: true, harness: Self.builtin)
        live.session = true; live.actions = [.model, .new]
        func opens(_ draft: String) throws -> Bool {
            let menu = try XCTUnwrap(PhoneSlash.menu(draft, commands: [], templates: [], context: live))
            return menu.opensOnReturn(try XCTUnwrap(menu.options.first))
        }
        XCTAssertTrue(try opens("/mod"))
        XCTAssertFalse(try opens("换个便宜的 /mod"))
        XCTAssertTrue(try opens("修登录页 /new"))
        XCTAssertEqual(try choose("/model", in: "换个便宜的 /mod", commands: [], context: live).text, "/model 换个便宜的 ")
    }

    func testAQuoteBeforeTheSlashWordSurvivesTheMove() throws {
        let grant = "[conversation-ref:0a1b2c3d-0a1b-2c3d-4e5f-0a1b2c3d4e5f] 登录页 · read_conversation_reference"
        for (draft, moved) in [("先看 \(grant) 再总结 /comp", "/compact 先看 \(grant) 再总结 "),
                               ("  \(grant) 总结 /comp 谢谢", "/compact \(grant) 总结 谢谢")] {
            let shown = PhoneInputReferences(draft, collapseQuotes: true).display
            let caret = (shown as NSString).range(of: "/comp").location + 5
            let edit = try choose("/compact", in: shown, caret: caret)
            let between = PhoneInputReferences(draft, collapseQuotes: true).restore(try XCTUnwrap(edit.between))
            let result = PhoneInputReferences(between, collapseQuotes: true).restore(edit.text)
            XCTAssertEqual(result, moved)
            XCTAssertEqual(PhoneInputReferences(result, collapseQuotes: true).display, edit.text)
        }
        // A reply that opened the draft still stands on its own line, one break behind the command.
        let reply = "[引用回复 s1/m1@12345678]\n> 原文\n\n", draft = PhoneInputReferences(reply + "总结 /comp", collapseQuotes: true)
        let edit = try choose("/compact", in: draft.display)
        let between = PhoneInputReferences(draft.restore(try XCTUnwrap(edit.between)), collapseQuotes: true)
        XCTAssertEqual(between.restore(edit.text), "/compact \n" + reply + "总结 ")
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
