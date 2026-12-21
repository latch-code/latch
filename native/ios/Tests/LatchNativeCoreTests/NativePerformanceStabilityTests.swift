import Foundation
import Network
import NIOCore
import NIOEmbedded
import NIOHTTP2
import NIOTransportServices
import XCTest
@testable import LatchNativeCore

final class NativePerformanceStabilityTests: XCTestCase {

    // MARK: - 1. Shared NIOTSEventLoopGroup Across HTTP/2 Connections & Clean Teardown

    func testSharedEventLoopGroupReuseAndTeardownSafety() async throws {
        // Every access returns the process-wide NIOTS singleton rather than spawning per-connection groups.
        let groupA = NativeHTTPConnection.sharedEventLoopGroup
        let groupB = NativeHTTPConnection.sharedEventLoopGroup
        XCTAssertTrue(groupA === groupB)
        XCTAssertTrue(groupA === NIOTSEventLoopGroup.singleton)

        // Spin up a local loopback TCP listener that accepts and immediately closes connections so
        // `NativeHTTPConnection.open` exercises the full NIOTSConnectionBootstrap + HostProofGate +
        // cancellation + teardown path across multiple sequential and concurrent dials.
        let listener = try NWListener(using: .tcp, on: .any)
        let queue = DispatchQueue(label: "test.latch.loopback-listener")
        let readyPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
            final class Once: @unchecked Sendable {
                private let lock = NSLock()
                private var done = false
                func claim() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
            }
            let once = Once()
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if once.claim(), let port = listener.port?.rawValue {
                        continuation.resume(returning: port)
                    }
                case let .failed(error):
                    if once.claim() { continuation.resume(throwing: error) }
                default:
                    break
                }
            }
            listener.newConnectionHandler = { incoming in
                incoming.start(queue: queue)
                incoming.cancel()
            }
            listener.start(queue: queue)
        }
        defer { listener.cancel() }

        let dummySpki = Data(repeating: 0x11, count: 91)
        let dummyKnock = Data(repeating: 0x22, count: 32)

        // Run 6 concurrent failed handshakes sharing the single NIOTSEventLoopGroup.
        await withTaskGroup(of: Void.self) { tasks in
            for _ in 0..<6 {
                tasks.addTask {
                    do {
                        let conn = try await NativeHTTPConnection.open(
                            host: "127.0.0.1",
                            port: readyPort,
                            rootSpki: dummySpki,
                            knockKey: dummyKnock
                        )
                        await conn.close()
                        XCTFail("Expected handshake rejection against raw TCP listener")
                    } catch {
                        // Expected: peer closed before TLS + HostProof completed.
                    }
                }
            }
        }

        // Critical invariant: failed connection teardowns must NEVER shut down the shared group.
        // Verify multiple loops from the shared group still execute tasks cleanly afterwards.
        for i in 0..<4 {
            let value = try await NativeHTTPConnection.sharedEventLoopGroup.next().submit { i * 10 + 7 }.get()
            XCTAssertEqual(value, i * 10 + 7)
        }
    }

    func testHTTP2StreamOpeningFailureDoesNotBreakParentChannel() throws {
        let channel = EmbeddedChannel()
        let loop = channel.embeddedEventLoop
        let streams = HTTP2StreamMultiplexer(mode: .client, channel: channel, inboundStreamInitializer: nil)
        try channel.pipeline.syncOperations.addHandler(streams)
        try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? channel.finish(acceptAlreadyClosed: true) }

        let failed = openNativeHTTP2Stream(on: loop, using: streams.sendableView, response: Int.self) { child, _ in
            child.eventLoop.makeFailedFuture(ChannelError.ioOnClosedChannel)
        }
        let next = openNativeHTTP2Stream(on: loop, using: streams.sendableView, response: Int.self) { child, response in
            response.succeed(99)
            return child.eventLoop.makeSucceededVoidFuture()
        }
        loop.run()
        XCTAssertThrowsError(try failed.stream.wait())
        XCTAssertThrowsError(try failed.response.wait())
        XCTAssertTrue(channel.isActive)
        let opened = try next.stream.wait()
        XCTAssertEqual(try next.response.wait(), 99)
        opened.close(promise: nil)
        loop.run()
    }

    // MARK: - 2. Tool Payload Parse Caching & Off-Main-Thread Pre-Warming

    func testToolPayloadParseCachingAndWarmup() async {
        PhoneConversation.clearCaches()
        PhoneConversation.ToolPayloadCache.resetStats()

        let shellInput = #"{"command":"/bin/zsh -lc \"swift test --filter NativePerformanceStabilityTests\"","cwd":"/Users/dev/project/native/ios"}"#
        let toolMessage: NativeJSON = .object([
            "id": .string("tool_exec_1"),
            "role": .string("tool"),
            "toolName": .string("shell"),
            "state": .string("completed"),
            "startedAt": .string("2026-12-21T10:00:00Z"),
            "completedAt": .string("2026-12-21T10:00:02.500Z"),
            "tool": .object([
                "kind": .string("execute"),
                "input": .string(shellInput),
                "exitCode": .number(0),
            ]),
        ])
        let readMessage: NativeJSON = .object([
            "id": .string("tool_read_1"),
            "role": .string("tool"),
            "toolName": .string("read_file"),
            "state": .string("completed"),
            "tool": .object([
                "kind": .string("read"),
                "toolTitle": .string("读取"),
                "input": .string(#"{"file_path":"/repo/native/ios/Sources/LatchNativeCore/HTTP2.swift"}"#),
            ]),
        ])
        let approval: NativeJSON = .object([
            "id": .string("apr_shell_1"),
            "toolName": .string("shell"),
            "tool": .object([
                "kind": .string("execute"),
                "input": .string(#"{"command":"git status","cwd":"/repo","grants":["允许后运行这条命令"]}"#),
            ]),
        ])

        // First call populates caches.
        let firstInfo = PhoneConversation.commandInfo(toolMessage)
        XCTAssertEqual(firstInfo?.command, "swift test --filter NativePerformanceStabilityTests")
        XCTAssertEqual(firstInfo?.cwd, "…/project/native/ios")
        XCTAssertEqual(firstInfo?.exitCode, 0)
        XCTAssertEqual(firstInfo?.durationMs, 2500)

        let firstLabel = PhoneConversation.toolLabel(toolMessage)
        XCTAssertEqual(firstLabel.verb, "运行")
        XCTAssertEqual(firstLabel.object, "swift test --filter NativePerformanceStabilityTests")

        let readLabel = PhoneConversation.toolLabel(readMessage)
        XCTAssertEqual(readLabel.verb, "读取")
        XCTAssertEqual(readLabel.object, "HTTP2.swift")

        XCTAssertTrue(PhoneWorkRuns.canGroupStep(toolMessage))

        let firstApproval = PhoneConversation.approvalCommand(approval)
        XCTAssertEqual(firstApproval?.text, "git status")
        XCTAssertEqual(firstApproval?.directory, "/repo")
        XCTAssertFalse(PhoneConversation.isApprovalFileEdit(approval))

        let afterFirst = PhoneConversation.ToolPayloadCache.stats
        XCTAssertGreaterThanOrEqual(afterFirst.jsonMisses, 3)

        // Repeated renders (simulating scroll + streaming ticks) must hit caches with ZERO new JSON/command/approval misses.
        for _ in 0..<25 {
            XCTAssertEqual(PhoneConversation.commandInfo(toolMessage), firstInfo)
            XCTAssertEqual(PhoneConversation.toolLabel(toolMessage), firstLabel)
            XCTAssertEqual(PhoneConversation.toolLabel(readMessage), readLabel)
            XCTAssertTrue(PhoneWorkRuns.canGroupStep(toolMessage))
            XCTAssertEqual(PhoneConversation.approvalCommand(approval), firstApproval)
        }
        let afterRepeated = PhoneConversation.ToolPayloadCache.stats
        XCTAssertEqual(afterRepeated.jsonMisses, afterFirst.jsonMisses)
        XCTAssertEqual(afterRepeated.commandMisses, afterFirst.commandMisses)
        XCTAssertEqual(afterRepeated.approvalMisses, afterFirst.approvalMisses)
        XCTAssertGreaterThanOrEqual(afterRepeated.commandHits, 25)
        XCTAssertGreaterThanOrEqual(afterRepeated.approvalHits, 25)
        XCTAssertGreaterThanOrEqual(afterRepeated.jsonHits, 50)

        // Content mutation on the SAME message ID must never return stale cached metadata.
        let mutatedTool: NativeJSON = .object([
            "id": .string("tool_exec_1"),
            "role": .string("tool"),
            "toolName": .string("shell"),
            "state": .string("failed"),
            "tool": .object([
                "kind": .string("execute"),
                "input": .string(#"{"command":"swift build"}"#),
                "exitCode": .number(1),
            ]),
        ])
        let mutatedInfo = PhoneConversation.commandInfo(mutatedTool)
        XCTAssertEqual(mutatedInfo?.command, "swift build")
        XCTAssertEqual(mutatedInfo?.exitCode, 1)

        // Off-main-thread `warmToolPayloads` pre-populates cache after clear().
        PhoneConversation.clearCaches()
        PhoneConversation.ToolPayloadCache.resetStats()
        let turn = PhoneTurn(id: "turn_warm_1", user: nil, replies: [toolMessage, readMessage])
        await Task.detached(priority: .userInitiated) {
            PhoneConversation.warmToolPayloads(for: turn)
        }.value
        let afterWarm = PhoneConversation.ToolPayloadCache.stats
        XCTAssertGreaterThan(afterWarm.jsonMisses, 0)
        // Main-side read immediately hits cache with zero new misses.
        _ = PhoneConversation.toolLabel(toolMessage)
        _ = PhoneConversation.commandInfo(toolMessage)
        _ = PhoneConversation.toolLabel(readMessage)
        _ = PhoneWorkRuns.canGroupStep(toolMessage)
        let afterRead = PhoneConversation.ToolPayloadCache.stats
        XCTAssertEqual(afterRead.jsonMisses, afterWarm.jsonMisses)
        XCTAssertEqual(afterRead.commandMisses, afterWarm.commandMisses)
    }

    // MARK: - 3. Off-Main-Thread Settled Markdown Pre-Warming & Cache Invariants

    func testMarkdownPrewarmOffMainThreadForEarlierHistoryPage() async throws {
        PhoneMarkdownCache.clear()
        PhoneMarkdownCache.resetStats()

        // Simulate a 10-turn earlier-messages page arriving from `readEarlier` (with tables, code fences & file refs).
        var messages: [NativeJSON] = []
        var assistantTexts: [String] = []
        for idx in 0..<10 {
            let reply = """
            ### 回合 #\(idx + 1) 分析

            检查了 `ConversationReader.swift` 和 `MarkdownView.swift`：

            | 场景 | 指标 | 当前值 | 目标值 |
            |---|---|---:|---:|
            | 滚动加载 #\(idx) | 帧耗时 | 64 ms | < 16 ms |

            ```swift
            let turn\(idx) = \(idx) * 2
            print(turn\(idx))
            ```
            """
            assistantTexts.append(reply)
            messages.append(.object([
                "id": .string("u_\(idx)"),
                "role": .string("user"),
                "text": .string("问题 #\(idx)"),
            ]))
            messages.append(.object([
                "id": .string("a_\(idx)"),
                "role": .string("assistant"),
                "text": .string(reply),
            ]))
        }
        // Include a live streaming reply: prewarm(messages:) must NEVER pollute the settled cache with streaming prefixes.
        let streamingText = "正在生成的流式回复内容..."
        messages.append(.object([
            "id": .string("a_live"),
            "role": .string("assistant"),
            "state": .string("streaming"),
            "text": .string(streamingText),
        ]))

        let rangePayload: NativeJSON = .object([
            "bodyFormat": .string("messages-v1"),
            "sessionId": .string("ses_perf"),
            "messages": .array(messages),
            "messageWindow": .object(["start": .number(60), "total": .number(180)]),
            "following": .string("m81"),
            "sync": .object(["instanceId": .string("inst_1"), "revision": .number(42)]),
        ])
        let range = try NativeMessageRange(rangePayload, session: "ses_perf", instance: "inst_1", before: 81, following: "m81")

        // Before pre-warming: cache is empty.
        for text in assistantTexts {
            XCTAssertNil(PhoneMarkdownCache.cached(text))
        }

        // Pre-warm off-main-thread BEFORE committing prepend.
        let installed = await PhoneMarkdownCache.prewarm(messages: range.messages, priority: .userInitiated)
        XCTAssertEqual(installed, 10)
        XCTAssertNil(PhoneMarkdownCache.cached(streamingText))

        // Every settled reply now hits cache synchronously in O(1) with parsed blocks & pre-extracted file candidates.
        for text in assistantTexts {
            let entry = PhoneMarkdownCache.cached(text)
            XCTAssertNotNil(entry)
            XCTAssertNotNil(entry?.blocks)
            XCTAssertTrue(entry?.fileCandidates.contains("ConversationReader.swift") == true)
            XCTAssertTrue(entry?.fileCandidates.contains("MarkdownView.swift") == true)
        }
        let stats = PhoneMarkdownCache.stats
        XCTAssertEqual(stats.prewarmed, 10)
        XCTAssertEqual(stats.hits, 10)
        XCTAssertEqual(stats.misses, 0)

        // Second pre-warm of the same messages is an immediate no-op.
        let secondInstalled = await PhoneMarkdownCache.prewarm(messages: range.messages, priority: .userInitiated)
        XCTAssertEqual(secondInstalled, 0)

        // Concurrent `parseAsync` coalesces work cleanly for a brand-new long text.
        let freshText = "### 并发解析测试\n\n检查 `PhoneModel.swift` 的性能表现。"
        async let p1 = PhoneMarkdownCache.parseAsync(freshText)
        async let p2 = PhoneMarkdownCache.parseAsync(freshText)
        let (r1, r2) = await (p1, p2)
        XCTAssertEqual(r1.blocks, r2.blocks)
        XCTAssertTrue(r1.fileCandidates.contains("PhoneModel.swift"))

        // Window close / lock invalidation clears all cached parses.
        PhoneMarkdownCache.clear()
        for text in assistantTexts {
            XCTAssertNil(PhoneMarkdownCache.cached(text))
        }
        XCTAssertNil(PhoneMarkdownCache.cached(freshText))
    }

    // MARK: - 4. Hot-Path Correctness (Events, TaskStreamProjection, HostNotice, Wire, Padding)

    func testEventCursorAndHostNoticePreDecodedParity() throws {
        // Lock-free cursor parser exact parity.
        let valid0 = try NativeEventCursor.parse("inst_A-1:0")
        XCTAssertEqual(valid0, NativeEventCursor(epoch: "inst_A-1", sequence: 0))
        let validN = try NativeEventCursor.parse("inst_A-1:987654321")
        XCTAssertEqual(validN, NativeEventCursor(epoch: "inst_A-1", sequence: 987_654_321))
        for bad in ["", "nocolon", ":1", "a:", "a:01", "a:b", "a:1:2", "a!:1", "a:12345678901234567"] {
            XCTAssertThrowsError(try NativeEventCursor.parse(bad), "Expected invalid cursor: \(bad)")
        }

        // Pre-decoded `PhoneHostNotice.parse(_ value: NativeJSON)` parity with `parse(_ data: Data)`.
        let raw = Data(#"{"type":"host-state","state":"sleeping","reason":"sleep","retryAfter":15,"at":"2026-12-21T12:00:00Z"}"#.utf8)
        let decoded = try NativeJSON.decode(raw)
        XCTAssertEqual(PhoneHostNotice.parse(decoded), PhoneHostNotice.parse(raw))
        XCTAssertEqual(PhoneHostNotice.parse(decoded)?.retryAfter, 15)
    }

    func testTaskStreamProjectionLockFreeValidationAndMessagesPatch() throws {
        var projection = NativeTaskStreamProjection(instanceId: "inst_1", sessionId: "ses_1")
        let initial = Data("""
        {
          "type": "task-state",
          "instanceId": "inst_1",
          "sessionId": "ses_1",
          "revision": 10,
          "hostTime": "2026-12-21T12:00:00Z",
          "stream": { "protocol": "delta-v2", "subscriptionId": "sub_12345678", "stateSeq": 1 },
          "detail": {
            "summary": { "id": "ses_1", "status": "running", "runId": "run_1", "live": { "runId": "run_1", "lastEventAt": "2026-12-21T12:00:00Z" } },
            "messages": [{ "id": "m1", "role": "user", "text": "hello" }],
            "approvals": [],
            "liveMessageId": "m_live",
            "liveText": "hi"
          }
        }
        """.utf8)
        guard case .candidate = projection.receive(type: "task-state", data: initial) else {
            return XCTFail("Expected valid task-state baseline")
        }

        // Valid delta-v2 delta with fractional timestamp and offset.
        let delta = Data("""
        {
          "type": "task-delta",
          "instanceId": "inst_1",
          "sessionId": "ses_1",
          "revision": 11,
          "hostTime": "2026-12-21T12:00:01.123456Z",
          "stream": { "protocol": "delta-v2", "subscriptionId": "sub_12345678", "stateSeq": 2 },
          "baseSeq": 1,
          "runId": "run_1",
          "liveMessageId": "m_live",
          "text": { "offset": 2, "append": " world" },
          "reasoning": null,
          "cursor": 8,
          "updatedAt": "2026-12-21T12:00:01+08:00",
          "lastOutputAt": "2026-12-21T12:00:01.5Z",
          "live": { "lastEventAt": "2026-12-21T12:00:01Z", "lastOutputAt": null }
        }
        """.utf8)
        guard case let .candidate(deltaCandidate) = projection.receive(type: "task-delta", data: delta) else {
            return XCTFail("Expected valid task-delta candidate")
        }
        XCTAssertEqual(deltaCandidate.detail["liveText"].string, "hi world")

        // Reject lowercase 't'/'z' timestamps just like the original strict regex.
        let badTimeDelta = Data("""
        {
          "type": "task-delta",
          "instanceId": "inst_1",
          "sessionId": "ses_1",
          "revision": 12,
          "hostTime": "2026-12-21t12:00:02z",
          "stream": { "protocol": "delta-v2", "subscriptionId": "sub_12345678", "stateSeq": 3 },
          "baseSeq": 2,
          "runId": "run_1",
          "liveMessageId": "m_live",
          "text": { "offset": 8, "append": "!" },
          "reasoning": null,
          "cursor": 9,
          "updatedAt": "2026-12-21T12:00:02Z",
          "lastOutputAt": null,
          "live": { "lastEventAt": "2026-12-21T12:00:02Z", "lastOutputAt": null }
        }
        """.utf8)
        guard case .repair = projection.receive(type: "task-delta", data: badTimeDelta) else {
            return XCTFail("Expected malformed timestamp to trigger repair")
        }

        // Valid `task-messages` patch updating + appending messages.
        let patch = Data("""
        {
          "type": "task-messages",
          "instanceId": "inst_1",
          "sessionId": "ses_1",
          "revision": 12,
          "hostTime": "2026-12-21T12:00:02Z",
          "stream": { "protocol": "delta-v2", "subscriptionId": "sub_12345678", "stateSeq": 3 },
          "baseSeq": 2,
          "set": { "liveText": "" },
          "unset": [],
          "messages": {
            "from": 1,
            "keep": 1,
            "update": [{ "index": 0, "message": { "id": "m1", "role": "user", "text": "hello!" } }],
            "append": [{ "id": "m_live", "role": "assistant", "text": "hi world" }]
          }
        }
        """.utf8)
        guard case let .candidate(patched) = projection.receive(type: "task-messages", data: patch) else {
            return XCTFail("Expected valid task-messages patch")
        }
        XCTAssertEqual(patched.detail["messages"].array.count, 2)
        XCTAssertEqual(patched.detail["messages"].array[0]["text"].string, "hello!")
        XCTAssertEqual(patched.detail["messages"].array[1]["text"].string, "hi world")
    }

    func testLinkBytesHexAndPaddingPendingQueue() throws {
        // Hex table exact parity across all 256 byte values.
        XCTAssertEqual(LinkBytes.hex(Data()), "")
        let allBytes = Data((0..<256).map(UInt8.init))
        let expected = allBytes.map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(LinkBytes.hex(allBytes), expected)

        // Padding handler O(1) pendingHead queue drains 40 queued writes in strict FIFO order without dropping promises.
        // Keep synchronous on one thread so EmbeddedEventLoop stays strictly thread-confined.
        let channel = EmbeddedChannel()
        let handler = NativePaddingHandler(mode: .strict)
        try channel.pipeline.syncOperations.addHandler(handler)
        try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? channel.finish(acceptAlreadyClosed: true) }

        final class CompletionCounter: @unchecked Sendable {
            private let lock = NSLock()
            var succeeded = 0
            var failed = 0
            func ok() { lock.lock(); succeeded += 1; lock.unlock() }
            func fail() { lock.lock(); failed += 1; lock.unlock() }
            var snapshot: (succeeded: Int, failed: Int) { lock.lock(); defer { lock.unlock() }; return (succeeded, failed) }
        }
        let counter = CompletionCounter()
        var expectedPayload = Data()
        for idx in 0..<40 {
            let chunk = Data(repeating: UInt8(idx & 0xFF), count: 128)
            expectedPayload.append(chunk)
            var buf = channel.allocator.buffer(capacity: chunk.count)
            buf.writeBytes(chunk)
            let p = channel.eventLoop.makePromise(of: Void.self)
            p.futureResult.whenComplete { result in
                switch result {
                case .success: counter.ok()
                case .failure: counter.fail()
                }
            }
            channel.write(buf, promise: p)
        }
        // NativePaddingHandler clocks against real NIODeadline.now() (40 ms active grid):
        // 40 * 128 = 5120 bytes fits in 6 small cells (6 * 40 ms = 240 ms).
        var decoder = NativePaddingWire.Decoder()
        var decoded = Data()
        for _ in 0..<25 {
            if decoded.count >= expectedPayload.count && counter.snapshot.succeeded == 40 { break }
            Thread.sleep(forTimeInterval: 0.045)
            channel.embeddedEventLoop.advanceTime(by: .milliseconds(50))
            while let out = try channel.readOutbound(as: ByteBuffer.self) {
                let bytes = out.withUnsafeReadableBytes { Data($0) }
                for payload in try decoder.feed(bytes) {
                    decoded.append(payload)
                }
            }
        }
        XCTAssertEqual(decoded, expectedPayload)
        XCTAssertEqual(counter.snapshot.succeeded, 40)
        XCTAssertEqual(counter.snapshot.failed, 0)
    }

    func testBadgeSleepWakeAndBackgroundHoldGovernance() {
        // Foreground badge reconciliation is permitted ONLY when connected, out of background hold/park,
        // finished resuming/awaiting a post-wake live snapshot, and displaying a live list.
        XCTAssertTrue(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: true,
                holding: false,
                parked: false,
                returningFromPark: false,
                resumingHold: false,
                awaitingReturnSnapshot: false,
                hasDisplayedList: true
            )
        )
        XCTAssertFalse(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: true,
                holding: true,
                parked: false,
                returningFromPark: false,
                resumingHold: false,
                awaitingReturnSnapshot: false,
                hasDisplayedList: true
            )
        )
        XCTAssertFalse(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: true,
                holding: false,
                parked: true,
                returningFromPark: false,
                resumingHold: false,
                awaitingReturnSnapshot: false,
                hasDisplayedList: true
            )
        )
        XCTAssertFalse(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: true,
                holding: false,
                parked: false,
                returningFromPark: true,
                resumingHold: false,
                awaitingReturnSnapshot: false,
                hasDisplayedList: true
            )
        )
        XCTAssertFalse(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: true,
                holding: false,
                parked: false,
                returningFromPark: false,
                resumingHold: true,
                awaitingReturnSnapshot: false,
                hasDisplayedList: true
            )
        )
        XCTAssertFalse(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: true,
                holding: false,
                parked: false,
                returningFromPark: false,
                resumingHold: false,
                awaitingReturnSnapshot: true,
                hasDisplayedList: true
            )
        )
        XCTAssertFalse(
            PhoneBadgePolicy.hasConfirmedLiveSnapshot(
                connected: false,
                holding: false,
                parked: false,
                returningFromPark: false,
                resumingHold: false,
                awaitingReturnSnapshot: false,
                hasDisplayedList: true
            )
        )

        // 30s background hold strips private sessions: never drop a positive badge down to 0 or a smaller public count.
        XCTAssertNil(PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 0, previousBadge: 2))
        XCTAssertNil(PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 1, previousBadge: 2))
        XCTAssertNil(PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 2, previousBadge: 2))
        XCTAssertEqual(PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 3, previousBadge: 2), 3)
        XCTAssertEqual(PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 1, previousBadge: nil), 1)
        XCTAssertNil(PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 0, previousBadge: nil))
        XCTAssertEqual(PhoneBadgePolicy.backgroundHoldBadge(mode: .off, publicBadge: 5, previousBadge: 2), 0)
    }
}
