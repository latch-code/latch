import Foundation
import LatchNativeCore

/**
 * A transcript of 48 settled turns while the last one streams a Markdown reply, ten deltas a second, each applied as a
 * Host body publication is (`PhoneModel.stagePublishedDetail`). `stream-bench` starts the reply, so settled turns stay on
 * screen beside it (`stream-bench-side` with side questions on, as a Code session has them); `stream-bench-long` grows a reply already six kilobytes long, for parsing. With `-LatchRenderProbe`,
 * `RenderProbe` counts body evaluations over eight seconds of streaming, then while the run ends and the reply settles,
 * and writes them to the app's tmp directory. `stream-bench-tools` runs one command a second instead of streaming prose:
 * its row appears, prints twenty times a second and ends, and the phase goes back to the model.
 */
@MainActor enum StreamBench {
    static let session = "ses_review"
    private static let settledTurns = 48
    private static let closingWords = "本次核对已完成。"
    private static weak var liveLayout: AnyObject?
    private static var displayedBytes = 0

    /** This fixture only appends. The old live leaf can update once as its overlay is cleared at commit. */
    static func observeReply(session: String, message: String?, bytes: Int) {
        guard RenderProbe.nonce != nil, session == self.session, message == "live-reply" else { return }
        if bytes < displayedBytes { RenderProbe.note("reply.regressed") }
        displayedBytes = bytes
    }

    /** Check that the committed suffix is drawn as rich text by the same view that was streaming. */
    static func observeLayout(_ layout: AnyObject, text: String, blocks: [PhoneRichBlock], streaming: Bool) {
        guard RenderProbe.nonce != nil, text.utf8.count > 12_000 else { return }
        if streaming {
            liveLayout = layout
        } else if text.hasSuffix(closingWords) {
            if liveLayout !== layout { RenderProbe.note("reply.remounted") }
            if case .text(let first) = blocks.first, case .heading = first.kind,
               case .text(let last) = blocks.last, String(last.content.characters) == closingWords {
                RenderProbe.note("final.formatted")
            }
        }
    }
    private static let stamp: ISO8601DateFormatter = {
        let value = ISO8601DateFormatter(); value.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return value
    }()

    static func stage(_ model: PhoneModel, long: Bool) {
        displayedBytes = 0
        model.tab = .code
        model.sessionId = session
        let start = long ? 1_500 : 30
        var detail = transcript(start: start)
        model.stagePublishedDetail(detail, session: session)
        Task { @MainActor in
            // The first layout of a long transcript, then one warm second of streaming before counting.
            try? await Task.sleep(for: .seconds(2))
            let chunk = long ? 160 : 6, warm = 10, counted = 80
            var reply = Array(replyText.utf8), offset = start, revision = 100
            @MainActor func tick() {
                offset = min(reply.count, offset + chunk)
                revision += 1
                detail = delta(detail, text: String(decoding: whole(reply, upTo: offset), as: UTF8.self), revision: revision)
                model.stagePublishedDetail(detail, session: session)
            }
            for _ in 0..<warm { tick(); try? await Task.sleep(for: .milliseconds(100)) }
            RenderProbe.start()
            let started = ContinuousClock.now
            for _ in 0..<counted { tick(); try? await Task.sleep(for: .milliseconds(100)) }
            let elapsed = ContinuousClock.now - started
            let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
            RenderProbe.finish(seconds: seconds, ticks: counted, settledTurns: settledTurns, replyBytes: offset)
            // The run ends: the reply joins the messages under its streamed ID, as the Host commits it.
            detail = committed(detail, addingSuffix: long)
            model.stagePublishedDetail(detail, session: session)
            try? await Task.sleep(for: .milliseconds(1500))
            if long {
                await measureSharedParse()
                measureSummaryReads()
            }
            RenderProbe.settled()
            reply = []
        }
    }

    static func stageTools(_ model: PhoneModel) {
        displayedBytes = 0
        model.tab = .code
        model.sessionId = session
        var detail = transcript(start: 0)
        model.stagePublishedDetail(detail, session: session)
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            let perStep = 20, warm = 20, counted = 160
            var tick = 0, printed = 0
            @MainActor func advance() {
                let step = tick / perStep, phase = tick % perStep
                var output = ""
                for line in 0..<min(phase, perStep - 2) { output += "[\(step)] 第 \(line + 1) 项检查通过\n" }
                printed = output.utf8.count
                // The last tick of a step changes only the phase: the command has ended and the model goes on.
                detail = toolStep(detail, id: "bench-tool-\(step)", output: output, running: phase < perStep - 2,
                                  activity: phase < perStep - 1 ? "command" : "model", revision: 100 + tick)
                model.stagePublishedDetail(detail, session: session)
                tick += 1
            }
            for _ in 0..<warm { advance(); try? await Task.sleep(for: .milliseconds(50)) }
            RenderProbe.start()
            let started = ContinuousClock.now
            for _ in 0..<counted { advance(); try? await Task.sleep(for: .milliseconds(50)) }
            let elapsed = ContinuousClock.now - started
            let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
            RenderProbe.finish(seconds: seconds, ticks: counted, settledTurns: settledTurns, replyBytes: printed)
            var ended = detail.object
            ended["liveText"] = .string(closingWords)
            model.stagePublishedDetail(committed(.object(ended), addingSuffix: false), session: session)
            try? await Task.sleep(for: .milliseconds(1500))
            RenderProbe.settled()
        }
    }

    private static weak var measuredModel: PhoneModel?
    static func resolvedSummary(_ model: PhoneModel) {
        if measuredModel === model { RenderProbe.note("summary.scans") }
    }

    /** Repeated composer reads at the end of a long list, followed by changes at the same revision. */
    private static func measureSummaryReads() {
        let model = PhoneModel()
        let id = "summary_target"
        let sync: [String: NativeJSON] = ["instanceId": .string("bench"), "revision": .number(10)]
        let listed = NativeJSON.object(["id": .string(id), "title": .string("listed")])
        var rows = (0..<511).map { NativeJSON.object(["id": .string("row_\($0)")]) }
        rows.append(listed)
        var list = sync
        list["tasks"] = .array(rows)
        model.sessionId = id
        model.snapshot = .object(list)
        measuredModel = model
        for _ in 0..<100 {
            if model.currentSummary == listed { RenderProbe.note("summary.reads") }
        }
        measuredModel = nil

        var body: [String: NativeJSON] = ["id": .string(id), "title": .string("published")]
        model.detail = .object(["sync": .object(sync), "summary": .object(body)])
        guard model.currentSummary == .object(body) else { return }
        body["title"] = .string("updated")
        model.detail = .object(["sync": .object(sync), "summary": .object(body)])
        guard model.currentSummary == .object(body) else { return }
        model.detailCached = true
        guard model.currentSummary == listed else { return }
        model.detailCached = false
        guard model.currentSummary == .object(body) else { return }
        let joined = NativeJSON.object(["id": .string(id), "teamOf": .string("team")])
        rows[rows.count - 1] = joined
        list["tasks"] = .array(rows)
        model.snapshot = .object(list)
        guard model.currentSummary["teamOf"].string == "team" else { return }
        model.sessionId = "row_0"
        guard model.currentSummary == rows[0] else { return }
        model.sessionId = id
        guard model.currentSummary["title"].string == "updated" else { return }
        model.detail = .null
        guard model.currentSummary == joined else { return }
        model.snapshot = .null
        if model.currentSummary == .null { RenderProbe.note("summary.fresh") }
    }

    private static let concurrentSuffix = "并行核对文件引用。"
    private static var parses = 0
    static func startedParse(_ text: String) {
        if text.hasSuffix(concurrentSuffix) { parses += 1 }
    }

    /** Settled Markdown and file discovery both ask for the same long reply before either parse can finish. */
    private static func measureSharedParse() async {
        let text = replyText + "\n\n" + concurrentSuffix
        parses = 0
        async let display = MarkdownCache.parse(text)
        async let references = MarkdownCache.parse(text)
        let (first, second) = await (display, references)
        guard let a = first.blocks, !a.isEmpty, a == second.blocks else { return }
        RenderProbe.note(parses == 1 ? "parse.shared" : "parse.duplicate")
    }

    /** A delta carries whole UTF-8 sequences: never cut a character in two. */
    private static func whole(_ bytes: [UInt8], upTo offset: Int) -> ArraySlice<UInt8> {
        var end = min(offset, bytes.count)
        while end > 0, end < bytes.count, bytes[end] & 0xC0 == 0x80 { end -= 1 }
        return bytes[..<end]
    }
    /** A streaming delta as `TaskStreamProjection` applies one: the live text, the summary's times and the sync revision. */
    private static func delta(_ old: NativeJSON, text: String, revision: Int) -> NativeJSON {
        let now = stamp.string(from: Date())
        var detail = old.object, summary = old["summary"].object, live = old["summary"]["live"].object
        summary["updatedAt"] = .string(now)
        live["lastEventAt"] = .string(now); live["lastOutputAt"] = .string(now)
        summary["live"] = .object(live)
        detail["summary"] = .object(summary)
        detail["liveText"] = .string(text)
        detail["lastOutputAt"] = .string(now)
        var sync = old["sync"].object
        sync["revision"] = .number(Double(revision)); sync["hostTime"] = .string(now)
        detail["sync"] = .object(sync)
        return .object(detail)
    }

    /** What one publication of a running command changes: its row, the phase, and what `delta` moves. */
    private static func toolStep(_ old: NativeJSON, id: String, output: String, running: Bool, activity: String, revision: Int) -> NativeJSON {
        var detail = delta(old, text: "", revision: revision).object
        var summary = detail["summary"]!.object, live = summary["live"]!.object
        live["activity"] = .string(activity)
        summary["live"] = .object(live)
        detail["summary"] = .object(summary)
        var messages = old["messages"].array
        let held = messages.last.flatMap { $0["id"].string == id ? $0 : nil }
        var tool: [String: NativeJSON] = ["kind": .string("execute"), "output": .string(output)]
        if !running { tool["exitCode"] = .number(0) }
        let row = NativeJSON.object(["id": .string(id), "role": .string("tool"), "toolName": .string("shell"), "text": .string(output),
                                     "state": .string(running ? "running" : "completed"), "createdAt": held?["createdAt"] ?? detail["lastOutputAt"]!,
                                     "tool": .object(tool)])
        if held != nil { messages[messages.count - 1] = row } else { messages.append(row) }
        detail["messages"] = .array(messages)
        return .object(detail)
    }

    private static func committed(_ old: NativeJSON, addingSuffix: Bool) -> NativeJSON {
        var detail = old.object, summary = old["summary"].object
        let now = NativeJSON.string(stamp.string(from: Date()))
        summary["status"] = .string("completed"); summary["live"] = nil; summary["updatedAt"] = now
        detail["summary"] = .object(summary)
        // The terminal publication can contain bytes that were never published in a live delta.
        var answer = old["liveText"].string ?? ""
        if addingSuffix {
            if answer.components(separatedBy: "```").count.isMultiple(of: 2) { answer += "\n```" }
            answer += "\n\n" + closingWords
        }
        detail["messages"] = .array(old["messages"].array + [.object(["id": .string("live-reply"), "role": .string("assistant"), "createdAt": now,
                                                                      "text": .string(answer)])])
        detail["liveText"] = nil; detail["liveMessageId"] = nil; detail["lastOutputAt"] = nil
        return .object(detail)
    }

    private static func transcript(start: Int) -> NativeJSON {
        let now = Date()
        func time(_ seconds: Double) -> NativeJSON { .string(stamp.string(from: now.addingTimeInterval(seconds))) }
        var messages: [NativeJSON] = []
        for index in 0..<settledTurns {
            let at = Double(index - settledTurns) * 120
            messages.append(.object(["id": .string("u\(index)"), "role": .string("user"), "createdAt": time(at),
                                     "text": .string(prompts[index % prompts.count] + "（第 \(index + 1) 轮）")]))
            messages.append(.object(["id": .string("t\(index)"), "role": .string("tool"), "toolName": .string("shell"), "state": .string("completed"),
                                     "createdAt": time(at + 20), "tool": .object(["kind": .string("execute"), "output": .string("ok \(index)")])]))
            messages.append(.object(["id": .string("a\(index)"), "role": .string("assistant"), "createdAt": time(at + 60),
                                     "text": .string(replies[index % replies.count])]))
        }
        messages.append(.object(["id": .string("u-live"), "role": .string("user"), "createdAt": time(-30),
                                 "text": .string("把这次改动的检查结果整理成一份完整的说明。")]))
        let started = time(-28)
        return .object([
            "summary": .object([
                "id": .string(session), "title": .string("复核 PhoneAgents 的改动"), "status": .string("running"), "runId": .string("bench-run"),
                "harnessId": .string("codex"), "workspaceId": .string("latch"), "mode": .string("agent"), "updatedAt": started,
                "live": .object(["activity": .string("model"), "runId": .string("bench-run"), "runStartedAt": started, "lastEventAt": started]),
            ]),
            "sync": .object(["instanceId": .string("screens"), "revision": .number(99)]),
            "approvals": .array([]), "questions": .array([]), "queue": .array([]),
            "messages": .array(messages),
            "liveMessageId": .string("live-reply"), "liveText": .string(String(decoding: whole(Array(replyText.utf8), upTo: start), as: UTF8.self)),
        ])
    }

    private static let prompts = [
        "看一下 PhoneAgents 的改动，只报真实的问题。",
        "检查重连之后列表是否还保留原来的顺序。",
        "把失败的用例和原因列出来。",
        "这个表格的列对齐对吗？",
    ]
    private static let replies = [
        "读完了。一处需要改：委托的模型只在 Harness 用 Latch 的模型服务时才发送，其余都符合 Host 的规则。\n\n- `PhoneAgents.swift` 的默认值\n- `AgentChat.swift` 的发送路径\n\n其余的改动不需要动。",
        "重连后的顺序由 Host 的游标决定：\n\n1. 先读快照\n2. 再按 `revision` 合并增量\n3. 旧回执一律丢弃\n\n```swift\nlet next = try await workspace.readBody(for: reading)\nguard next.revision >= current.revision else { return }\n```\n\n列表保持原来的顺序。",
        "失败的用例：\n\n| 用例 | 原因 | 处理 |\n|---|---|---|\n| `reconnect` | 超时 | 重试一次 |\n| `pairing` | 证书过期 | 重新配对 |\n\n> 两处都与本次改动无关。",
        "列对齐正确：第一列左对齐，数字列右对齐。**表头**沿用网页的粗细，`code` 用等宽字体。",
    ]
    /** The streamed reply: headings, lists, a table, fences and long paragraphs, about nineteen kilobytes. */
    private static let replyText: String = {
        var parts: [String] = []
        for section in 1...24 {
            parts.append("## 第 \(section) 部分：检查结果\n")
            parts.append("这一部分核对第 \(section) 组改动。每个文件都按 Host 的规则读过一遍，记录了真实的问题和对应的处理方式，没有问题的地方不再重复说明。读到的上下文只来自当前窗口里的会话。\n")
            parts.append("- 读取 `native/ios/App/Conversation/TurnView.swift` 的第 \(section * 10) 行\n- 对照 `PhoneConversation.swift` 的分块规则\n  - 嵌套要点：设置 `streaming` 时只解析末尾\n- [x] 已确认缓存只在收尾后写入\n")
            parts.append("```swift\nfunc check\(section)(_ value: Int) -> Bool {\n    // 第 \(section) 组\n    value.isMultiple(of: \(section + 1))\n}\n```\n")
            parts.append("| 文件 | 结论 | 行数 |\n|---|:---:|---:|\n| `TurnView.swift` | 通过 | \(section * 12) |\n| `MarkdownView.swift` | 需改 | \(section * 7) |\n")
            parts.append("> 第 \(section) 组的引用：手机上的回复应和电脑上一样易读，长回复不应拖慢输入。\n")
        }
        return parts.joined(separator: "\n")
    }()
}
