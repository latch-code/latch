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
    let longPlan: [NativeJSON] = (0...1000).map { index in
        .object(["content": .string("Step \(index)"), "status": .string(index == 0 ? "skipped" : "completed")])
    }
    let saved = NativeJSON.object(["plan": .array(longPlan)])
    let turns = PhoneConversation.turns([
        .object(["role": .string("user"), "id": .string("one"), "turn": saved]),
        .object(["role": .string("user"), "id": .string("two")]),
    ])
    let liveDetail = NativeJSON.object(["summary": planDetail["summary"], "plan": .array(longPlan)])
    let staleTurn2Detail = NativeJSON.object([
        "summary": planDetail["summary"],
        "plan": .array(longPlan),
        "messages": .array([
            .object(["role": .string("user"), "id": .string("one"), "turn": saved]),
            .object(["role": .string("user"), "id": .string("two")]),
        ]),
    ])
    let activeTurn2Detail = NativeJSON.object([
        "summary": planDetail["summary"],
        "messages": .array([
            .object(["role": .string("user"), "id": .string("one"), "turn": saved]),
            .object(["role": .string("user"), "id": .string("two"), "turn": .object(["plan": .array([
                .object(["content": .string("Next"), "status": .string("in_progress")]),
            ])])]),
        ]),
    ])
    guard turns.count == 2, turns[0].plan.last?.content == "Step 1000", turns[1].plan.isEmpty,
          PhoneConversation.samePlan(turns[0].plan, turns[0].plan),
          !PhoneConversation.samePlan(turns[0].plan, turns[1].plan),
          !PhoneConversation.needsSessionPlan(turns), PhoneConversation.needsSessionPlan([turns[1]]),
          PhoneConversation.planProgress(turns[0].plan).done == 1000,
          let counts = PhoneQuestionAttention.planProgress(from: liveDetail, matching: "s1"), counts.total == 1001, counts.done == 1000,
          PhoneQuestionAttention.planProgress(from: staleTurn2Detail, matching: "s1") == nil,
          let activeCounts = PhoneQuestionAttention.planProgress(from: activeTurn2Detail, matching: "s1"), activeCounts.total == 1, activeCounts.done == 0 else {
        throw FixtureStage(name: "plan-per-turn")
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

    // 6. Property: PhoneConversation.isBodyOnlyChange isolates pure streaming text/reasoning deltas and rejects structural changes.
    let baseLive = try decodeJSON([
        "summary": [
            "id": "s1",
            "status": "running",
            "runId": "run-1",
            "updatedAt": "2026-12-07T00:00:01Z",
            "live": [
                "activity": "model",
                "runId": "run-1",
                "lastEventAt": "2026-12-07T00:00:01Z",
                "lastOutputAt": "2026-12-07T00:00:01Z",
            ],
        ],
        "sync": ["instanceId": "inst", "revision": 10, "hostTime": "2026-12-07T00:00:01Z"],
        "cursor": 10,
        "lastOutputAt": "2026-12-07T00:00:01Z",
        "messages": [makeMessageDict("m0")],
        "approvals": [] as [Any],
        "plan": [] as [Any],
        "liveMessageId": "msg-live",
        "liveText": "hello",
        "liveReasoning": "thinking",
    ])
    let bodyOnlyNext = try decodeJSON([
        "summary": [
            "id": "s1",
            "status": "running",
            "runId": "run-1",
            "updatedAt": "2026-12-07T00:00:02Z",
            "live": [
                "activity": "model",
                "runId": "run-1",
                "lastEventAt": "2026-12-07T00:00:02Z",
                "lastOutputAt": "2026-12-07T00:00:02Z",
            ],
        ],
        "sync": ["instanceId": "inst", "revision": 11, "hostTime": "2026-12-07T00:00:02Z"],
        "cursor": 11,
        "lastOutputAt": "2026-12-07T00:00:02Z",
        "messages": [makeMessageDict("m0")],
        "approvals": [] as [Any],
        "plan": [] as [Any],
        "liveMessageId": "msg-live",
        "liveText": "hello world",
        "liveReasoning": "thinking more",
    ])
    guard PhoneConversation.isBodyOnlyChange(from: baseLive, to: bodyOnlyNext) else {
        throw FixtureStage(name: "body-only-positive")
    }
    func mutate(_ src: NativeJSON, _ edit: (inout [String: NativeJSON]) -> Void) -> NativeJSON {
        var obj = src.object
        edit(&obj)
        return .object(obj)
    }
    let structuralCases: [(String, NativeJSON)] = [
        ("start-text", mutate(baseLive) { $0["liveText"] = .string("") }),
        ("clear-reasoning", mutate(baseLive) { $0["liveReasoning"] = nil }),
        ("empty-reasoning", mutate(baseLive) { $0["liveReasoning"] = .string("") }),
        ("live-id", mutate(bodyOnlyNext) { $0["liveMessageId"] = .string("msg-other") }),
        ("messages-append", mutate(bodyOnlyNext) { $0["messages"] = .array($0["messages"]!.array + [.object(["id": .string("m1"), "role": .string("assistant"), "text": .string("done")])]) }),
        ("approvals", mutate(bodyOnlyNext) { $0["approvals"] = .array([.object(["id": .string("a1")])]) }),
        ("plan", mutate(bodyOnlyNext) { $0["plan"] = .array([.object(["content": .string("step"), "status": .string("in_progress")])]) }),
        ("instance", mutate(bodyOnlyNext) { var s = $0["sync"]!.object; s["instanceId"] = .string("inst-2"); $0["sync"] = .object(s) }),
        ("status", mutate(bodyOnlyNext) { var s = $0["summary"]!.object; s["status"] = .string("waiting-approval"); $0["summary"] = .object(s) }),
        ("activity", mutate(bodyOnlyNext) {
            var s = $0["summary"]!.object
            var l = s["live"]!.object
            l["activity"] = .string("tool")
            s["live"] = .object(l)
            $0["summary"] = .object(s)
        }),
        ("session-id", mutate(bodyOnlyNext) { var s = $0["summary"]!.object; s["id"] = .string("s2"); $0["summary"] = .object(s) }),
    ]
    for (name, mutated) in structuralCases {
        guard !PhoneConversation.isBodyOnlyChange(from: baseLive, to: mutated),
              !PhoneConversation.isBodyOnlyChange(from: mutated, to: baseLive) else {
            throw FixtureStage(name: "body-only-negative-\(name)")
        }
    }
    // 7. Property: PhoneConversation.visible fast-path preserves plain text and still marks hidden / layout-control scalars.
    let plainSample = "你好 Latch 🚀\nLine 2\tindented"
    guard PhoneConversation.visible(plainSample, preservingLayout: true) == plainSample,
          PhoneConversation.visible(plainSample, preservingLayout: false) == "你好 Latch 🚀\\u{A}Line 2\\u{9}indented",
          PhoneConversation.visible("a\u{200B}b\u{202E}c", preservingLayout: true) == "a\\u{200B}b\\u{202E}c" else {
        throw FixtureStage(name: "visible-fast-path")
    }

    return [
        "shellChecked": shellChecked,
        "ansiChecked": ansiChecked,
        "carriedChecked": carriedChecked,
        "deltasChecked": deltasChecked,
        "bodyOnlyChecked": structuralCases.count + 1,
        "ok": true,
    ]
}

/**
 * Verifies cross-implementation HTTP/2 compression (Node Host -> Swift Compression) including bomb caps and trailer checks,
 * plus property invariants for unrolled RelayWire XOR masking, O(N) RelayWire.Decoder compaction, and O(N) NativeEventParser.
 */
func transportCompressionFixture(_ input: [String: Any]) throws -> [String: Any] {
    var rng = SplitMix64(seed: 0xC0FFEE1234567890)

    // 1. Node-compressed Brotli & Gzip interop + bomb & corruption rejection.
    guard let samples = input["samples"] as? [[String: Any]] else { throw FixtureStage(name: "compression-samples") }
    var samplesChecked = 0
    for sample in samples {
        guard let encoding = sample["encoding"] as? String,
              let compressedB64 = sample["compressed"] as? String,
              let expectedB64 = sample["expected"] as? String,
              let compressed = Data(base64Encoded: compressedB64),
              let expected = Data(base64Encoded: expectedB64) else {
            throw FixtureStage(name: "compression-input-\(samplesChecked)")
        }
        let decoded = try NativeHTTPCompression.decompress(compressed, encoding: encoding, maximum: max(expected.count, 1024))
        guard decoded == expected else { throw FixtureStage(name: "compression-mismatch-\(samplesChecked)") }
        samplesChecked += 1
    }

    guard let bombs = input["bombs"] as? [[String: Any]] else { throw FixtureStage(name: "compression-bombs") }
    var bombsRejected = 0
    for bomb in bombs {
        guard let encoding = bomb["encoding"] as? String,
              let compressedB64 = bomb["compressed"] as? String,
              let maximum = bomb["maximum"] as? Int,
              let compressed = Data(base64Encoded: compressedB64) else {
            throw FixtureStage(name: "bomb-input-\(bombsRejected)")
        }
        if (try? NativeHTTPCompression.decompress(compressed, encoding: encoding, maximum: maximum)) != nil {
            throw FixtureStage(name: "bomb-not-rejected-\(bombsRejected)")
        }
        bombsRejected += 1
    }

    guard let corruptGzipB64 = input["validGzip"] as? String,
          let validGzip = Data(base64Encoded: corruptGzipB64), validGzip.count > 18 else {
        throw FixtureStage(name: "gzip-fixture")
    }
    var badCrc = validGzip; badCrc[badCrc.count - 6] ^= 0xff
    var badIsize = validGzip; badIsize[badIsize.count - 1] ^= 0x01
    var trailing = validGzip; trailing.append(0x00)
    let badCases: [(String, Data)] = [
        ("gzip", Data()),
        ("br", Data()),
        ("deflate", validGzip),
        ("gzip", badCrc),
        ("gzip", badIsize),
        ("gzip", trailing),
        ("gzip", validGzip.prefix(validGzip.count - 4)),
    ]
    for (idx, item) in badCases.enumerated() {
        if (try? NativeHTTPCompression.decompress(item.1, encoding: item.0, maximum: 1_048_576)) != nil {
            throw FixtureStage(name: "corrupt-not-rejected-\(idx)")
        }
    }

    // 2. Property: RelayWire.frame 4-byte unrolled XOR masking is exact across boundary lengths.
    let lengths = [0, 1, 2, 3, 4, 5, 7, 125, 126, 127, 255, 256, 1023, 1024, 16_384]
    var maskChecked = 0
    for len in lengths {
        var payload = Data(count: len)
        for i in 0..<len { payload[i] = UInt8(rng.next() & 0xff) }
        let mask = Data([UInt8(rng.next() & 0xff), UInt8(rng.next() & 0xff), UInt8(rng.next() & 0xff), UInt8(rng.next() & 0xff)])
        let framed = try RelayWire.frame(opcode: 2, payload: payload, mask: mask)
        let extra = len < 126 ? 0 : len < 65_536 ? 2 : 8
        let headerSize = 2 + extra + 4
        guard framed.count == headerSize + len, framed[0] == 0x82 else { throw FixtureStage(name: "mask-header-\(len)") }
        for i in 0..<len {
            guard (framed[headerSize + i] ^ mask[i & 3]) == payload[i] else {
                throw FixtureStage(name: "mask-byte-\(len)-\(i)")
            }
        }
        maskChecked += 1
    }

    // 3. Property: RelayWire.Decoder O(N) cursor & compaction across >160 KiB and random chunk splits.
    var wireStream = Data()
    var expectedPayloads: [Data] = []
    for i in 0..<40 {
        let len = i == 0 ? 0 : i == 1 ? 125 : i == 2 ? 126 : 3_000 + rng.int(0...3_000)
        var payload = Data(count: len)
        for j in 0..<len { payload[j] = UInt8((i * 37 + j * 13) & 0xff) }
        expectedPayloads.append(payload)
        wireStream.append(0x82) // FIN + binary opcode
        if len < 126 {
            wireStream.append(UInt8(len))
        } else {
            wireStream.append(126)
            wireStream.append(UInt8((len >> 8) & 0xff))
            wireStream.append(UInt8(len & 0xff))
        }
        wireStream.append(payload)
    }
    var decoder = RelayWire.Decoder()
    var decodedPayloads: [Data] = []
    var pos = 0
    while pos < wireStream.count {
        let step = min(wireStream.count - pos, rng.int(1...4097))
        let chunk = wireStream.subdata(in: pos..<(pos + step))
        pos += step
        for frame in try decoder.feed(chunk) {
            guard frame.opcode == 2 else { throw FixtureStage(name: "decoder-opcode") }
            decodedPayloads.append(frame.payload)
        }
    }
    guard decodedPayloads == expectedPayloads else { throw FixtureStage(name: "decoder-mismatch") }

    // 4. Property: NativeEventParser O(N) cursor & compaction across >150 KiB SSE streams with arbitrary chunk splits.
    var sseWire = Data()
    var expectedEvents: [(type: String, seq: UInt64, data: Data)] = []
    for seq in UInt64(1)...80 {
        let sep = seq % 2 == 0 ? "\r\n" : "\n"
        let line1 = "{\"seq\":\(seq),\"pad\":\"" + String(repeating: seq % 3 == 0 ? "中" : "a", count: 1600) + "\"}"
        let line2 = "line-two-\(seq)"
        let block = ": keepalive\(sep)id: boot:\(seq)\(sep)event: task-delta\(sep)data: \(line1)\(sep)data: \(line2)\(sep)\(sep)"
        sseWire.append(Data(block.utf8))
        expectedEvents.append((type: "task-delta", seq: seq, data: Data("\(line1)\n\(line2)".utf8)))
    }
    var parser = NativeEventParser()
    var parsedEvents: [NativeEvent] = []
    pos = 0
    while pos < sseWire.count {
        let step = min(sseWire.count - pos, rng.int(1...2048))
        let chunk = sseWire.subdata(in: pos..<(pos + step))
        pos += step
        parsedEvents.append(contentsOf: try parser.feed(chunk))
    }
    guard parsedEvents.count == expectedEvents.count else { throw FixtureStage(name: "sse-count-\(parsedEvents.count)") }
    for (i, got) in parsedEvents.enumerated() {
        let want = expectedEvents[i]
        guard got.type == want.type, got.cursor?.epoch == "boot", got.cursor?.sequence == want.seq, got.data == want.data else {
            throw FixtureStage(name: "sse-mismatch-\(i)")
        }
    }

    return [
        "samplesChecked": samplesChecked,
        "bombsRejected": bombsRejected,
        "corruptRejected": badCases.count,
        "maskChecked": maskChecked,
        "framesDecoded": decodedPayloads.count,
        "eventsParsed": parsedEvents.count,
        "ok": true,
    ]
}
