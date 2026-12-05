import Foundation
import LatchNativeCore

/**
 * A transcript of 48 settled turns while the last one streams a Markdown reply, ten deltas a second, each applied as a
 * Host body publication is (`PhoneModel.stagePublishedDetail`). `stream-bench` starts the reply, so settled turns stay on
 * screen beside it (`stream-bench-side` with side questions on, as a Code session has them); `stream-bench-long` grows a reply already six kilobytes long, for parsing. With `-LatchRenderProbe`,
 * `RenderProbe` counts body evaluations over eight seconds of streaming, then while the run ends and the reply settles,
 * and writes them to the app's tmp directory.
 */
@MainActor enum StreamBench {
    static let session = "ses_review"
    private static let settledTurns = 48
    private static let stamp: ISO8601DateFormatter = {
        let value = ISO8601DateFormatter(); value.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return value
    }()

    static func stage(_ model: PhoneModel, long: Bool) {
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
            detail = committed(detail)
            model.stagePublishedDetail(detail, session: session)
            try? await Task.sleep(for: .milliseconds(1500))
            RenderProbe.settled()
            reply = []
        }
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

    private static func committed(_ old: NativeJSON) -> NativeJSON {
        var detail = old.object, summary = old["summary"].object
        let now = NativeJSON.string(stamp.string(from: Date()))
        summary["status"] = .string("completed"); summary["live"] = nil; summary["updatedAt"] = now
        detail["summary"] = .object(summary)
        detail["messages"] = .array(old["messages"].array + [.object(["id": .string("live-reply"), "role": .string("assistant"), "createdAt": now,
                                                                      "text": old["liveText"]])])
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
