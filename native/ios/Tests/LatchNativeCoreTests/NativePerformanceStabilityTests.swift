import CryptoKit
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
        let accepted = expectation(description: "All dials reach the loopback listener")
        accepted.expectedFulfillmentCount = 6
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
                accepted.fulfill()
                incoming.start(queue: queue)
                incoming.cancel()
            }
            listener.start(queue: queue)
        }
        defer { listener.cancel() }

        // A malformed root is rejected before NIOTS ever opens a channel.
        let dummySpki = P256.Signing.PrivateKey().publicKey.derRepresentation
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

        await fulfillment(of: [accepted], timeout: 3)
        // Critical invariant: failed connection teardowns must NEVER shut down the shared group.
        // Verify multiple loops from the shared group still execute tasks cleanly afterwards.
        for i in 0..<4 {
            let value = try await NativeHTTPConnection.sharedEventLoopGroup.next().submit { i * 10 + 7 }.get()
            XCTAssertEqual(value, i * 10 + 7)
        }
    }

    func testLostRelayHandshakeReturnsToTheDialerWhileInitialConnectivityCanStillWait() throws {
        let root = P256.Signing.PrivateKey().publicKey.derRepresentation
        for relay in [true, false] {
            let deadline = relay ? NativeRelayHandshakeDeadline() : nil
            let binding: LinkBinding = relay ? .relay(id: Data(repeating: 1, count: 16), route: Data(repeating: 2, count: 32)) : .direct
            let state = try HandshakeState(root: root, knockKey: Data(repeating: 3, count: 32), binding: binding, relayDeadline: deadline)
            let channel = EmbeddedChannel()
            let completion = channel.eventLoop.makePromise(of: Void.self)
            try channel.pipeline.syncOperations.addHandler(HostProofGate(state: state, completion: completion))
            try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
            channel.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.WaitingForConnectivity(transientError: .posix(.ENETDOWN)))
            XCTAssertTrue(channel.isActive)
            deadline?.advanced()
            channel.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.WaitingForConnectivity(transientError: .posix(.ECONNRESET)))
            channel.embeddedEventLoop.run()
            XCTAssertEqual(channel.isActive, !relay)
            _ = try channel.finish(acceptAlreadyClosed: true)
            XCTAssertThrowsError(try completion.futureResult.wait())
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

    func testCancelledProbeSettlesEvenWhenHTTP2ParentCannotFlushTheReset() async throws {
        let parent = NIOAsyncTestingChannel()
        try await parent.register().get()
        let streams = try await parent.configureHTTP2Pipeline(mode: .client, inboundStreamInitializer: { $0.close() })
            .map { $0.sendableView }.get()
        try await parent.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).get()
        let opening = openNativeHTTP2Stream(on: parent.eventLoop, using: streams, response: Int.self) { child, reply in
            child.closeFuture.whenComplete { _ in reply.fail(ChannelError.eof) }
            return child.eventLoop.makeSucceededVoidFuture()
        }
        let child = try await opening.stream.get()
        let head = HTTP2Frame.FramePayload.headers(.init(headers: [
            ":method": "POST", ":scheme": "https", ":authority": "localhost", ":path": "/link/api/native/verification/resume",
        ]))
        try await child.writeAndFlush(head).get()
        parent.isWritable = false
        parent.pipeline.fireChannelWritabilityChanged()
        let data = HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(parent.allocator.buffer(string: "{}")), endStream: true))
        let flush: EventLoopFuture<Void> = child.writeAndFlush(data)
        let finished = expectation(description: "The losing read unwinds before the parent becomes writable")
        let task = Task {
            defer { child.close(promise: nil); finished.fulfill() }
            return try await opening.read(flushed: flush)
        }
        task.cancel()
        await fulfillment(of: [finished], timeout: 3)
        XCTAssertTrue(parent.isActive)
        XCTAssertFalse(parent.isWritable)
        parent.isWritable = true
        parent.pipeline.fireChannelWritabilityChanged()
        _ = try await parent.finish(acceptAlreadyClosed: true)
        do { _ = try await task.value; XCTFail("Cancelled probe returned an answer") }
        catch is CancellationError {}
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

    // MARK: - 5. Post-Connect Stability, Liveness & Reconnect Governance

    func testLivenessHandlerActiveTransferProtectionAndAdaptiveRelayKeepalive() throws {
        func readPings(_ channel: EmbeddedChannel) throws -> [HTTP2PingData] {
            var result: [HTTP2PingData] = []
            while let frame = try channel.readOutbound(as: HTTP2Frame.self) {
                if frame.streamID == .rootStream, case let .ping(data, ack: false) = frame.payload {
                    result.append(data)
                }
            }
            return result
        }

        // 1. Direct LAN (`fast: true`): active inbound DATA while a PING ACK lags behind large payloads
        //    must NEVER falsely tear down the live connection; once traffic stops, dead-peer detection still closes cleanly.
        let direct = EmbeddedChannel(handler: NativeLivenessHandler(fast: true))
        try direct.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? direct.finish(acceptAlreadyClosed: true) }
        XCTAssertEqual(try readPings(direct).count, 1) // Initial PING is outstanding.

        for _ in 0..<5 {
            let chunk = direct.allocator.buffer(string: "payload-chunk")
            try direct.writeInbound(HTTP2Frame(streamID: HTTP2StreamID(1), payload: .data(.init(data: .byteBuffer(chunk)))))
            _ = try direct.readInbound(as: HTTP2Frame.self)
            direct.embeddedEventLoop.advanceTime(by: .seconds(2))
            XCTAssertTrue(direct.isActive, "Healthy Direct LAN transfer must not be killed by delayed PING ACK")
        }

        // Stop inbound traffic: 2 silent fast intervals (4 s) must still detect a genuinely dead peer.
        direct.embeddedEventLoop.advanceTime(by: .seconds(2))
        XCTAssertTrue(direct.isActive)
        XCTAssertEqual(try readPings(direct).count, 1)
        direct.embeddedEventLoop.advanceTime(by: .milliseconds(1999))
        XCTAssertTrue(direct.isActive)
        direct.embeddedEventLoop.advanceTime(by: .milliseconds(1))
        XCTAssertFalse(direct.isActive)

        // 2. Adaptive Relay: steady 30 s SSE heartbeats suppress the 35 s PING to save battery / avoid waking the 40 ms grid,
        //    yet still emit a bidirectional keepalive PING once keepaliveMax (55 s) elapses so uplink NAT and Host stay fresh.
        let relay = EmbeddedChannel(handler: NativeLivenessHandler(
            fast: false,
            pathProbe: true,
            interval: NativeLivenessHandler.adaptiveRelayInterval,
            adaptiveRelay: true
        ))
        try relay.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? relay.finish(acceptAlreadyClosed: true) }
        XCTAssertEqual(try readPings(relay).count, 0) // Adaptive relay starts quietly.

        // First 35 s tick after an inbound SSE heartbeat stays silent (35 s < 55 s keepaliveMax).
        let hb1 = relay.allocator.buffer(string: ": heartbeat\n\n")
        try relay.writeInbound(HTTP2Frame(streamID: HTTP2StreamID(1), payload: .data(.init(data: .byteBuffer(hb1)))))
        _ = try relay.readInbound(as: HTTP2Frame.self)
        relay.embeddedEventLoop.advanceTime(by: .seconds(35))
        XCTAssertEqual(try readPings(relay).count, 0)
        XCTAssertTrue(relay.isActive)

        // A second inbound heartbeat cannot defer the 55 s deadline to the next full 35 s tick.
        let hb2 = relay.allocator.buffer(string: ": heartbeat\n\n")
        try relay.writeInbound(HTTP2Frame(streamID: HTTP2StreamID(1), payload: .data(.init(data: .byteBuffer(hb2)))))
        _ = try relay.readInbound(as: HTTP2Frame.self)
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(19_999))
        XCTAssertEqual(try readPings(relay).count, 0)
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(1))
        let keepalivePings = try readPings(relay)
        XCTAssertEqual(keepalivePings.count, 1)
        // A delayed ACK is evidence of life but cannot move the next uplink deadline from 110 s to 135 s.
        relay.embeddedEventLoop.advanceTime(by: .seconds(25))
        try relay.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(keepalivePings[0], ack: true)))
        _ = try relay.readInbound(as: HTTP2Frame.self)
        relay.embeddedEventLoop.advanceTime(by: .seconds(20))
        try relay.writeInbound(HTTP2Frame(streamID: HTTP2StreamID(1), payload: .data(.init(data: .byteBuffer(hb2)))))
        _ = try relay.readInbound(as: HTTP2Frame.self)
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(9_999))
        XCTAssertTrue(try readPings(relay).isEmpty)
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(1))
        let second = try XCTUnwrap(readPings(relay).first)
        try relay.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(second, ack: true)))
        _ = try relay.readInbound(as: HTTP2Frame.self)
        relay.pipeline.context(handlerType: NativeLivenessHandler.self).whenSuccess { ctx in
            (ctx.handler as? NativeLivenessHandler)?.setStandby(true)
        }
        relay.embeddedEventLoop.run()
        relay.embeddedEventLoop.advanceTime(by: .seconds(120))
        XCTAssertEqual(try readPings(relay).count, 0)
        XCTAssertTrue(relay.isActive)

        // Leaving standby after suppressed keepalive ticks immediately emits ONE PING so Host HTTP/2 liveness refreshes on wake.
        relay.pipeline.context(handlerType: NativeLivenessHandler.self).whenSuccess { ctx in
            (ctx.handler as? NativeLivenessHandler)?.setStandby(false)
        }
        relay.embeddedEventLoop.run()
        let wakePings = try readPings(relay)
        XCTAssertEqual(wakePings.count, 1)
        try relay.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(wakePings[0], ack: true)))
        _ = try relay.readInbound(as: HTTP2Frame.self)

        // Adaptive relay ViabilityUpdate(false) uses wider 8 s probe headroom across cellular handovers before closing.
        relay.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.ViabilityUpdate(isViable: false))
        let handoverProbe = try readPings(relay)
        XCTAssertEqual(handoverProbe.count, 1)
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(7_999))
        XCTAssertTrue(relay.isActive)
        try relay.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(handoverProbe[0], ack: true)))
        _ = try relay.readInbound(as: HTTP2Frame.self)
        relay.embeddedEventLoop.advanceTime(by: .seconds(1))
        XCTAssertTrue(relay.isActive)
    }

    func testFragmentedEventExtendsIdleTimeoutFromItsLastByte() throws {
        let channel = EmbeddedChannel()
        let loop = channel.embeddedEventLoop
        let pair = AsyncThrowingStream<NativeEvent, Error>.makeStream(bufferingPolicy: .bufferingOldest(64))
        let ready = loop.makePromise(of: Void.self)
        let collector = NativeEventCollector(ready: ready, continuation: pair.continuation,
            lease: nil, origin: NativeEventOrigin(), idleTimeoutSeconds: 75)
        try channel.pipeline.syncOperations.addHandler(collector)
        try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? channel.finish(acceptAlreadyClosed: true) }
        try channel.writeInbound(NativeEventCollector.InboundIn.head(.init(version: .http2, status: .ok,
            headers: .init([("content-type", "text/event-stream")]))))
        try ready.futureResult.wait()
        loop.advanceTime(by: .seconds(74))
        func fragment(_ text: String) throws {
            try channel.writeInbound(NativeEventCollector.InboundIn.body(channel.allocator.buffer(string: text)))
        }
        try fragment("data: ")
        for _ in 0..<4096 { try fragment("a") }
        loop.advanceTime(by: .seconds(74))
        XCTAssertTrue(channel.isActive)
        try fragment("\n\n")
        loop.advanceTime(by: .milliseconds(74_999))
        XCTAssertTrue(channel.isActive)
        loop.advanceTime(by: .milliseconds(1))
        XCTAssertFalse(channel.isActive)
    }

    func testEventSlotTrackerSynchronousIdempotentRelease() {
        let tracker = NativeEventSlotTracker()
        guard let first = tracker.tryAcquire(limit: 2),
              let second = tracker.tryAcquire(limit: 2) else {
            return XCTFail("Expected two concurrent event slots")
        }
        XCTAssertEqual(tracker.count, 2)
        XCTAssertNil(tracker.tryAcquire(limit: 2))

        // Synchronous release (and repeated idempotent release from closeFuture/onTermination) frees immediately.
        tracker.release(first)
        tracker.release(first)
        XCTAssertEqual(tracker.count, 1)

        let third = tracker.tryAcquire(limit: 2)
        XCTAssertNotNil(third)
        XCTAssertEqual(tracker.count, 2)

        if let third { tracker.release(third) }
        tracker.release(second)
        tracker.release(second)
        XCTAssertEqual(tracker.count, 0)
    }

    func testPathOwnerPrematureLossEscalatesAndSurvivesBenignSecondaryForget() async throws {
        let owner = NativePathOwner()
        let directA = try NativePathCandidate(id: "direct-a", kind: .direct) { throw NativeFailure.unavailable }
        let directB = try NativePathCandidate(id: "direct-b", kind: .direct) { throw NativeFailure.unavailable }

        // First premature loss places direct-a on a 30 s cooldown.
        await owner.recordPrematureLoss(candidateId: directA.id, kind: .direct)
        let firstDeadline = await owner.upgradeDeadline([directA], preferredRelay: nil)
        XCTAssertNotNil(firstDeadline)
        if let firstDeadline {
            let remaining = ContinuousClock.now.duration(to: firstDeadline)
            XCTAssertGreaterThan(remaining, .seconds(20))
            XCTAssertLessThanOrEqual(remaining, .seconds(35))
        }

        // Benign secondary NWPathMonitor churn preserves premature-loss cooldowns so flapping paths stay quiet.
        await owner.forgetFailures(preservePremature: true)
        let preserved = await owner.upgradeDeadline([directA], preferredRelay: nil)
        XCTAssertNotNil(preserved)
        let directBDeadline = await owner.upgradeDeadline([directB], preferredRelay: nil)
        XCTAssertNil(directBDeadline)

        // Repeated premature loss escalates cooldown to 120 s.
        await owner.recordPrematureLoss(candidateId: directA.id, kind: .direct)
        let secondDeadline = await owner.upgradeDeadline([directA], preferredRelay: nil)
        XCTAssertNotNil(secondDeadline)
        if let secondDeadline {
            let remaining = ContinuousClock.now.duration(to: secondDeadline)
            XCTAssertGreaterThan(remaining, .seconds(100))
        }

        // Real network change or manual user retry clears all cooldowns including premature-loss strikes.
        await owner.forgetFailures()
        let clearedDeadline = await owner.upgradeDeadline([directA], preferredRelay: nil)
        XCTAssertNil(clearedDeadline)
    }

    func testBookPathUpgradeTargetDetectionAndReturnProbeHeadroom() throws {
        let relayId1 = Data(repeating: 0xA1, count: 16)
        let relayId2 = Data(repeating: 0xB2, count: 16)
        let spki1 = Data(repeating: 0x11, count: 32)
        let spki2 = Data(repeating: 0x22, count: 32)
        let discoveryKey = Data(repeating: 0x33, count: 32)
        let url1 = try XCTUnwrap(URL(string: "https://relay-a.example.com"))
        let url2 = try XCTUnwrap(URL(string: "https://relay-b.example.com"))

        let r1 = NativeRelayAddress(relayId: relayId1, url: url1, spkiHash: spki1, passes: [])
        let r2 = NativeRelayAddress(relayId: relayId2, url: url2, spkiHash: spki2, passes: [])
        let lan1 = NativeLanAddress(address: "192.168.1.10", port: 4318, kind: "wifi", prefixLength: 24, gatewayHash: Data(repeating: 0x44, count: 32))
        let lan2 = NativeLanAddress(address: "192.168.1.11", port: 4318, kind: "wifi", prefixLength: 24, gatewayHash: Data(repeating: 0x44, count: 32))

        let oldBook = NativeAddressBook(
            hostId: String(repeating: "a", count: 52),
            deviceId: "dev_" + String(repeating: "b", count: 22),
            generation: 1,
            issuedAt: 1_000,
            expiresAt: 2_000,
            discoveryKey: discoveryKey,
            lan: [lan1],
            relays: [r1, r2],
            payloadHash: Data(repeating: 0x55, count: 32),
            directory: nil
        )
        let renewedSamePaths = NativeAddressBook(
            hostId: oldBook.hostId,
            deviceId: oldBook.deviceId,
            generation: 2,
            issuedAt: 2_000,
            expiresAt: 999_999_999,
            discoveryKey: discoveryKey,
            lan: [lan1],
            relays: [r1, r2],
            payloadHash: Data(repeating: 0x66, count: 32),
            directory: nil
        )
        let reorderedRelay = NativeAddressBook(
            hostId: oldBook.hostId,
            deviceId: oldBook.deviceId,
            generation: 3,
            issuedAt: 3_000,
            expiresAt: 999_999_999,
            discoveryKey: discoveryKey,
            lan: [lan1],
            relays: [r2, r1],
            payloadHash: Data(repeating: 0x77, count: 32),
            directory: nil
        )
        let updatedLan = NativeAddressBook(
            hostId: oldBook.hostId,
            deviceId: oldBook.deviceId,
            generation: 4,
            issuedAt: 4_000,
            expiresAt: 999_999_999,
            discoveryKey: discoveryKey,
            lan: [lan2],
            relays: [r1, r2],
            payloadHash: Data(repeating: 0x88, count: 32),
            directory: nil
        )

        XCTAssertFalse(NativeBookPathChange.invalidatesInstalledPath(
            previous: oldBook,
            current: renewedSamePaths,
            installedKind: .relay,
            installedPathId: LinkBytes.hex(relayId1)
        ))
        XCTAssertFalse(NativeBookPathChange.changesUpgradeTargets(previous: oldBook, current: renewedSamePaths))
        XCTAssertTrue(NativeBookPathChange.changesUpgradeTargets(previous: oldBook, current: reorderedRelay))
        XCTAssertTrue(NativeBookPathChange.changesUpgradeTargets(previous: oldBook, current: updatedLan))

        // Return race gives Relay extra headroom without altering Direct LAN's 300 ms probe contract.
        XCTAssertEqual(NativeReturnRace.probeDuration(for: .direct), .milliseconds(300))
        XCTAssertEqual(NativeReturnRace.probeDuration(for: .relay), .milliseconds(2500))

        // Foreground notice suppression requires active matching route + live transport + confirmed private window.
        XCTAssertEqual(
            PhoneForegroundNoticePresentation.decide(
                isRemotePush: true,
                pushRoute: "route-a",
                activeForegroundRoute: "route-a",
                transportReady: true,
                privateContentVisible: true
            ),
            .suppress
        )
        XCTAssertEqual(
            PhoneForegroundNoticePresentation.decide(
                isRemotePush: true,
                pushRoute: "route-a",
                activeForegroundRoute: "route-a",
                transportReady: false,
                privateContentVisible: true
            ),
            .silentBanner
        )
        XCTAssertEqual(
            PhoneForegroundNoticePresentation.decide(
                isRemotePush: false,
                pushRoute: nil,
                activeForegroundRoute: "route-a",
                transportReady: true,
                privateContentVisible: true
            ),
            .silentBanner
        )
    }

    func testDualStackSamePrimaryRouteAndNotificationRelayDelay() {
        let v4First = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["192.168.1.1:0", "fe80::1%en0:0"])
        let v6First = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["fe80::1%en0:0", "192.168.1.1:0"])
        let v4Only = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["192.168.1.1:0"])
        let v6Only = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["fe80::1%en0:0"])
        let otherRouterSameLinkLocal = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["fe80::1%en0:0", "10.20.0.1:0"])
        let otherV6Only = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["fe80::2%en0:0"])
        let cellular = NativeNetworkSignature(usable: true, interfaces: ["cellular/pdp_ip0"], gateways: ["fe80::1%pdp_ip0:0"])

        // Dual-stack IPv4/IPv6 reordering or IPv6 RA churn on the same router must not tear down holds or dials.
        XCTAssertTrue(v4First.samePrimaryRoute(as: v6First))
        XCTAssertTrue(v6First.samePrimaryRoute(as: v4First))
        XCTAssertTrue(v4Only.samePrimaryRoute(as: v6First))
        XCTAssertTrue(v6Only.samePrimaryRoute(as: v4First))

        // Genuine router switches (different IPv4 even with common fe80::1, different IPv6-only router, or interface handoff) still trigger.
        XCTAssertFalse(v4First.samePrimaryRoute(as: otherRouterSameLinkLocal))
        XCTAssertFalse(v6Only.samePrimaryRoute(as: otherV6Only))
        XCTAssertFalse(v4First.samePrimaryRoute(as: cellular))

        // Pending notification taps start Relay at 0 ms even when a previous direct path won on local Wi-Fi.
        XCTAssertEqual(
            NativeReconnectPolicy.effectiveRelayDelay(
                mode: .auto,
                recovering: false,
                manualRetry: false,
                onLocalNetwork: true,
                directKnown: true,
                lastWinner: .direct,
                notificationPending: true
            ),
            .zero
        )
        XCTAssertEqual(
            NativeReconnectPolicy.effectiveRelayDelay(
                mode: .auto,
                recovering: false,
                manualRetry: false,
                onLocalNetwork: true,
                directKnown: true,
                lastWinner: .direct,
                notificationPending: false
            ),
            .milliseconds(600)
        )
    }

    func testLivenessViabilityRecoveryReprobesAndSurvives() throws {
        func readPings(_ channel: EmbeddedChannel) throws -> [HTTP2PingData] {
            var result: [HTTP2PingData] = []
            while let frame = try channel.readOutbound(as: HTTP2Frame.self) {
                if case let .ping(data, ack: false) = frame.payload { result.append(data) }
            }
            return result
        }

        // Direct LAN: brief ViabilityUpdate(false) followed by ViabilityUpdate(true) re-probes and stays open past the original deadline.
        let direct = EmbeddedChannel(handler: NativeLivenessHandler(fast: true))
        try direct.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? direct.finish(acceptAlreadyClosed: true) }
        guard let initial = try readPings(direct).first else { return XCTFail("Missing initial ping") }
        try direct.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(initial, ack: true)))
        _ = try direct.readInbound(as: HTTP2Frame.self)

        direct.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.ViabilityUpdate(isViable: false))
        let droppedProbe = try readPings(direct)
        XCTAssertEqual(droppedProbe.count, 1)

        // Advance 1.5 s (inside 2 s deadline), then path recovers.
        direct.embeddedEventLoop.advanceTime(by: .milliseconds(1500))
        XCTAssertTrue(direct.isActive)
        direct.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.ViabilityUpdate(isViable: true))
        let freshProbe = try readPings(direct)
        XCTAssertEqual(freshProbe.count, 1)
        XCTAssertNotEqual(freshProbe[0], droppedProbe[0])

        // Advance 1 s past the original 2 s deadline: socket must remain alive because the fresh probe reset the deadline.
        direct.embeddedEventLoop.advanceTime(by: .seconds(1))
        XCTAssertTrue(direct.isActive)
        try direct.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(freshProbe[0], ack: true)))
        _ = try direct.readInbound(as: HTTP2Frame.self)
        direct.embeddedEventLoop.advanceTime(by: .seconds(1))
        XCTAssertTrue(direct.isActive)

        // If the recovered path still never answers the fresh probe, dead-peer detection closes it at the fresh deadline.
        let deadAfterRecover = EmbeddedChannel(handler: NativeLivenessHandler(fast: true))
        try deadAfterRecover.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? deadAfterRecover.finish(acceptAlreadyClosed: true) }
        if let first = try readPings(deadAfterRecover).first {
            try deadAfterRecover.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(first, ack: true)))
            _ = try deadAfterRecover.readInbound(as: HTTP2Frame.self)
        }
        deadAfterRecover.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.ViabilityUpdate(isViable: false))
        _ = try readPings(deadAfterRecover)
        deadAfterRecover.embeddedEventLoop.advanceTime(by: .seconds(1))
        deadAfterRecover.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.ViabilityUpdate(isViable: true))
        _ = try readPings(deadAfterRecover)
        deadAfterRecover.embeddedEventLoop.advanceTime(by: .milliseconds(1999))
        XCTAssertTrue(deadAfterRecover.isActive)
        deadAfterRecover.embeddedEventLoop.advanceTime(by: .milliseconds(1))
        XCTAssertFalse(deadAfterRecover.isActive)
    }

    func testDelayedPeriodicAckIsStillEvidenceBeforeTheSecondMiss() throws {
        let channel = EmbeddedChannel(handler: NativeLivenessHandler(fast: true))
        try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? channel.finish(acceptAlreadyClosed: true) }
        let opening = try XCTUnwrap(channel.readOutbound(as: HTTP2Frame.self))
        guard case let .ping(first, ack: false) = opening.payload else { return XCTFail("Missing first ping") }
        channel.embeddedEventLoop.advanceTime(by: .seconds(2))
        let retry = try XCTUnwrap(channel.readOutbound(as: HTTP2Frame.self))
        guard case let .ping(second, ack: false) = retry.payload else { return XCTFail("Missing second ping") }
        // A 2.5 s RTT answers each ping after its successor went out. The peer is slow but alive.
        channel.embeddedEventLoop.advanceTime(by: .milliseconds(500))
        try channel.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(first, ack: true)))
        channel.embeddedEventLoop.advanceTime(by: .milliseconds(1_500))
        XCTAssertTrue(channel.isActive)
        channel.embeddedEventLoop.advanceTime(by: .milliseconds(500))
        try channel.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(second, ack: true)))
        channel.embeddedEventLoop.advanceTime(by: .seconds(6))
        XCTAssertFalse(channel.isActive)
    }

    func testViabilityLossSupersedesAnInFlightRouteProbe() throws {
        let channel = EmbeddedChannel(handler: NativeLivenessHandler(fast: true))
        try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? channel.finish(acceptAlreadyClosed: true) }
        _ = try channel.readOutbound(as: HTTP2Frame.self)
        channel.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.PathChanged(newPath: NWPathMonitor().currentPath))
        let route = try XCTUnwrap(channel.readOutbound(as: HTTP2Frame.self))
        guard case let .ping(old, ack: false) = route.payload else { return XCTFail("Missing route probe") }
        channel.pipeline.fireUserInboundEventTriggered(NIOTSNetworkEvents.ViabilityUpdate(isViable: false))
        // Traffic buffered before the loss and the previous probe's ACK do not answer a viability probe.
        try channel.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(old, ack: true)))
        let bytes = channel.allocator.buffer(string: "chunk")
        try channel.writeInbound(HTTP2Frame(streamID: HTTP2StreamID(1), payload: .data(.init(data: .byteBuffer(bytes)))))
        channel.embeddedEventLoop.advanceTime(by: .seconds(2))
        XCTAssertFalse(channel.isActive)
    }

    func testPaddingStandbyWakeUsesFastActiveSlot() throws {
        let handler = NativePaddingHandler(mode: .adaptive)
        let channel = EmbeddedChannel(handler: handler)
        try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        defer { _ = try? channel.finish(acceptAlreadyClosed: true) }

        // Enter standby and advance past the initial grid timer so the pacer is parked in standby.
        channel.pipeline.context(handlerType: NativePaddingHandler.self).whenSuccess { ctx in
            (ctx.handler as? NativePaddingHandler)?.setStandby(true)
        }
        channel.embeddedEventLoop.run()
        Thread.sleep(forTimeInterval: 0.05)
        channel.embeddedEventLoop.advanceTime(by: .seconds(15))
        while try channel.readOutbound(as: ByteBuffer.self) != nil {}

        // Queue a recheck payload and wake from standby; dispatch must happen within the 40 ms active slot (< 60 ms),
        // not wait up to 250 ms for the idle grid.
        var payload = channel.allocator.buffer(capacity: 16)
        payload.writeString("recheck-probe")
        channel.writeAndFlush(payload, promise: nil)
        channel.pipeline.context(handlerType: NativePaddingHandler.self).whenSuccess { ctx in
            (ctx.handler as? NativePaddingHandler)?.setStandby(false)
        }
        channel.embeddedEventLoop.run()
        Thread.sleep(forTimeInterval: 0.05)
        channel.embeddedEventLoop.advanceTime(by: .milliseconds(50))
        let cell = try XCTUnwrap(try channel.readOutbound(as: ByteBuffer.self))
        XCTAssertEqual(cell.readableBytes, NativePaddingPacer.small)
        var decoder = NativePaddingWire.Decoder()
        let decoded = try decoder.feed(cell.withUnsafeReadableBytes { Data($0) })
        XCTAssertEqual(decoded.first, Data("recheck-probe".utf8))
    }

    @MainActor
    func testStreamRecoveryRetriesTransientBlipOnlyOnLiveChannelAndDeduplicatesHomeSurface() async {
        var probes = 0
        let recovered = await PhoneUnlock.recoverStream(
            NativeFailure.unavailable,
            current: { true },
            isConnectionAlive: { true },
            readCheckpoint: { () async throws -> String in
                probes += 1
                if probes == 1 { throw NativeFailure.resultUnknown }
                return "ok"
            }
        )
        XCTAssertEqual(probes, 2)
        XCTAssertEqual(recovered?.action, .retryEvents)
        XCTAssertEqual(recovered?.snapshot, "ok")

        var deadProbes = 0
        let dead = await PhoneUnlock.recoverStream(
            NativeFailure.unavailable,
            current: { true },
            isConnectionAlive: { false },
            readCheckpoint: { () async throws -> String in
                deadProbes += 1
                throw NativeFailure.unavailable
            }
        )
        XCTAssertEqual(deadProbes, 1)
        XCTAssertEqual(dead?.action, .reconnect)

        // Single-indicator rule: once dockCard is shown, navActivity steps down to .none.
        let reconnectingShown = PhoneHomeConnectionSurface.resolve(
            connected: true, offline: false, restoring: true, reconnectingVisible: true,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
            connectingQuietVisible: true, slowConnectingVisible: true, recoveringInitialList: false, hasVisibleRows: true
        )
        XCTAssertEqual(reconnectingShown.dockCard, .reconnecting)
        XCTAssertEqual(reconnectingShown.navActivity, .none)

        let retryingOffline = PhoneHomeConnectionSurface.resolve(
            connected: false, offline: false, restoring: false, reconnectingVisible: false,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: true, retryingFromOffline: true,
            connectingQuietVisible: true, slowConnectingVisible: true, recoveringInitialList: false, hasVisibleRows: true
        )
        XCTAssertEqual(retryingOffline.dockCard, .offline(retrying: true))
        XCTAssertEqual(retryingOffline.navActivity, .none)
    }

    func testDualComputerWinningPathIsolationAndWakeGatewayPopulation() {
        var winners = NativeWinningPaths()
        let homeGateway = Data(repeating: 0xAA, count: 32)
        let cafeGateway = Data(repeating: 0xBB, count: 32)

        // Mac A (home LAN) wins via .direct; Mac B (remote office) on the exact same Wi-Fi gateway must NOT inherit .direct!
        winners.record(.direct, gateway: homeGateway, hostId: "host_home_mac")
        XCTAssertEqual(winners.winner(gateway: homeGateway, hostId: "host_home_mac"), .direct)
        XCTAssertNil(winners.winner(gateway: homeGateway, hostId: "host_office_mac"))
        XCTAssertEqual(
            NativeReconnectPolicy.relayDelay(
                directKnown: true,
                lastWinner: winners.winner(gateway: homeGateway, hostId: "host_office_mac")
            ),
            .milliseconds(250)
        )

        winners.record(.relay, gateway: homeGateway, hostId: "host_office_mac")
        XCTAssertEqual(winners.winner(gateway: homeGateway, hostId: "host_home_mac"), .direct)
        XCTAssertEqual(winners.winner(gateway: homeGateway, hostId: "host_office_mac"), .relay)
        XCTAssertNil(winners.winner(gateway: cafeGateway, hostId: "host_home_mac"))

        // Wake transient: NWPathMonitor reports `wifi/en0` with `gateways: []` first and fills `["192.168.1.1"]` right after.
        let wakeInitial = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: [])
        let wakePopulated = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["192.168.1.1"])
        XCTAssertTrue(wakeInitial.samePrimaryRoute(as: wakePopulated))

        // Losing an already-known gateway, switching routers, or switching Wi-Fi -> Cellular still registers as a route change.
        XCTAssertFalse(wakePopulated.samePrimaryRoute(as: wakeInitial))
        let differentRouter = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["192.168.2.1"])
        XCTAssertFalse(wakePopulated.samePrimaryRoute(as: differentRouter))
        let cellular = NativeNetworkSignature(usable: true, interfaces: ["cellular/pdp_ip0"], gateways: ["10.0.0.1"])
        XCTAssertFalse(wakePopulated.samePrimaryRoute(as: cellular))
    }

    func testAdaptiveInnerPaddingInstantLargePromotionAndOuterCoverGuard() {
        // Adaptive without outer cover promotes > 1021 B immediately on the first 40 ms slot even during protect().
        var adaptive = NativePaddingPacer(openedMs: 0, mode: .adaptive, outerCovered: false)
        adaptive.protect(nowMs: 0)
        XCTAssertEqual(adaptive.clocked(nowMs: 40, queued: 8_192).size, NativePaddingPacer.large)

        // Adaptive WITH outer cover holds 1024 B small cells during the 3.5 s outer-cover window, then promotes to 16 KiB.
        var covered = NativePaddingPacer(openedMs: 0, mode: .adaptive, outerCovered: true)
        XCTAssertEqual(covered.clocked(nowMs: 40, queued: 8_192).size, NativePaddingPacer.small)
        XCTAssertEqual(covered.clocked(nowMs: 3_480, queued: 8_192).size, NativePaddingPacer.small)
        XCTAssertEqual(covered.clocked(nowMs: 3_520, queued: 8_192).size, NativePaddingPacer.large)

        // Strict mode preserves its 1 s ramp and 15 s post-protect small-cell cover invariant.
        var strict = NativePaddingPacer(openedMs: 0, mode: .strict, outerCovered: false)
        XCTAssertEqual(strict.clocked(nowMs: 40, queued: 8_192).size, NativePaddingPacer.small)
        XCTAssertEqual(strict.clocked(nowMs: 1_000, queued: 8_192).size, NativePaddingPacer.large)
        strict.protect(nowMs: 1_000)
        XCTAssertEqual(strict.clocked(nowMs: 2_000, queued: 8_192).size, NativePaddingPacer.small)
        XCTAssertEqual(strict.clocked(nowMs: 16_000, queued: 8_192).size, NativePaddingPacer.large)
    }

    func testListWatcherDeferRestartAndDropSafety() async {
        let watcher = NativeListWatcher(interval: .seconds(30), dialTimeout: .milliseconds(200), publish: { _ in })
        await watcher.networkChanged(deferRestart: true)
        await watcher.resumeAfterNetworkChange()
        await watcher.drop(id: "host_secondary")
        let openCount = await watcher.openConnections()
        XCTAssertEqual(openCount, 0)
        await watcher.close()
    }

    func testListWatcherFastRetryBeforeOfflineAndAutoConcurrentRelayHeadStart() async throws {
        final class StateLog: @unchecked Sendable {
            private let lock = NSLock()
            private var items: [NativeComputerState] = []
            private var relayStartedAt: ContinuousClock.Instant?
            func record(_ state: NativeComputerState) {
                lock.lock(); defer { lock.unlock() }
                items.append(state)
            }
            func states() -> [NativeComputerState] {
                lock.lock(); defer { lock.unlock() }
                return items
            }
            func markRelayStarted() {
                lock.lock(); defer { lock.unlock() }
                if relayStartedAt == nil { relayStartedAt = .now }
            }
            func relayStart() -> ContinuousClock.Instant? {
                lock.lock(); defer { lock.unlock() }
                return relayStartedAt
            }
        }

        let log = StateLog()
        // Use a long 30 s normal interval with a 150 ms backoffCap so only the fast-retry early wakeup can trigger attempt #2 quickly.
        let watcher = NativeListWatcher(
            limit: 1,
            interval: .seconds(30),
            backoffCap: .milliseconds(150),
            dialTimeout: .milliseconds(900),
            publish: { reading in log.record(reading.state) }
        )
        let dummyDevice = PreparedNativeDevice(
            hostId: "host_b",
            deviceId: "dev_b",
            rootSpki: P256.Signing.PrivateKey().publicKey.derRepresentation,
            knockKey: Data(repeating: 0x33, count: 32),
            signedAddressBook: "",
            bookGeneration: 0,
            bookHash: Data(repeating: 0, count: 32)
        )
        let startedAt = ContinuousClock.now
        let target = NativeWatchTarget(id: "host_b", device: dummyDevice, mode: .auto) {
            [
                try NativePathCandidate(id: "stale-lan", kind: .direct) {
                    // Simulate a dead LAN IP hanging for 3 seconds when away from home.
                    try await Task.sleep(for: .seconds(3))
                    throw NativeFailure.unavailable
                },
                try NativePathCandidate(id: "home-relay", kind: .relay) {
                    log.markRelayStarted()
                    throw NativeFailure.unavailable
                },
            ]
        }
        await watcher.watch([target], token: UUID())

        // Wait for the relay candidate to start after the 500 ms direct head-start (well under the 3 s direct timeout!).
        for _ in 0..<80 where log.relayStart() == nil {
            try await Task.sleep(for: .milliseconds(25))
        }
        guard let relayAt = log.relayStart() else {
            await watcher.close()
            XCTFail("Expected .auto mode to race relay after 500 ms head-start without waiting 3 s on dead direct LAN")
            return
        }
        let headStartElapsed = startedAt.duration(to: relayAt)
        XCTAssertGreaterThanOrEqual(headStartElapsed, .milliseconds(400))
        XCTAssertLessThan(headStartElapsed, .milliseconds(1_800))

        // Despite `interval == 30 s`, failure #1 schedules an immediate fast retry (`backoffCap == 150 ms`) so attempt #2 runs right away.
        for _ in 0..<160 where (await watcher.dialCount("host_b")) < 4 {
            try await Task.sleep(for: .milliseconds(25))
        }
        await watcher.close()
        XCTAssertEqual(log.states().first, .connecting)
        XCTAssertTrue(log.states().contains(.offline))
        let totalDials = await watcher.dialCount("host_b")
        XCTAssertGreaterThanOrEqual(totalDials, 4) // 2 candidates × >= 2 rounds within < 4 s despite 30 s interval
    }
}
