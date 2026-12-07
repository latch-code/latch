import Foundation
import LatchNativeCore

private struct SplitMix64 {
    private var state: UInt64
    init(seed: UInt64) { self.state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
    mutating func int(_ range: ClosedRange<Int>) -> Int {
        let span = UInt64(range.upperBound - range.lowerBound + 1)
        return range.lowerBound + Int(next() % span)
    }
    mutating func pick<T>(_ items: [T]) -> T { items[int(0...(items.count - 1))] }
}

func invariantsPropertyFixture() throws -> [String: Any] {
    var rng = SplitMix64(seed: 0x517CC1B727220A95)

    // 1. Property: PhoneShellTokens.tokenize is a lossless partition for arbitrary shell inputs.
    let shellPieces = ["git", "status", "--porcelain", "-m", "'hello world'", "\"a\\\"b\"", "&&", "||", "|", ";",
                       "$HOME", "${USER}", "src/app.ts", "./run.sh", "# comment", "\n", " ", "  ", "\\ ", ">", "2>&1",
                       "foo=bar", "中文/路径.swift", "😀", "'unterminated", "\"unterminated"]
    var shellChecked = 0
    for _ in 0..<200 {
        let count = rng.int(1...14)
        let input = (0..<count).map { _ in rng.pick(shellPieces) }.joined()
        let tokens = PhoneShellTokens.tokenize(input)
        let joined = tokens.map(\.text).joined()
        guard joined == input else {
            throw FixtureStage(name: "shell-partition-\(shellChecked)")
        }
        shellChecked += 1
    }

    // 2. Property: PhoneAnsi.strip == parse.map(\.text).joined() and no raw ESC survives.
    let ansiPieces = ["hello", "世界", "😀", "\r", "\n", "\u{1B}[31m", "\u{1B}[1;32m", "\u{1B}[0m",
                      "\u{1B}[38;5;196m", "\u{1B}[2m", "\u{1B}]0;title\u{07}", "\u{1B}]8;;https://example.com\u{1B}\\",
                      "\u{1B}[", "\u{1B}", "\u{1B}[999;1;2m", "progress 10%\rprogress 100%", "ok"]
    var ansiChecked = 0
    for _ in 0..<200 {
        let count = rng.int(1...16)
        let input = (0..<count).map { _ in rng.pick(ansiPieces) }.joined()
        let segments = PhoneAnsi.parse(input)
        let joined = segments.map(\.text).joined()
        let stripped = PhoneAnsi.strip(input)
        guard joined == stripped, !joined.contains("\u{1B}") else {
            throw FixtureStage(name: "ansi-invariant-\(ansiChecked)")
        }
        ansiChecked += 1
    }

    // 3. Property: PhoneEarlierMessages.carried NEVER stitches disjoint windows (shared == 0).
    func decodeJSON(_ object: Any) throws -> NativeJSON {
        try NativeJSON.decode(JSONSerialization.data(withJSONObject: object))
    }
    func makeMessageDict(_ id: String) -> [String: Any] {
        ["id": id, "role": "assistant", "text": "body-\(id)"]
    }
    func makeDetail(start: Int, total: Int, ids: [String]) throws -> NativeJSON {
        try decodeJSON([
            "summary": ["id": "s1", "status": "idle"],
            "messages": ids.map(makeMessageDict),
            "messageWindow": ["start": start, "total": total],
        ])
    }
    var carriedChecked = 0
    for _ in 0..<100 {
        let oldStart = rng.int(4...12)
        let oldCount = rng.int(2...6)
        let oldIds = (0..<oldCount).map { "m\(oldStart + $0)" }
        let prev = try makeDetail(start: oldStart, total: oldStart + oldCount, ids: oldIds)
        let earlierMsgs: [[String: Any]] = (0..<oldStart).map { makeMessageDict("m\($0)") }
        let rangeBody = try decodeJSON([
            "bodyFormat": "messages-v1",
            "sessionId": "s1",
            "sync": ["instanceId": "inst"],
            "following": oldIds[0],
            "messages": earlierMsgs,
            "messageWindow": ["start": 0, "total": oldStart + oldCount],
        ])
        let range = try NativeMessageRange(rangeBody, session: "s1", instance: "inst", before: oldStart, following: oldIds[0])
        guard let held = PhoneEarlierMessages.adding(range, to: nil, detail: prev) else {
            throw FixtureStage(name: "earlier-seed")
        }
        // Disjoint successor starting past oldStart + oldCount (shared == 0) MUST NOT stitch!
        let disjointStart = oldStart + oldCount
        let disjoint = try makeDetail(start: disjointStart, total: disjointStart + 3, ids: ["x1", "x2", "x3"])
        guard held.carried(from: prev, into: disjoint) == nil else {
            throw FixtureStage(name: "earlier-disjoint-stitched-\(carriedChecked)")
        }
        // Valid forward advance with >=1 shared overlapping ID MUST stitch contiguously without duplicates.
        if oldCount >= 2 {
            let advance = rng.int(1...(oldCount - 1))
            let newStart = oldStart + advance
            let overlapIds = Array(oldIds[advance...]) + ["m\(oldStart + oldCount)"]
            let validNext = try makeDetail(start: newStart, total: oldStart + oldCount + 1, ids: overlapIds)
            guard let stitched = held.carried(from: prev, into: validNext) else {
                throw FixtureStage(name: "earlier-overlap-rejected-\(carriedChecked)")
            }
            let combined = (stitched.messages + validNext["messages"].array).compactMap { $0["id"].string }
            let expected = (0..<(oldStart + oldCount + 1)).map { "m\($0)" }
            guard combined == expected else {
                throw FixtureStage(name: "earlier-overlap-corrupted-\(carriedChecked)")
            }
        }
        carriedChecked += 1
    }

    // 4. Property: Multiline commands, Plan Mode, Approval Plan, Reasoning sections, and live streaming state.
    let multiCmd = "bash -lc 'echo line1\necho line2\ngit status'"
    let encodedCmdInput = String(data: try JSONSerialization.data(withJSONObject: ["command": multiCmd, "cwd": "/repo"]), encoding: .utf8)!
    let cmdMsg = try decodeJSON(["id": "t1", "role": "tool", "tool": ["kind": "execute", "input": encodedCmdInput, "output": "\u{1B}[32mok\u{1B}[0m"]])
    guard let cmdInfo = PhoneConversation.commandInfo(cmdMsg),
          cmdInfo.command == "echo line1\necho line2\ngit status",
          cmdInfo.cwd == "/repo",
          PhoneAnsi.strip(cmdMsg["tool"]["output"].string ?? "") == "ok" else {
        throw FixtureStage(name: "command-multiline")
    }
    let planDetail = try decodeJSON([
        "summary": ["id": "s1", "status": "running"],
        "plan": [
            ["content": "Audit", "status": "completed"],
            ["content": "Fix", "status": "in_progress"],
            ["content": "Verify", "status": "pending"],
        ],
        "liveText": "",
        "liveReasoning": "**Planning**\nChecking edge cases",
        "liveReasoningStartedAt": "2026-12-07T00:00:00Z",
        "messages": [] as [Any],
    ])
    let planEntries = PhoneConversation.plan(planDetail)
    let progress = PhoneConversation.planProgress(planEntries)
    guard planEntries.count == 3, progress.done == 1, progress.total == 3 else {
        throw FixtureStage(name: "plan-progress")
    }
    let liveMsg = PhoneConversation.rendered(planDetail).last
    guard liveMsg?["state"].string == "streaming",
          PhoneConversation.reasoningSections(liveMsg?["reasoning"].string ?? "").first?.title == "Planning" else {
        throw FixtureStage(name: "live-reasoning")
    }

    // 5. Property: NativeTaskStreamProjection fast-path incremental tracking matches exact NativeJSON bounds.
    var projection = NativeTaskStreamProjection(instanceId: "inst", sessionId: "s1")
    let now = "2026-12-07T00:00:00.000Z"
    let seedFrame: [String: Any] = [
        "type": "task-state",
        "instanceId": "inst",
        "revision": 1,
        "hostTime": now,
        "stream": ["protocol": "delta-v1", "subscriptionId": "sub_12345678", "stateSeq": 1],
        "sessionId": "s1",
        "detail": [
            "summary": ["id": "s1", "status": "running", "runId": "run-1", "updatedAt": now],
            "messages": [makeMessageDict("m0")],
            "approvals": [] as [Any],
            "liveMessageId": "msg-live",
            "liveText": "",
            "cursor": 1,
        ],
    ]
    guard case .candidate(let seeded) = projection.receive(type: "task-state", data: try JSONSerialization.data(withJSONObject: seedFrame)) else {
        throw FixtureStage(name: "projection-seed")
    }
    var lastBytes = try seeded.detail.stored().count
    var offset = 0
    var seq = 1
    var deltasChecked = 0
    for step in 0..<40 {
        seq += 1
        let chunk = String(repeating: step % 2 == 0 ? "a" : "中", count: rng.int(10...200))
        let delta: [String: Any] = [
            "type": "task-delta",
            "instanceId": "inst",
            "sessionId": "s1",
            "revision": seq,
            "hostTime": now,
            "stream": ["protocol": "delta-v1", "subscriptionId": "sub_12345678", "stateSeq": seq],
            "baseSeq": seq - 1,
            "runId": "run-1",
            "liveMessageId": "msg-live",
            "text": ["offset": offset, "append": chunk],
            "reasoning": NSNull(),
            "cursor": seq,
            "updatedAt": now,
            "lastOutputAt": NSNull(),
            "live": NSNull(),
        ]
        guard case .candidate(let next) = projection.receive(type: "task-delta", data: try JSONSerialization.data(withJSONObject: delta)) else {
            throw FixtureStage(name: "projection-delta-\(step)")
        }
        let raw = try next.detail.stored()
        guard raw.count <= NativeJSON.maximumBytes, raw.count >= lastBytes else {
            throw FixtureStage(name: "projection-bytes-\(step)")
        }
        _ = try NativeJSON.decode(raw)
        offset += chunk.utf8.count
        lastBytes = raw.count
        deltasChecked += 1
    }

    return [
        "shellChecked": shellChecked,
        "ansiChecked": ansiChecked,
        "carriedChecked": carriedChecked,
        "deltasChecked": deltasChecked,
        "ok": true,
    ]
}
