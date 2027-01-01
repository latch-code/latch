import Darwin
import Foundation
@testable import LatchNativeCore

/**
 * Verifies the iOS optimization & UX fixes in LatchNativeCore:
 * 1. Lock-free RFC 3339 `PhoneTime.parse` exact parity with `ISO8601DateFormatter` (leap years, fractions, offsets, invalid dates).
 * 2. `EncryptedVault.writeSealed` preserves `fileIndex` across sequential writes AND still invalidates on external directory mutation.
 * 3. `PhoneTurn` O(1) `contentVersion` stays unchanged on settled turns across streaming / incremental updates while bumping on live turn edits.
 * 4. `PhoneConversation.plainTextChunks`, `longUserPreview`, and `visible` ASCII fast path vs hidden Unicode escaping.
 * 5. `PhoneSubagents` displayTitle dedup, running last-tool ticker fallback, duration/token formatting, and `PhoneQueueControl.activeRunId`.
 */
func phoneOptimizationsFixture() async throws -> [String: Any] {
    // 1. RFC 3339 PhoneTime.parse parity against ISO8601DateFormatter
    let frac = ISO8601DateFormatter()
    frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let whole = ISO8601DateFormatter()
    whole.formatOptions = [.withInternetDateTime]
    let validSamples = [
        "1970-01-01T00:00:00Z",
        "2024-02-29T23:59:59.999Z",
        "2026-12-15T19:40:21+08:00",
        "2026-07-04T08:15:30.123-05:30",
        "2026-01-01T00:00:00.5Z",
    ]
    var rfcParity = true
    for sample in validSamples {
        let got = PhoneTime.parse(.string(sample))
        let expected = frac.date(from: sample) ?? whole.date(from: sample)
        guard let got, let expected, abs(got.timeIntervalSince1970 - expected.timeIntervalSince1970) < 0.000_002 else {
            rfcParity = false
            break
        }
    }
    if let micro = PhoneTime.parse(.string("2026-07-04T08:15:30.123456-05:30")),
       let lowerZ = PhoneTime.parse(.string("2026-06-30T12:00:00z")),
       let upperZ = PhoneTime.parse(.string("2026-06-30T12:00:00Z")) {
        let base = frac.date(from: "2026-07-04T08:15:30.123-05:30")!
        if abs((micro.timeIntervalSince1970 - base.timeIntervalSince1970) - 0.000_456) > 0.000_002 { rfcParity = false }
        if abs(lowerZ.timeIntervalSince1970 - upperZ.timeIntervalSince1970) > 0.000_002 { rfcParity = false }
    } else {
        rfcParity = false
    }
    let invalidSamples = ["", "not-a-date", "2025-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-04-31T00:00:00Z", "2026-01-01T25:00:00Z"]
    let rfcRejectsInvalid = invalidSamples.allSatisfy { PhoneTime.parse(.string($0)) == nil }

    // 2. Vault fileIndex preserved across sequential writes, invalidated on external mutation
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-opt-vault-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vault = try EncryptedVault(directory: directory, key: LinkBytes.random(32), binding: "opt-fixture")
    try await vault.storeMetadata(Data("one".utf8), name: "a")
    let indexedAfterFirst = await vault.hasFileIndex
    try await vault.storeMetadata(Data("two".utf8), name: "b")
    let indexedAfterSecond = await vault.hasFileIndex
    try await vault.storeMetadata(Data("three".utf8), name: "a")
    let indexedAfterOverwrite = await vault.hasFileIndex
    let readBackA = try await vault.metadata(name: "a").flatMap { String(data: $0, encoding: .utf8) }
    let readBackB = try await vault.metadata(name: "b").flatMap { String(data: $0, encoding: .utf8) }
    // Simulate an external directory mutation (touch a stray file directly in the vault directory).
    let stray = directory.appendingPathComponent("stray-external")
    // Ensure mtime visibly advances even on coarse filesystem timestamps.
    try? await Task.sleep(for: .milliseconds(20))
    FileManager.default.createFile(atPath: stray.path, contents: Data("x".utf8), attributes: [.posixPermissions: 0o600])
    _ = try? await vault.metadata(name: "a")
    let invalidatedByExternal = await !vault.hasFileIndex

    // 3. PhoneTurn O(1) contentVersion stability across streaming & tail updates
    var transcript = PhoneTranscriptTurns()
    let m1 = NativeJSON.object(["id": .string("u1"), "role": .string("user"), "text": .string("First")])
    let a1 = NativeJSON.object(["id": .string("a1"), "role": .string("assistant"), "text": .string("Done 1")])
    let m2 = NativeJSON.object(["id": .string("u2"), "role": .string("user"), "text": .string("Second")])
    let a2 = NativeJSON.object(["id": .string("a2"), "role": .string("assistant"), "text": .string("Working")])
    transcript.update(.object(["messages": .array([m1, a1, m2, a2]), "liveText": .string("hel")]))
    let settledV0 = transcript.turns[0].contentVersion
    let liveV0 = transcript.turns[1].contentVersion
    transcript.update(.object(["messages": .array([m1, a1, m2, a2]), "liveText": .string("hello world")]))
    let settledSameVersion = settledV0 != 0 && transcript.turns[0].contentVersion == settledV0
    let liveBumpedVersion = transcript.turns[1].contentVersion != liveV0 && transcript.turns[1].contentVersion != 0
    let a2Done = NativeJSON.object(["id": .string("a2"), "role": .string("assistant"), "text": .string("Working finished")])
    transcript.update(.object(["messages": .array([m1, a1, m2, a2Done])]))
    let settledPreservedOnTailCommit = transcript.turns[0].contentVersion == settledV0
    let adHocEqual = PhoneTurn(id: "x", user: m1, replies: [a1]) == PhoneTurn(id: "x", user: m1, replies: [a1])
    let adHocNotEqual = PhoneTurn(id: "x", user: m1, replies: [a1]) != PhoneTurn(id: "x", user: m1, replies: [a2])

    // 4. Long user text chunking, preview threshold, and visible() ASCII fast path
    let longLines = (0..<120).map { "第 \($0) 行：检查长文本分块与零黑屏渲染效果。0123456789" }.joined(separator: "\n")
    let chunks = PhoneConversation.plainTextChunks(longLines, maxUnits: 1_200)
    let chunksBounded = chunks.count > 1 && chunks.allSatisfy { $0.utf16.count <= 1_200 }
    let chunksLossless = chunks.joined(separator: "\n") == longLines
    let spaced = "\n\n标题" + String(repeating: "\n", count: 200) + "结尾\n"
    let spacedChunks = PhoneConversation.plainTextChunks(spaced)
    let carriageReturns = String(repeating: "update\r", count: 100)
    let blankLinesPreserved = spacedChunks.joined(separator: "\n") == spaced
        && spacedChunks.allSatisfy { $0.utf8.count(where: { $0 == 10 }) < 64 }
        && PhoneConversation.plainTextChunks(carriageReturns).count == 2
        && PhoneConversation.longUserPreview(carriageReturns) != nil
    let hugeSingleLine = String(repeating: "abcdef1234", count: 350) // 3500 chars with no newlines
    let singleLineChunks = PhoneConversation.plainTextChunks(hugeSingleLine, maxUnits: 1_200)
    let singleLineLossless = singleLineChunks.count == 3 && singleLineChunks.joined() == hugeSingleLine
    let previewShortNil = PhoneConversation.longUserPreview("短消息内容") == nil
    let previewLong = PhoneConversation.longUserPreview(longLines)
    let previewLongValid = previewLong != nil && previewLong!.preview.hasSuffix("…") && previewLong!.totalChars == longLines.count
    let quoted = "[conversation-ref:00000000-0000-0000-0000-000000000000] 上次讨论 · read_conversation_reference\n请检查\u{200B}这段内容。"
    let previewQuote = PhoneConversation.longUserPreview(quoted + hugeSingleLine)?.preview
    let previewLabelVisible = previewQuote?.hasPrefix("〔会话：上次讨论〕\n请检查\\u{200B}这段内容。") == true
    let visibleASCII = PhoneConversation.visible("Hello world\n\t123!") == "Hello world\n\t123!"
    let visibleHidden = PhoneConversation.visible("a\u{200B}b") == "a\\u{200B}b"
    let visibleSingleLine = PhoneConversation.visible("a\nb", preservingLayout: false) == "a\\u{A}b"

    // 5. Subagent row metadata, displayTitle dedup, running last-tool ticker fallback, queue activeRunId
    let dedupTitle = PhoneSubagents.displayTitle("子 Agent", inGroup: false) == "子 Agent"
        && PhoneSubagents.displayTitle("Halley", inGroup: false) == "子 Agent Halley"
        && PhoneSubagents.displayTitle("Halley", inGroup: true) == "Halley"
    let runningSubagent = NativeJSON.object([
        "id": .string("sub_1"),
        "role": .string("tool"),
        "startedAt": .string("2026-12-15T10:00:00Z"),
        "subagent": .object([
            "title": .string("Halley"),
            "role": .string("research"),
            "workspaceMode": .string("branch"),
            "status": .string("running"),
            "truncated": .bool(true),
            "stats": .object([
                "toolCount": .number(5),
                "startedAt": .string("2026-12-15T10:00:00Z"),
                "completedAt": .string("2026-12-15T10:01:18Z"),
                "usage": .object(["inputTokens": .number(11_200), "outputTokens": .number(3_000)]),
            ]),
            "steps": .array([
                .object(["id": .string("t1"), "role": .string("tool"), "state": .string("completed"),
                         "tool": .object(["kind": .string("read"), "title": .string("PhoneModel.swift")])]),
            ]),
        ]),
    ])
    let subRow = PhoneSubagents.row(runningSubagent, requested: false, canStop: true)
    let nestedCoordinator = NativeJSON.object([
        "id": .string("sub_coord"),
        "role": .string("tool"),
        "subagent": .object([
            "title": .string("Security UX Investigator"),
            "role": .string("DeepInvestigator"),
            "status": .string("running"),
            "stats": .object(["toolCount": .number(1)]),
            "steps": .array([
                .object([
                    "id": .string("sub_l0"),
                    "role": .string("tool"),
                    "subagent": .object([
                        "title": .string("Improvement Worker"),
                        "status": .string("running"),
                        "stats": .object(["toolCount": .number(27)]),
                        "steps": .array([
                            .object(["id": .string("r1"), "role": .string("tool"), "state": .string("running"),
                                     "tool": .object(["kind": .string("read"), "title": .string("server.ts:11545")])]),
                        ]),
                    ]),
                ]),
                .object(["id": .string("wait1"), "role": .string("assistant"),
                         "text": .string("Waiting for Improvement Worker to report findings.")]),
            ]),
        ]),
    ])
    let coordRow = PhoneSubagents.row(nestedCoordinator, requested: false, canStop: false)
    let subMetaOk = subRow?.rawStatus == "running"
        && subRow?.workspaceMode == "独立分支"
        && subRow?.truncated == true
        && subRow?.durationMs == 78_000
        && subRow?.tokens == 14_200
        && subRow?.ticker?.contains("PhoneModel.swift") == true
        && coordRow?.stepCount == 27
        && coordRow?.ticker?.contains("Improvement Worker ·") == true
        && coordRow?.ticker?.contains("server.ts:11545") == true
        && PhoneSubagents.formatDuration(seconds: 78) == "1m 18s"
        && PhoneSubagents.formatTokens(14_200) == "14.2k"
    let runFromLive = PhoneQueueControl.activeRunId(
        detail: .object(["summary": .object(["live": .object(["runId": .string("run_live_1")])])]),
        summary: .null
    ) == "run_live_1"
    let runFromSummary = PhoneQueueControl.activeRunId(
        detail: .object(["summary": .object(["runId": .string("run_old")])]),
        summary: .object(["live": .object(["runId": .string("run_fresh")])])
    ) == "run_fresh"

    // 6. Specific file/image preview failure classification (and 8-20 MiB image eligibility)
    let largeImgMeta = NativeJSON.object([
        "handle": .string("h_12345678901234567890"),
        "etag": .string("\"0123456789abcdef0123456789abcdef\""),
        "kind": .string("image"),
        "mime": .string("image/png"),
        "name": .string("desktop-dark.png"),
        "size": .number(12_000_000),
        "actions": .object(["preview": .bool(true)]),
    ])
    let hugeImgMeta = NativeJSON.object([
        "handle": .string("h_12345678901234567890"),
        "etag": .string("\"0123456789abcdef0123456789abcdef\""),
        "kind": .string("image"),
        "mime": .string("image/png"),
        "name": .string("huge.png"),
        "size": .number(25_000_000),
        "actions": .object(["preview": .bool(true)]),
    ])
    let refusedPixelsMeta = NativeJSON.object([
        "kind": .string("image"),
        "mime": .string("image/png"),
        "name": .string("tall.png"),
        "refused": .object(["preview": .string("file-too-large")]),
    ])
    let secretMeta = NativeJSON.object(["secret": .bool(true), "kind": .string("text"), "name": .string(".env")])
    let zipMeta = NativeJSON.object([
        "handle": .string("h_12345678901234567890"),
        "etag": .string("\"0123456789abcdef0123456789abcdef\""),
        "kind": .string("binary"),
        "mime": .string("application/octet-stream"),
        "name": .string("archive.zip"),
        "size": .number(1024),
        "actions": .object(["preview": .bool(false)]),
    ])
    let previewFailureOk = PhonePreviewFailure.checkMetadata(largeImgMeta) == nil
        && PhonePreviewFailure.checkMetadata(hugeImgMeta) == .tooLarge(isImage: true)
        && PhonePreviewFailure.checkMetadata(refusedPixelsMeta) == .tooLarge(isImage: true)
        && PhonePreviewFailure.checkMetadata(secretMeta) == .secret
        && PhonePreviewFailure.checkMetadata(zipMeta) == .unsupported
        && PhonePreviewFailure.fromResolveStatus("missing") == .missing
        && PhonePreviewFailure.fromResolveStatus("outside") == .outside
        && PhonePreviewFailure.fromResolveStatus("protected") == .protectedPath
        && PhonePreviewFailure.missing.userMessage.contains("找不到")
        && PhonePreviewFailure.tooLarge(isImage: true).userMessage.contains("图片")

    // 7. Relay recovery banner timing, unified banner state machine, single-indicator deduplication, and per-row session action copy
    let t0 = ContinuousClock.now
    var reconnectUI = PhoneReconnectPresentation()
    let lost = reconnectUI.begin(at: t0)
    let noticeAt = lost.flatMap { reconnectUI.reconnectingDeadline(for: $0) }
    let reconnectNoticeTimingOk = lost != nil
        && noticeAt == t0.advanced(by: PhoneReconnectPresentation.noticeDelay)
        && !reconnectUI.shouldShowReconnecting(at: t0.advanced(by: .milliseconds(1_999)), for: lost!)
        && reconnectUI.shouldShowReconnecting(at: t0.advanced(by: .milliseconds(2_000)), for: lost!)
        && !reconnectUI.shouldShowOffline(at: t0.advanced(by: .milliseconds(2_000)), for: lost!)
    let bannerStateOk = PhoneReconnectPresentation.bannerState(
            connected: true, offline: false, restoring: false, reconnectingVisible: false,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, connectingVisible: false
        ) == .hidden
        && PhoneReconnectPresentation.bannerState(
            connected: true, offline: false, restoring: true, reconnectingVisible: false,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, connectingVisible: false
        ) == .hidden
        && PhoneReconnectPresentation.bannerState(
            connected: true, offline: false, restoring: true, reconnectingVisible: true,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, connectingVisible: false
        ) == .reconnecting
        && PhoneReconnectPresentation.bannerState(
            connected: true, offline: false, restoring: true, reconnectingVisible: false,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: true, connectingVisible: false
        ) == .reconnecting
        && PhoneReconnectPresentation.bannerState(
            connected: false, offline: true, restoring: false, reconnectingVisible: false,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, connectingVisible: false
        ) == .offline
        && PhoneReconnectPresentation.bannerState(
            connected: false, offline: false, restoring: false, reconnectingVisible: false,
            hasHostNotice: true, hasSelectedHost: true, retryInitiated: false, connectingVisible: false
        ) == .hostNotice
        && PhoneReconnectPresentation.bannerState(
            connected: false, offline: false, restoring: false, reconnectingVisible: false,
            hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, connectingVisible: true
        ) == .connecting
    let actionKindOk = PhoneSessionActionKind.delete.inFlightLabel == "正在删除…"
        && !PhoneSessionActionKind.delete.setsValue
        && PhoneSessionActionKind.archive(true).inFlightLabel == "正在归档…"
        && PhoneSessionActionKind.archive(true).setsValue
        && PhoneSessionActionKind.pin(true).setsValue
        && PhoneSessionActionKind.rename.setsValue
        && PhoneSessionActionKind.delete.blockedWords(restoring: true, offline: false, computer: "Mac").contains("正在重连")
        && PhoneSessionActionKind.delete.blockedWords(restoring: false, offline: true, computer: "Mac").contains("不在线")
        && PhoneSessionActionKind.delete.unknownResultWords(computer: "Mac").contains("未能确认是否已删除会话")
        && PhoneSessionActionKind.delete.unavailableWords(computer: "Mac").contains("未能删除会话")
        && PhoneReconnectCopy.menuUnavailableReason(restoring: true, offline: false) == "正在重连…"
        && PhoneReconnectCopy.menuUnavailableReason(restoring: false, offline: true) == "电脑不在线"

    // 8. Connection mode preference, smart cellular/manual relay delay, direct delay & cooldown bounds
    let connectionModeOk = NativeConnectionMode.auto.effective(hasRelay: false) == .auto
        && NativeConnectionMode.relayPreferred.effective(hasRelay: true) == .relayPreferred
        && NativeConnectionMode.relayPreferred.effective(hasRelay: false) == .auto
        && NativeConnectionMode.relayOnly.effective(hasRelay: true) == .relayOnly
        && NativeConnectionMode.relayOnly.effective(hasRelay: false) == .auto
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .auto, recovering: false, manualRetry: false, onLocalNetwork: false, directKnown: true, lastWinner: .direct) == .zero
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .auto, recovering: false, manualRetry: true, onLocalNetwork: true, directKnown: true, lastWinner: .direct) == .zero
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .auto, recovering: true, manualRetry: false, onLocalNetwork: true, directKnown: true, lastWinner: .direct) == .zero
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .relayPreferred, recovering: false, manualRetry: false, onLocalNetwork: true, directKnown: true, lastWinner: .direct) == .zero
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .relayOnly, recovering: false, manualRetry: false, onLocalNetwork: true, directKnown: true, lastWinner: .direct) == .zero
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .auto, recovering: false, manualRetry: false, onLocalNetwork: true, directKnown: true, lastWinner: nil) == .milliseconds(250)
        && NativeReconnectPolicy.effectiveRelayDelay(mode: .auto, recovering: false, manualRetry: false, onLocalNetwork: true, directKnown: false, lastWinner: .direct) == .milliseconds(600)
        && NativeReconnectPolicy.directDelay(mode: .relayPreferred, hasRelay: true) == .milliseconds(1500)
        && NativeReconnectPolicy.directDelay(mode: .relayPreferred, hasRelay: false) == .zero
        && NativeReconnectPolicy.directDelay(mode: .auto, hasRelay: true) == .zero
        && NativePathOwner.relayCooldown < NativePathOwner.directCooldown
        && NativePathOwner.backupRelayStagger == .milliseconds(1500)

    // 9. App icon badge policy, duration formatting, cache signature invalidation & terminal outcome duration
    let sampleSummary = PhoneNotificationSummary(
        entries: [], decisionCount: 1, problemCount: 1, readyUnreadCount: 3, badgeCount: 5, urgentBadgeCount: 2, unreadCount: 4
    )
    let sigBase: NativeJSON = .object([
        "notifications": .object(["sequence": .number(1), "activeIds": .array([])]),
        "approvals": .array([]),
        "tasks": .array([.object(["id": .string("s1"), "status": .string("running"), "pendingQuestions": .number(0)])]),
    ])
    let sigQuestion: NativeJSON = .object([
        "notifications": .object(["sequence": .number(1), "activeIds": .array([])]),
        "approvals": .array([]),
        "tasks": .array([.object(["id": .string("s1"), "status": .string("running"), "pendingQuestions": .number(2)])]),
    ])
    let sigFailed: NativeJSON = .object([
        "notifications": .object(["sequence": .number(1), "activeIds": .array([])]),
        "approvals": .array([]),
        "tasks": .array([.object(["id": .string("s1"), "status": .string("failed"), "board": .object(["group": .string("attention"), "reason": .string("failed")])])]),
    ])
    let nowAnchor = Date(timeIntervalSince1970: 1_800_000_200)
    let prevRunning = [PhoneRunningSession(session: "s1", activity: .command, startedAt: Date(timeIntervalSince1970: 1_800_000_065), presetAgent: "codex", isPrivate: false, publicTitle: "重构通知系统")]
    let settledSnap: NativeJSON = .object([
        "tasks": .array([.object(["id": .string("s1"), "title": .string("重构通知系统"), "status": .string("idle"), "runOutcome": .string("completed")])])
    ])
    let terminal = PhoneQuestionAttention.terminalOutcome(for: prevRunning, in: settledSnap, now: nowAnchor)
    let openTeamSnap: NativeJSON = .object([
        "tasks": .array([.object(["id": .string("s1"), "title": .string("重构通知系统"), "status": .string("idle"), "runOutcome": .string("completed")])]),
        "teams": .array([.object(["id": .string("tem_1"), "leadSessionId": .string("s1"), "state": .string("running")])]),
    ])
    let openTeamTerminal = PhoneQuestionAttention.terminalOutcome(for: prevRunning, in: openTeamSnap, now: nowAnchor)

    // Notification lifecycle governance: running sessions hide prior completions, multi-turn completions deduplicate to 1,
    // cacheSignature invalidates on idle <-> running transitions, and foreground banners retract when a session resumes running.
    let governanceSnap: NativeJSON = .object([
        "tasks": .array([
            .object(["id": .string("s_running"), "title": .string("Latch Cross-Agent Review"), "status": .string("running")]),
            .object(["id": .string("s_multi"), "title": .string("Clicking Causes Page Jump"), "status": .string("idle"), "runOutcome": .string("completed")]),
            .object(["id": .string("s_lead"), "title": .string("Team Lead"), "status": .string("idle"), "runOutcome": .string("completed")]),
        ]),
        "teams": .array([
            .object(["id": .string("tem_lead"), "leadSessionId": .string("s_lead"), "state": .string("running")]),
        ]),
        "notifications": .object([
            "sequence": .number(5),
            "activeIds": .array([.string("rdy:s_multi:r3")]),
            "items": .array([
                .object(["seq": .number(1), "eventId": .string("rdy:s_running:r1"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_running"), "sessionTitle": .string("Latch Cross-Agent Review"), "active": .bool(false)]),
                .object(["seq": .number(2), "eventId": .string("rdy:s_multi:r1"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_multi"), "sessionTitle": .string("Clicking Causes Page Jump"), "active": .bool(false)]),
                .object(["seq": .number(3), "eventId": .string("rdy:s_multi:r2"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_multi"), "sessionTitle": .string("Clicking Causes Page Jump"), "active": .bool(false)]),
                .object(["seq": .number(4), "eventId": .string("rdy:s_multi:r3"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_multi"), "sessionTitle": .string("Clicking Causes Page Jump"), "active": .bool(true)]),
                .object(["seq": .number(5), "eventId": .string("rdy:s_lead:r1"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_lead"), "sessionTitle": .string("Team Lead"), "active": .bool(false)]),
            ]),
        ]),
    ])
    let governanceSummary = PhoneNotificationInbox.build(snapshot: governanceSnap, readIds: [], dismissedIds: [])
    let sigIdle: NativeJSON = .object([
        "notifications": .object(["sequence": .number(1), "activeIds": .array([])]),
        "approvals": .array([]),
        "tasks": .array([.object(["id": .string("s1"), "status": .string("idle"), "pendingQuestions": .number(0)])]),
    ])
    var fgFeed = PhoneForegroundFeed()
    _ = fgFeed.observeQueue(
        computer: "mac1",
        snapshot: .object(["tasks": .array([.object(["id": .string("s_multi"), "status": .string("running")])]), "notifications": .object(["sequence": .number(3), "activeIds": .array([]), "items": .array([])])]),
        visibleSession: nil,
        currentQueue: []
    )
    let fgArrived = fgFeed.observeQueue(computer: "mac1", snapshot: governanceSnap, visibleSession: nil, currentQueue: [])
    let governanceResumedSnap: NativeJSON = .object([
        "tasks": .array([
            .object(["id": .string("s_multi"), "title": .string("Clicking Causes Page Jump"), "status": .string("running")]),
        ]),
        "notifications": .object([
            "sequence": .number(5),
            "activeIds": .array([]),
            "items": .array([
                .object(["seq": .number(4), "eventId": .string("rdy:s_multi:r3"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_multi"), "active": .bool(false)]),
            ]),
        ]),
    ])
    let fgRetracted = fgFeed.observeQueue(computer: "mac1", snapshot: governanceResumedSnap, visibleSession: nil, currentQueue: fgArrived)

    // Hidden auxiliary backing sessions (`reviewOf` cross-agent review children and `roomOf` chat-room member sessions)
    // stay out of shelves, Live Activity running counts, and routine completion/failure notifications while room approvals still surface.
    let auxSnap: NativeJSON = .object([
        "device": .object(["status": .string("active"), "scopes": .array([.string("view"), .string("run")])]),
        "tasksComplete": .bool(true),
        "catalog": .object(["features": .object(["customAgents": .bool(true)]), "workspaces": .array([])]),
        "tasks": .array([
            .object(["id": .string("s_visible"), "title": .string("Visible Code"), "status": .string("idle"), "runOutcome": .string("completed")]),
            .object(["id": .string("s_review"), "title": .string("审查 · Visible Code"), "status": .string("waiting-approval"), "reviewOf": .object(["reviewId": .string("rev_1"), "sourceSessionId": .string("s_visible")])]),
            .object(["id": .string("s_room_done"), "title": .string("专业 Reviewer · 文档助手"), "status": .string("idle"), "runOutcome": .string("completed"), "roomOf": .object(["roomId": .string("room_1"), "agentId": .string("agt_doc")])]),
            .object(["id": .string("s_room_run"), "title": .string("专业 Reviewer · Latch 推荐官"), "status": .string("running"), "roomOf": .object(["roomId": .string("room_1"), "agentId": .string("agt_rec")])]),
            .object(["id": .string("s_room_apr"), "title": .string("专业 Reviewer · 文档助手"), "status": .string("waiting-approval"), "roomOf": .object(["roomId": .string("room_1"), "agentId": .string("agt_doc")])]),
        ]),
        "approvals": .array([
            .object(["id": .string("apr_rev"), "sessionId": .string("s_review")]),
            .object(["id": .string("apr_room"), "sessionId": .string("s_room_apr")]),
        ]),
        "notifications": .object([
            "sequence": .number(3),
            "activeIds": .array([.string("rdy:s_review:r1"), .string("rdy:s_room_done:r1"), .string("apr:apr_room")]),
            "items": .array([
                .object(["seq": .number(1), "eventId": .string("rdy:s_review:r1"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_review"), "active": .bool(true)]),
                .object(["seq": .number(2), "eventId": .string("rdy:s_room_done:r1"), "category": .string("ready"), "kind": .string("completed"), "sessionId": .string("s_room_done"), "active": .bool(true)]),
                .object(["seq": .number(3), "eventId": .string("apr:apr_room"), "category": .string("decision"), "kind": .string("approval"), "sessionId": .string("s_room_apr"), "active": .bool(true)]),
            ]),
        ]),
    ])
    let auxInbox = PhoneNotificationInbox.build(snapshot: auxSnap, readIds: [], dismissedIds: [])
    let auxAttention = PhoneQuestionAttention(computer: "mac1", snapshot: auxSnap)
    let auxShelves = PhoneSessions.shelves(in: auxSnap, teamsVisible: false, archived: false, query: "")
    let auxIsolated = auxInbox.entries.map(\.id) == ["apr:apr_room"]
        && auxAttention?.approvalSessions == ["s_room_apr"]
        && auxAttention?.runningSessions.isEmpty == true
        && auxShelves.flatMap(\.tasks).compactMap { $0["id"].string } == ["s_visible"]
        && PhoneTabs.waitingCount(auxSnap, space: .code) == 0
        && PhoneTabs.waitingCount(auxSnap, space: .agents) == 1
        && PhoneTabs.waitingCount(auxSnap) == 1

    let badgeAndNotificationsOk = PhoneBadgePolicy.iconBadge(mode: .allUnread, summary: sampleSummary, otherComputerUrgentCount: 2) == 7
        && PhoneBadgePolicy.iconBadge(mode: .urgentOnly, summary: sampleSummary, otherComputerUrgentCount: 2) == 4
        && PhoneBadgePolicy.iconBadge(mode: .off, summary: sampleSummary, otherComputerUrgentCount: 2) == 0
        && PhoneBadgePolicy.iconBadge(mode: .allUnread, summary: sampleSummary, otherComputerUrgentCount: 1500) == 999
        && PhoneBadgePolicy.hasConfirmedLiveSnapshot(connected: true, holding: false, parked: false, returningFromPark: false, resumingHold: false, awaitingReturnSnapshot: false, hasDisplayedList: true)
        && !PhoneBadgePolicy.hasConfirmedLiveSnapshot(connected: true, holding: false, parked: true, returningFromPark: false, resumingHold: false, awaitingReturnSnapshot: false, hasDisplayedList: true)
        && !PhoneBadgePolicy.hasConfirmedLiveSnapshot(connected: true, holding: false, parked: false, returningFromPark: false, resumingHold: false, awaitingReturnSnapshot: true, hasDisplayedList: true)
        && PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 0, previousBadge: 2) == nil
        && PhoneBadgePolicy.backgroundHoldBadge(mode: .allUnread, publicBadge: 3, previousBadge: 2) == 3
        && PhoneBadgePolicy.backgroundHoldBadge(mode: .off, publicBadge: 2, previousBadge: 2) == 0
        && PhoneBadgeMode.allUnread.wireValue == "all"
        && PhoneBadgeMode.urgentOnly.wireValue == "urgent"
        && PhoneBadgeMode.off.wireValue == "off"
        && PhoneBadgePolicy.formatDuration(seconds: 42) == "42 秒"
        && PhoneBadgePolicy.formatDuration(seconds: 135) == "2 分 15 秒"
        && PhoneBadgePolicy.formatDuration(seconds: 3900) == "1 小时 5 分"
        && PhoneBadgePolicy.formatDuration(seconds: 0) == nil
        && PhoneBadgePolicy.formatDuration(seconds: 90_000) == nil
        && PhoneForegroundFeed.Kind.completed.displaySeconds == 6
        && PhoneForegroundFeed.Kind.approval.displaySeconds == 10
        && PhoneForegroundFeed.Kind.failed.displaySeconds == 10
        && PhoneNotificationInbox.cacheSignature(snapshot: sigBase) != PhoneNotificationInbox.cacheSignature(snapshot: sigQuestion)
        && PhoneNotificationInbox.cacheSignature(snapshot: sigBase) != PhoneNotificationInbox.cacheSignature(snapshot: sigFailed)
        && PhoneNotificationInbox.cacheSignature(snapshot: sigBase) != PhoneNotificationInbox.cacheSignature(snapshot: sigIdle)
        && terminal?.kind == .completed
        && terminal?.durationSeconds == 135
        && openTeamTerminal == nil
        && governanceSummary.entries.map(\.id) == ["rdy:s_multi:r3"]
        && governanceSummary.readyUnreadCount == 1
        && governanceSummary.badgeCount == 1
        && fgArrived.map(\.eventId) == ["rdy:s_multi:r3"]
        && fgRetracted.isEmpty
        && auxIsolated

    // 10. PhoneAgentsDashboard O(A+T) single-pass projection, PhoneAgentOpening starter drafts, and Lark Conversation enrichment
    let agentDocId = "agt_11111111-1111-4111-8111-111111111111"
    let agentRecId = "agt_22222222-2222-4222-8222-222222222222"
    let dashSnapshot: NativeJSON = .object([
        "device": .object(["status": .string("active"), "dataScope": .string("all"), "scopes": .array([.string("view"), .string("run")])]),
        "catalog": .object([
            "features": .object(["customAgents": .bool(true), "singleAgentChat": .bool(true), "automations": .bool(true), "larkConversations": .bool(true), "sourceReplies": .bool(true)]),
            "harnesses": .array([.object(["id": .string("standard"), "name": .string("内置"), "agentContext": .string("private")])]),
            "workspaces": .array([.object(["id": .string("latch"), "name": .string("Latch")])]),
        ]),
        "customAgents": .array([
            .object([
                "id": .string(agentDocId),
                "name": .string("文档助手"),
                "harnessId": .string("standard"),
                "mode": .string("agent"),
                "available": .bool(true),
                "canAutomate": .bool(true),
                "canSearchWeb": .bool(true),
                "avatar": .object(["kind": .string("face"), "bracket": .string("curly"), "eyes": .string("dot"), "hue": .string("pine")]),
            ]),
            .object([
                "id": .string(agentRecId),
                "name": .string("Latch 推荐官"),
                "description": .string("负责整体梳理总结 Latch 的更新和发布"),
                "defaultProjectId": .string("latch"),
                "harnessId": .string("standard"),
                "mode": .string("agent"),
                "available": .bool(true),
                "canAutomate": .bool(true),
                "canDispatchCode": .bool(true),
                "canUseGitHub": .bool(true),
                "avatar": .object(["kind": .string("face"), "bracket": .string("round"), "eyes": .string("dot"), "hue": .string("slate")]),
            ]),
        ]),
        "tasks": .array([
            .object([
                "id": .string("ses_lark"),
                "title": .string("飞书私聊"),
                "status": .string("idle"),
                "updatedAt": .string("2026-12-16T11:00:00Z"),
                "agent": .object(["customAgentId": .string(agentDocId)]),
            ]),
            .object([
                "id": .string("ses_wait"),
                "title": .string("梳理本周发布说明"),
                "status": .string("waiting-approval"),
                "updatedAt": .string("2026-12-16T11:05:00Z"),
                "board": .object(["group": .string("attention"), "reason": .string("approval")]),
                "agent": .object(["customAgentId": .string(agentRecId)]),
            ]),
            .object([
                "id": .string("ses_arch"),
                "title": .string("早期归档话题"),
                "status": .string("idle"),
                "archived": .bool(true),
                "updatedAt": .string("2026-12-10T09:00:00Z"),
                "agent": .object(["customAgentId": .string(agentDocId)]),
            ]),
            .object([
                "id": .string("ses_room_doc"),
                "title": .string("测试 · 文档助手"),
                "status": .string("running"),
                "updatedAt": .string("2026-12-19T14:52:00Z"),
                "agent": .object(["customAgentId": .string(agentDocId)]),
                "roomOf": .object(["roomId": .string("rm_1111111111111111111111"), "agentId": .string(agentDocId)]),
            ]),
            .object([
                "id": .string("ses_review_doc"),
                "title": .string("审查 · 会话"),
                "status": .string("running"),
                "updatedAt": .string("2026-12-19T14:51:00Z"),
                "agent": .object(["customAgentId": .string(agentDocId)]),
                "reviewOf": .object(["reviewId": .string("rev_1"), "sourceSessionId": .string("ses_code")]),
            ]),
        ]),
        "approvals": .array([
            .object(["id": .string("apr_1"), "sessionId": .string("ses_wait")]),
        ]),
        "agentChats": .object([
            agentDocId: .object(["state": .string("empty")]),
            agentRecId: .object(["state": .string("ready"), "sessionId": .string("ses_wait")]),
        ]),
        "agentProposals": .object([
            agentRecId: .object(["pending": .number(2), "at": .string("2026-12-16T11:04:00Z")]),
        ]),
        "automations": .array([
            .object([
                "id": .string("auto_11111111-1111-4111-8111-111111111111"),
                "name": .string("每周发布周报"),
                "customAgentId": .string(agentRecId),
                "enabled": .bool(true),
                "nextRunAt": .string("2026-12-17T09:00:00Z"),
                "schedule": .object(["kind": .string("weekdays"), "time": .string("09:00")]),
            ]),
        ]),
        "pluginTopics": .array([
            .object(["sessionId": .string("ses_lark"), "receivedAt": .string("2026-12-16T11:00:00Z")]),
        ]),
    ])
    let larkPayload: NativeJSON = .object([
        "conversations": .array([
            .object([
                "sessionId": .string("ses_lark"),
                "kind": .string("private"),
                "title": .string("你好呀"),
                "sender": .string("张三"),
                "preview": .string("帮我看下文档"),
                "outgoing": .bool(true),
                "status": .string("draft"),
            ]),
        ]),
    ])
    let builtDash = PhoneAgentsDashboard.build(dashSnapshot, windowOpen: true, connected: true)
    let closedDash = PhoneAgentsDashboard.build(dashSnapshot, windowOpen: false, connected: true)
    let roomSummary = PhoneAgentRooms.parseSummary(.object([
        "id": .string("rm_1111111111111111111111"),
        "title": .string("测试"),
        "memberIds": .array([.string(agentDocId), .string(agentRecId)]),
        "autoRelay": .bool(true),
        "relayLimit": .number(6),
        "consecutiveBotTurns": .number(0),
        "activeSpeakers": .array([
            .object([
                "agentId": .string(agentDocId),
                "sessionId": .string("ses_room_doc"),
                "messageId": .string("rmsg_1"),
                "startedAt": .string("2026-12-19T14:52:00Z"),
                "activity": .string("正在回复…"),
            ]),
        ]),
        "messageCount": .number(1),
        "revision": .number(1),
        "liveRevision": .number(1),
        "createdAt": .string("2026-12-19T14:50:00Z"),
        "updatedAt": .string("2026-12-19T14:52:00Z"),
        "lastMessage": .object([
            "id": .string("rmsg_u1"),
            "at": .string("2026-12-19T14:52:00Z"),
            "authorKind": .string("person"),
            "preview": .string("@文档助手 帮我看下"),
        ]),
    ]))
    let unifiedFeed = PhoneAgentsDashboard.unifiedChats(rows: builtDash.rows, rooms: roomSummary.map { [$0] } ?? [], connected: true).feed
    let pinnedFoldActive = PhoneAgentsDashboard.pinnedFoldSummary(items: unifiedFeed, connected: true)
    let pinnedFoldOffline = PhoneAgentsDashboard.pinnedFoldSummary(items: unifiedFeed, connected: false)
    let pinnedFoldQuiet = PhoneAgentsDashboard.pinnedFoldSummary(items: unifiedFeed.filter { $0.face == .idle }, connected: true)
    // Frame-0 cache hydration (`selectAgent`) sets `sessionId` before `openSession` runs: `AgentChat.follow` must still
    // open and bind the live body SSE stream on cache hit, cold miss, or list-only SSE, while suppressing double opens.
    let agentStreamOpenOk = PhoneAgentChat.needsSessionOpen(
        target: "ses_agent_1", sessionId: "ses_agent_1", openingSessionId: nil,
        detailSessionId: "ses_agent_1", detailCached: true, hasLiveBodyStream: false
    )
        && PhoneAgentChat.needsSessionOpen(
            target: "ses_agent_1", sessionId: "ses_agent_1", openingSessionId: nil,
            detailSessionId: nil, detailCached: false, hasLiveBodyStream: false
        )
        && PhoneAgentChat.needsSessionOpen(
            target: "ses_agent_1", sessionId: "ses_agent_1", openingSessionId: nil,
            detailSessionId: "ses_agent_1", detailCached: false, hasLiveBodyStream: false
        )
        && !PhoneAgentChat.needsSessionOpen(
            target: "ses_agent_1", sessionId: "ses_agent_1", openingSessionId: "ses_agent_1",
            detailSessionId: "ses_agent_1", detailCached: true, hasLiveBodyStream: false
        )
        && !PhoneAgentChat.needsSessionOpen(
            target: "ses_agent_1", sessionId: "ses_agent_1", openingSessionId: nil,
            detailSessionId: "ses_agent_1", detailCached: false, hasLiveBodyStream: true
        )
        && PhoneAgentChat.needsSessionOpen(
            target: "ses_agent_1", sessionId: "ses_other", openingSessionId: nil,
            detailSessionId: "ses_other", detailCached: false, hasLiveBodyStream: true
        )
    let staleRunningSummary = NativeJSON.object([
        "id": .string("ses_agent_1"),
        "title": .string("你好呀"),
        "status": .string("running"),
        "live": .object(["activity": .string("model")]),
    ])
    let freshIdleSummary = NativeJSON.object([
        "id": .string("ses_agent_1"),
        "title": .string("你好呀"),
        "status": .string("idle"),
    ])
    let resolvedTopic = PhoneSessions.resolvedTopicSummary(
        currentSummary: freshIdleSummary, detailSummary: staleRunningSummary, hasContent: true
    )
    let topicFallback = PhoneSessions.resolvedTopicSummary(
        currentSummary: .null, detailSummary: staleRunningSummary, hasContent: true
    )
    let topicHeaderSyncOk = resolvedTopic["status"].string == "idle"
        && PhoneHelperSpeech.activity(resolvedTopic) == nil
        && topicFallback["status"].string == "running"
    let startersRec = PhoneAgentOpening.starters(snapshot: dashSnapshot, owner: agentRecId)
    let larkRows = PhoneSourceReply.conversations(larkPayload, snapshot: dashSnapshot)
    let agentsDashboardOk = closedDash == .empty
        && builtDash.rows.count == 2
        && builtDash.rows[0].entry.name == "文档助手"
        && builtDash.rows[0].entry.face == .idle
        && PhoneAgents.face(dashSnapshot, id: agentDocId, available: true) == .idle
        && unifiedFeed.map(\.id) == ["room:rm_1111111111111111111111", "agent:\(agentRecId)", "agent:\(agentDocId)"]
        && unifiedFeed.last?.activityDate == nil
        && unifiedFeed.last?.face == .idle
        && pinnedFoldActive == PhoneFoldSummary(mark: .waiting, words: "1 个等你处理 · 1 个运行中")
        && pinnedFoldOffline == nil
        && pinnedFoldQuiet == nil
        && agentStreamOpenOk
        && topicHeaderSyncOk
        && builtDash.rows[1].entry.name == "Latch 推荐官"
        && builtDash.rows[1].entry.face == .waiting
        && builtDash.rows[1].liveWords == "等你批准"
        && builtDash.rows[1].needsYouCount == 3
        && builtDash.rows[1].nextRunName == "每周发布周报"
        && builtDash.attentionTopics.count == 1
        && builtDash.attentionTopics[0].id == "ses_wait"
        && builtDash.proposalAttention.count == 1
        && builtDash.proposalAttention[0].count == 2
        && builtDash.openTopicCount == 2
        && builtDash.archivedTopicCount == 1
        && builtDash.totalScheduleCount == 1
        && builtDash.enabledScheduleCount == 1
        && builtDash.workbenches[agentRecId]?.capabilities == ["代码派发", "GitHub"]
        && startersRec.count == 3
        && startersRec.contains { $0.id == "dispatch-code" }
        && PhoneAgentOpening.fillDraft("", with: "记住：") == "记住："
        && PhoneAgentOpening.fillDraft("已有内容  ", with: "记住：") == "已有内容\n记住："
        && PhoneAgentOpening.fillDraft("记住：测试", with: "记住：") == "记住：测试"
        && larkRows.count == 1
        && larkRows[0].ownerName == "文档助手"
        && larkRows[0].kindWords == "飞书私聊"
        && larkRows[0].ownerAvatar.hue == "pine"

    let appsRev = String(repeating: "e", count: 64)
    let appsBundle = String(repeating: "f", count: 64)
    let appsSnapshot: NativeJSON = .object([
        "catalog": .object([
            "workspaces": .array([
                .object(["id": .string("latch"), "name": .string("Latch 主仓")]),
            ]),
            "harnesses": .array([
                .object(["id": .string("codex"), "capabilities": .object(["display": .object(["label": .string("Codex"), "mark": .string("codex")])])]),
            ]),
            "skills": .array([
                .object(["id": .string("rel-skill"), "pluginId": .string("release-check"), "name": .string("发版核查")]),
            ]),
        ]),
        "approvals": .array([
            .object(["id": .string("apr_app"), "sessionId": .string("ses_app_wait")]),
        ]),
        "apps": .array([
            .object([
                "pluginId": .string("release-check"),
                "appId": .string("main"),
                "title": .string("发布检查"),
                "icon": .string("list-checks"),
                "pluginName": .string("发布检查记录"),
                "version": .string("1.0.1"),
                "revision": .string(appsRev),
                "bundleHash": .string(appsBundle),
                "status": .string("ready"),
                "dataVersion": .number(1),
                "capabilities": .object([
                    "tasks.read": .bool(true),
                    "tasks.start": .object(["projects": .array([.string("latch")])]),
                    "tasks.readOwn": .bool(true),
                    "storage": .array([.string("plugin"), .string("project")]),
                ]),
            ]),
            .object([
                "pluginId": .string("release-check"),
                "appId": .string("opts"),
                "title": .string("插件设置"),
                "placement": .string("settings"),
                "status": .string("ready"),
            ]),
        ]),
        "tasks": .array([
            .object([
                "id": .string("ses_app_wait"),
                "title": .string("核对 CHANGELOG"),
                "status": .string("waiting-approval"),
                "updatedAt": .string("2026-12-16T10:00:00.000Z"),
                "harnessId": .string("codex"),
                "workspaceId": .string("latch"),
                "origin": .object(["app": .string("release-check/main"), "requestId": .string("11111111-1111-4111-8111-111111111111")]),
            ]),
            .object([
                "id": .string("ses_app_priv"),
                "title": .string("私有会话不应归入页面"),
                "status": .string("idle"),
                "updatedAt": .string("2026-12-16T10:05:00.000Z"),
                "harnessId": .string("codex"),
                "agentPrivate": .bool(true),
                "origin": .object(["app": .string("release-check/main"), "requestId": .string("22222222-2222-4222-8222-222222222222")]),
            ]),
        ]),
    ])
    let builtApps = PhoneAppsDashboard.build(appsSnapshot, connected: true)
    let parsedDataStatus = PhoneAppsDashboard.parseDataStatus(.object([
        "generation": .number(2),
        "dataVersion": .number(1),
        "codeVersion": .number(1),
        "status": .string("ready"),
        "documents": .number(6),
        "bytes": .number(14592),
    ]))
    let parsedDiagnostics = PhoneAppsDashboard.parseDiagnostics(.object([
        "diagnostics": .array([
            .object(["id": .string("d1"), "at": .string("2026-12-16T09:00:00.000Z"), "appId": .string("main"), "source": .string("build"), "message": .string("旧记录")]),
            .object(["id": .string("d2"), "at": .string("2026-12-16T09:30:00.000Z"), "appId": .string("main"), "source": .string("bridge"), "code": .string("capability-denied"), "message": .string("新记录")]),
        ]),
    ]))
    let appsDashboardOk = builtApps.rows.count == 1
        && builtApps.rows[0].entry.plugin == "插件 · 发布检查记录"
        && builtApps.rows[0].entry.pluginLine == "插件 · 发布检查记录 · v1.0.1"
        && builtApps.rows[0].entry.isBuilt
        && builtApps.rows[0].sessionCount == 1
        && builtApps.rows[0].waitingCount == 1
        && builtApps.rows[0].capabilities.count == 4
        && builtApps.rows[0].capabilities[1].detail.contains("Latch 主仓")
        && builtApps.rows[0].pluginSkills == ["发版核查"]
        && builtApps.attentionSessions.count == 1
        && builtApps.attentionSessions[0].id == "ses_app_wait"
        && PhoneApps.originLabel(appsSnapshot["tasks"].array[0], snapshot: appsSnapshot) == "来自 发布检查"
        && PhoneAppsDashboard.diagnosticsPath(for: builtApps.rows[0].entry) == "/link/api/apps/release-check/diagnostics?app=release-check%2Fmain&revision=\(appsRev)"
        && PhoneAppsDashboard.dataStatusPath(for: builtApps.rows[0].entry) == "/link/api/apps/release-check/data/status?app=release-check%2Fmain&revision=\(appsRev)"
        && parsedDataStatus?.byteWords == "14 KB"
        && parsedDiagnostics.map(\.id) == ["d2", "d1"]
        && parsedDiagnostics.first?.source == .bridge

    // 11. PhoneAgentRooms parsing, out-of-order parallel delta sync, multi-host dispatch grouping, and privacy teardown
    let roomId = "rm_" + String(repeating: "A", count: 22)
    let m1Id = "rmsg_" + String(repeating: "1", count: 16)
    let m2Id = "rmsg_" + String(repeating: "2", count: 16)
    let m3Id = "rmsg_" + String(repeating: "3", count: 16)
    let sshHost = String(repeating: "s", count: 52)
    let roomSummaryJson: NativeJSON = .object([
        "id": .string(roomId),
        "title": .string("跨机联调"),
        "memberIds": .array([.string(agentDocId), .string(agentRecId)]),
        "remoteHosts": .array([.string(sshHost)]),
        "autoRelay": .bool(true),
        "relayLimit": .number(6),
        "consecutiveBotTurns": .number(0),
        "messageCount": .number(3),
        "revision": .number(2),
        "liveRevision": .number(5),
        "createdAt": .string("2026-12-18T10:00:00.000Z"),
        "updatedAt": .string("2026-12-18T10:01:00.000Z"),
    ])
    let waitingRoom = PhoneAgentRooms.parseSummary(.object(roomSummaryJson.object.merging([
        "decision": .object(["id": .string(m2Id), "preview": .string("确认返回规则？"), "authorAgentId": .string(agentDocId)])
    ]) { _, new in new }))
    let many = PhoneAgentRooms.parseSummary(.object(roomSummaryJson.object.merging([
        "decision": .object([
            "id": .string(m2Id), "authorAgentId": .string(agentDocId),
            "earlier": .array([
                .object(["id": .string(m1Id), "authorAgentId": .string(agentRecId), "preview": .string("是否留在项目？")]),
                .object(["id": .string(m2Id)]), .object(["id": .string("invalid")])
            ])
        ])
    ]) { _, new in new }))
    let prior = many.flatMap { PhoneRoomRound(room: $0, mode: .decision, responders: [], questionId: m1Id) }
    let distinct = many?.decision?.choices.map(\.id) == [m2Id, m1Id]
        && prior?.replyTo == m1Id && many.map { prior?.matches($0) == true } == true
        && waitingRoom.map { prior?.matches($0) == false } == true
    let ordered = waitingRoom.flatMap { PhoneRoomRound(room: $0, mode: .relay, responders: [agentRecId, agentDocId]) }
    let recording = waitingRoom.flatMap { PhoneRoomRound(room: $0, mode: .decision, responders: []) }
    let clarification = many.flatMap { PhoneRoomRound(room: $0, mode: .clarify, responders: [agentRecId], questionId: m1Id) }
    let separateDrafts = prior?.draftKey(roomId) != recording?.draftKey(roomId)
        && prior?.draftKey(roomId) != clarification?.draftKey(roomId)
        && ordered?.draftKey(roomId) == roomId
    let roundPinned = distinct && separateDrafts && ordered?.fields["responders"] == .array([.string(agentRecId), .string(agentDocId)])
        && recording?.replyTo == m2Id && recording?.fields["responders"] == .array([])
        && waitingRoom.flatMap { PhoneRoomRound(room: $0, mode: .decision, responders: [agentRecId]) } == nil
        && waitingRoom.flatMap { PhoneRoomRound(room: $0, mode: .parallel, responders: [agentDocId, agentDocId]) } == nil
    let roomSnap: NativeJSON = .object([
        "catalog": .object(["features": .object(["customAgents": .bool(true), "agentRooms": .bool(true)])]),
        "sessionFollows": .array([.object(["agentId": .string(agentDocId)])]),
        "tasks": .array([
            .object(["id": .string("s_code_keep"), "title": .string("Normal Code"), "status": .string("idle")]),
            .object(["id": .string("s_room_hidden"), "title": .string("群聊 · 助手"), "status": .string("running"), "roomOf": .object(["roomId": .string(roomId), "agentId": .string(agentDocId)])]),
            .object(["id": .string("s_room_speaker_untagged"), "title": .string("群聊 · 发言中"), "status": .string("running")]),
        ]),
        "agentRooms": .array([
            .object([
                "id": .string(roomId),
                "title": .string("跨机联调"),
                "memberIds": .array([.string(agentDocId), .string(agentRecId)]),
                "remoteHosts": .array([.string(sshHost)]),
                "autoRelay": .bool(true),
                "relayLimit": .number(6),
                "consecutiveBotTurns": .number(0),
                "messageCount": .number(3),
                "revision": .number(2),
                "liveRevision": .number(5),
                "activeSpeakers": .array([.object(["agentId": .string(agentDocId), "sessionId": .string("s_room_speaker_untagged"), "messageId": .string(m2Id), "startedAt": .string("2026-12-18T10:00:01.000Z")])]),
                "createdAt": .string("2026-12-18T10:00:00.000Z"),
                "updatedAt": .string("2026-12-18T10:01:00.000Z"),
            ]),
        ]),
    ])
    let parsedSummaries = PhoneAgentRooms.summaries(from: roomSnap)
    let roomStripped = PhoneAgents.withoutPrivate(roomSnap)
    let roomStrippedHidesAux = roomStripped["tasks"].array.map { $0["id"].string ?? "" } == ["s_code_keep"]
    let codeTasksExcludeRoomIds = PhoneSpaces.tasks(roomSnap, in: .code).map { $0["id"].string ?? "" } == ["s_code_keep"]
    let initialRoom = PhoneAgentRooms.parseDetail(.object([
        "room": roomSummaryJson,
        "members": .array([
            .object(["agentId": .string(agentDocId), "addedAt": .string("2026-12-18T10:00:00.000Z"), "sessionId": .string("s_doc")]),
            .object(["agentId": .string(agentRecId), "addedAt": .string("2026-12-18T10:00:00.000Z")]),
        ]),
        "messages": .array([
            .object(["id": .string(m1Id), "at": .string("2026-12-18T10:00:00.000Z"), "author": .object(["kind": .string("person"), "deviceId": .string("dev_1")]), "text": .string("@文档助手 @Latch 推荐官 联调")]),
            .object([
                "id": .string(m2Id),
                "at": .string("2026-12-18T10:00:01.000Z"),
                "author": .object(["kind": .string("agent"), "agentId": .string(agentRecId), "agentName": .string("SSH后端"), "harnessId": .string("remote"), "sessionId": .string("")]),
                "text": .string(""),
                "status": .string("running"),
                "dispatchGroupId": .string("rdg_parallel_0001"),
                "remote": .object(["customAgentId": .string(agentRecId), "hostId": .string(sshHost), "agentId": .string(agentDocId), "status": .string("running"), "revision": .number(2)]),
            ]),
            .object([
                "id": .string(m3Id),
                "at": .string("2026-12-18T10:00:02.000Z"),
                "author": .object(["kind": .string("agent"), "agentId": .string(agentDocId), "agentName": .string("文档助手"), "harnessId": .string("standard"), "sessionId": .string("s_doc")]),
                "text": .string("本地已完成改动"),
                "status": .string("completed"),
                "dispatchGroupId": .string("rdg_parallel_0001"),
                "delivery": .object(["branch": .string("feat/rooms"), "files": .number(2), "add": .number(24), "del": .number(3), "paths": .array([.string("a.ts")])]),
            ]),
        ]),
    ]))
    let anchor = initialRoom.flatMap { PhoneAgentRooms.lastSettledMessageId($0.messages) }
    let deltaIncoming = PhoneAgentRooms.parseDetail(.object([
        "room": roomSummaryJson,
        "members": .array([]),
        "delta": .bool(true),
        "messages": .array([
            .object([
                "id": .string(m2Id),
                "at": .string("2026-12-18T10:00:01.000Z"),
                "author": .object(["kind": .string("agent"), "agentId": .string(agentRecId), "agentName": .string("SSH后端"), "harnessId": .string("remote"), "sessionId": .string("")]),
                "text": .string(""),
                "status": .string("completed"),
                "dispatchGroupId": .string("rdg_parallel_0001"),
                "remote": .object(["customAgentId": .string(agentRecId), "hostId": .string(sshHost), "agentId": .string(agentDocId), "status": .string("completed"), "revision": .number(3), "sessionId": .string("rs_1")]),
            ]),
        ]),
    ]))
    let mergedRoom = deltaIncoming.map { PhoneAgentRooms.mergeDelta(previous: initialRoom, incoming: $0) }
    let timeline = mergedRoom.map { PhoneAgentRooms.groupTimeline($0.messages) } ?? []
    let mentionHit = PhoneAgentRooms.trailingMentionQuery(in: "请找 @SSH")
    let sessionHitBare = PhoneAgentRooms.trailingSessionQuery(in: "请看 #auth")
    let sessionHitAt = PhoneAgentRooms.trailingSessionQuery(in: "请看 @#auth")
    let sessionHitIgnored = PhoneAgentRooms.trailingSessionQuery(in: "color#fff")
    let refIdsExtracted = PhoneAgentRooms.extractReferencedSessionIds(
        in: "参考 [code-session:sess_code_002] 与 @#sess_code_003",
        explicit: ["sess_code_001"],
        validIds: ["sess_code_001", "sess_code_002"]
    )
    let parsedBlocks = PhoneAgentRooms.parsePersonBlocks(
        "请 @专业 Reviewer 看下 @#Auth-重构 和 https://example.com/pr/1，邮箱 a@专业 不匹配。\n```swift\nlet x = 1\n```",
        agents: [(id: "a1", name: "专业 Reviewer"), (id: "a2", name: "专业")]
    )
    let blocksOk: Bool = {
        guard parsedBlocks.count == 2,
              case let .prose(segs) = parsedBlocks[0],
              case let .code(lang, body) = parsedBlocks[1] else { return false }
        let hasMention = segs.contains(.mention(name: "专业 Reviewer", agentId: "a1"))
        let hasSession = segs.contains(.session(label: "Auth-重构", sessionId: nil))
        let hasLink = segs.contains { if case let .link(label, _) = $0 { return label == "https://example.com/pr/1" }; return false }
        let noEmailMention = !segs.contains(.mention(name: "专业", agentId: "a2"))
        return hasMention && hasSession && hasLink && noEmailMention && lang == "swift" && body == "let x = 1"
    }()
    let formattedAgentMd = PhoneAgentRooms.formatAgentSessionRefs(
        "已检查 [code-session:sess_code_002]。\n```\n[code-session:sess_code_002]\n```",
        titlesById: ["sess_code_002": "重构 Auth 模块"]
    )
    let formatAgentMdOk = formattedAgentMd == "已检查 `# 重构 Auth 模块`。\n```\n[code-session:sess_code_002]\n```"
    let agentRoomsOk = parsedSummaries.count == 1
        && parsedSummaries[0].remoteHosts == [sshHost]
        && roomStripped["agentRooms"] == .null && roomStripped["sessionFollows"] == .null && roundPinned
        && roomStrippedHidesAux
        && codeTasksExcludeRoomIds
        && anchor == m1Id
        && mergedRoom?.messages.count == 3
        && mergedRoom?.messages[1].remote?.status == .completed
        && mergedRoom?.messages[2].delivery?.files == 2
        && timeline.count == 3
        && mentionHit?.query == "SSH"
        && sessionHitBare?.query == "auth"
        && sessionHitAt?.query == "auth"
        && sessionHitIgnored == nil
        && refIdsExtracted == ["sess_code_001", "sess_code_002"]
        && blocksOk
        && formatAgentMdOk
        && PhoneRoomAttention(kind: .failed, count: 1, sessionId: nil, remoteHostId: nil, messageId: nil).label == "回应失败"
        && NativeWorkspace.readable("/link/api/agent-rooms/\(roomId)?after=\(m1Id)")
        && !NativeWorkspace.readable("/link/api/agent-rooms/\(roomId)?bad=1")

    // 12. Zero-shift home connection surface (nav activity, bottom dock, centered cold connect, in-place offline retry)
    let homeSteady = PhoneHomeConnectionSurface.resolve(
        connected: true, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeCachedFast = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeCachedNav = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: true, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeCachedSlow = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: true, slowConnectingVisible: true, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeColdEmpty = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: true, slowConnectingVisible: true, recoveringInitialList: false, hasVisibleRows: false
    )
    let homeSyncingPartial = PhoneHomeConnectionSurface.resolve(
        connected: true, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: true, hasVisibleRows: true
    )
    let homeBriefDrop = PhoneHomeConnectionSurface.resolve(
        connected: true, offline: false, restoring: true, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeSustainedDrop = PhoneHomeConnectionSurface.resolve(
        connected: true, offline: false, restoring: true, reconnectingVisible: true,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeOffline = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: true, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeOfflineRetrying = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: false, hasSelectedHost: true, retryInitiated: true, retryingFromOffline: true,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: false
    )
    let homeNotice = PhoneHomeConnectionSurface.resolve(
        connected: false, offline: false, restoring: false, reconnectingVisible: false,
        hasHostNotice: true, hasSelectedHost: true, retryInitiated: false, retryingFromOffline: false,
        connectingQuietVisible: false, slowConnectingVisible: false, recoveringInitialList: false, hasVisibleRows: true
    )
    let homeSurfaceOk = homeSteady == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .none, centeredColdConnect: false)
        && homeCachedFast == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .none, centeredColdConnect: false)
        && homeCachedNav == PhoneHomeConnectionSurface(navActivity: .connecting, dockCard: .none, centeredColdConnect: false)
        && homeCachedSlow == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .slowConnecting, centeredColdConnect: false)
        && homeColdEmpty == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .none, centeredColdConnect: true)
        && homeSyncingPartial == PhoneHomeConnectionSurface(navActivity: .syncingList, dockCard: .none, centeredColdConnect: false)
        && homeBriefDrop == PhoneHomeConnectionSurface(navActivity: .reconnecting, dockCard: .none, centeredColdConnect: false)
        && homeSustainedDrop == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .reconnecting, centeredColdConnect: false)
        && homeOffline == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .offline(retrying: false), centeredColdConnect: false)
        && homeOfflineRetrying == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .offline(retrying: true), centeredColdConnect: false)
        && homeNotice == PhoneHomeConnectionSurface(navActivity: .none, dockCard: .hostNotice, centeredColdConnect: false)
        && PhoneHomeConnectionSurface.navIndicatorDelay == .milliseconds(300)
        && PhoneHomeConnectionSurface.slowConnectingDockDelay == .milliseconds(2500)
        && PhoneHomeConnectionSurface.manualRetryCoalesce == .milliseconds(1500)

    // 13. iOS Agent overhaul invariants: matrix alt eyes, room tab badge, archived face filter, pending labels, orphan topics, room unknown delta & mention parity, defaults write filter
    let catSpec = PhoneAgentMatrix.spec(for: "cat")
    let matrixAltEyesOk = catSpec != nil && !(catSpec?.alt?.eyes.isEmpty ?? true)
    let roomBadgeSnap = NativeJSON.object([
        "catalog": .object(["features": .object(["customAgents": .bool(true)])]),
        "device": .object(["dataScope": .string("all")]),
        "tasks": .array([
            .object(["id": .string("ses_room_dup"), "roomOf": .string("rm_dup"), "status": .string("waiting-approval")]),
            .object(["id": .string("ses_gen_run"), "generalChat": .bool(true), "status": .string("running")]),
            .object(["id": .string("ses_arch_wait"), "agent": .object(["customAgentId": .string(agentDocId)]), "status": .string("waiting-approval"), "archived": .bool(true)]),
        ]),
        "agentRooms": .array([
            .object(["id": .string("rm_dup"), "title": .string("重复审批"), "attention": .object(["kind": .string("approval"), "count": .number(1), "sessionId": .string("ses_room_dup")])]),
            .object(["id": .string("rm_fail"), "title": .string("失败房"), "attention": .object(["kind": .string("failed"), "count": .number(1)])]),
            .object(["id": .string("rm_limit"), "title": .string("暂停房"), "pausedReason": .string("relay-limit")]),
        ]),
    ])
    let tabBadgeRoomsOk = PhoneTabs.waitingCount(roomBadgeSnap, space: .agents) == 3
    let generalFaceOk = PhoneAgents.face(roomBadgeSnap, id: PhoneAgents.generalId, available: true) == .running
        && PhoneAgents.face(roomBadgeSnap, id: agentDocId, available: true) == .idle
    let blockerComputerOk = PhoneAgents.blocker(.null, agent: .null, choice: PhoneStartChoice(), connected: false, canRun: true, computerName: "Studio Mac") == "Studio Mac 不在线，恢复后再发"
    let pendingPinWrite = try? NativePendingWrite(method: .patch, path: "/link/api/custom-agents/\(agentDocId)", fields: ["pinned": .bool(true), "baseRevision": .number(1)])
    let pendingAvatarWrite = try? NativePendingWrite(method: .patch, path: "/link/api/custom-agents/\(agentDocId)", fields: ["avatar": .object(["hue": .string("pine")]), "baseRevision": .number(1)])
    let pendingDefaultsWrite = try? NativePendingWrite(method: .patch, path: "/link/api/custom-agents/\(agentDocId)", fields: ["model": .null, "baseRevision": .number(1)])
    let pendingGeneralWrite = try? NativePendingWrite(method: .patch, path: "/link/api/general-agent", fields: ["engineOptions": .object(["mode": .string("ask")]), "baseRevision": .number(1)])
    let pendingWordsOk = pendingPinWrite.map(PhonePending.words) == "置顶状态待确认"
        && pendingAvatarWrite.map(PhonePending.words) == "头像修改结果待确认"
        && pendingDefaultsWrite.map(PhonePending.words) == "默认设置修改结果待确认"
        && pendingPinWrite.map { !PhoneHelperCreate.isDefaultsWrite($0, agentId: agentDocId, general: false) } == true
        && pendingAvatarWrite.map { !PhoneHelperCreate.isDefaultsWrite($0, agentId: agentDocId, general: false) } == true
        && pendingDefaultsWrite.map { PhoneHelperCreate.isDefaultsWrite($0, agentId: agentDocId, general: false) } == true
        && pendingGeneralWrite.map { PhoneHelperCreate.isDefaultsWrite($0, agentId: PhoneAgents.generalId, general: true) } == true
    let orphanSnap = NativeJSON.object([
        "catalog": .object(["features": .object(["customAgents": .bool(true)])]),
        "device": .object(["dataScope": .string("all")]),
        "customAgents": .array([]),
        "tasks": .array([
            .object(["id": .string("ses_orphan_open"), "title": .string("已删除帮手的遗留话题"), "agent": .object(["customAgentId": .string("agt_removed_99")]), "status": .string("idle"), "updatedAt": .string("2026-04-15T10:00:00Z")]),
        ]),
    ])
    let orphanDash = PhoneAgentsDashboard.build(orphanSnap, windowOpen: true, connected: true)
    let orphanOpenOk = orphanDash.openTopicGroups.count == 1
        && orphanDash.openTopicGroups[0].id == "deleted-open-orphans"
        && orphanDash.openTopicGroups[0].gone
        && orphanDash.openTopicGroups[0].topics.first?.id == "ses_orphan_open"
    let unknownStatusMsg = PhoneAgentRooms.parseMessage(.object([
        "id": .string("rmsg_unknown_123456789012"),
        "at": .string("2026-04-16T08:00:00.000Z"),
        "author": .object(["kind": .string("agent"), "agentId": .string("a1"), "harnessId": .string("codex"), "sessionId": .string("s1")]),
        "text": .string("partial"),
        "status": .string("unknown"),
    ]))
    let unknownSettledOk = unknownStatusMsg != nil && unknownStatusMsg?.isUnsettled == false
    let parityBlocks = PhoneAgentRooms.parsePersonBlocks(
        "让 @助手PR 看看，不要匹配 @cod-2，打开 HTTPS://EXAMPLE.COM/PR/1",
        agents: [(id: "a1", name: "助手"), (id: "a2", name: "cod")]
    )
    let mentionParityOk: Bool = {
        guard parityBlocks.count == 1, case let .prose(segs) = parityBlocks[0] else { return false }
        let cjkAsciiHit = segs.contains(.mention(name: "助手", agentId: "a1"))
        let hyphenRejected = !segs.contains(.mention(name: "cod", agentId: "a2"))
        let upperUrlHit = segs.contains { if case let .link(label, url) = $0 { return label == "HTTPS://EXAMPLE.COM/PR/1" && url.scheme?.lowercased() == "https" }; return false }
        return cjkAsciiHit && hyphenRejected && upperUrlHit
    }()
    let cjkMentionHit = PhoneAgentRooms.mentionQuery(in: "请@专业", selection: NSRange(location: 4, length: 0))
    let fullWidthMentionHit = PhoneAgentRooms.mentionQuery(in: "请＠专业", selection: NSRange(location: 4, length: 0))
    let midSentenceMentionHit = PhoneAgentRooms.mentionQuery(in: "请 @专 帮我看下", selection: NSRange(location: 4, length: 0))
    let pinyinMentionHit = PhoneAgentRooms.mentionQuery(in: "@zhuan\u{2006}ye", selection: NSRange(location: 9, length: 0))
    let emailMentionRejected = PhoneAgentRooms.mentionQuery(in: "dev@example", selection: NSRange(location: 11, length: 0)) == nil
    let midSessionHit = PhoneAgentRooms.sessionQuery(in: "看看 #auth 的改动", selection: NSRange(location: 8, length: 0))
    let fullWidthSessionHit = PhoneAgentRooms.sessionQuery(in: "看看 ＃auth", selection: NSRange(location: 8, length: 0))
    let quoteCleanOk = PhoneAgentRooms.plainQuotePreview("**专业 Reviewer** 看 `main.ts` 和 [PR #1](https://example.com)") == "专业 Reviewer 看 main.ts 和 PR #1"
    let statusWordsOk = PhoneAgentRooms.statusWords("running") == "运行中"
        && PhoneAgentRooms.statusWords("waiting-approval") == "等你审批"
        && PhoneAgentRooms.statusWords("completed") == "已完成"
    let fullWidthFileTokenOk = PhoneFileMentionToken.active(in: "请＠专", selection: NSRange(location: 3, length: 0))?.query == "专"
    let flexibleRangesOk = PhoneFileMentionToken.ranges(marker: "@专业 Reviewer", in: "请@专业 Reviewer，谢谢", flexibleBoundaries: true).count == 1
    let agentMentionPinyinOk = PhoneAgentMentions.token("请＠zhuan\u{2006}ye", selection: NSRange(location: 10, length: 0))?.query == "zhuanye"
    let composerQueriesOk = cjkMentionHit?.query == "专业"
        && fullWidthMentionHit?.query == "专业"
        && midSentenceMentionHit?.query == "专"
        && pinyinMentionHit?.query == "zhuanye"
        && emailMentionRejected
        && midSessionHit?.query == "auth"
        && fullWidthSessionHit?.query == "auth"
        && quoteCleanOk
        && statusWordsOk
        && fullWidthFileTokenOk
        && flexibleRangesOk
        && agentMentionPinyinOk
    let surfaceCompactOk = !PhoneAgentRooms.isRichSurface("")
        && !PhoneAgentRooms.isRichSurface("好的，马上开始处理！")
        && !PhoneAgentRooms.isRichSurface("一\n二\n三")
    let surfaceRichOk = PhoneAgentRooms.isRichSurface("一\n二\n三\n四")
        && PhoneAgentRooms.isRichSurface("### 结论\n摘要")
        && PhoneAgentRooms.isRichSurface("```swift\nlet ok = true\n```")
        && PhoneAgentRooms.isRichSurface("| A | B |\n| --- | --- |\n| 1 | 2 |")
        && PhoneAgentRooms.isRichSurface(String(repeating: "a", count: 180))
    let grpMsg1 = PhoneAgentRooms.parseMessage(.object([
        "id": .string("rmsg_1111111111111111"),
        "at": .string("2026-12-21T10:00:00.000Z"),
        "author": .object(["kind": .string("agent"), "agentId": .string("a1"), "harnessId": .string("standard")]),
        "text": .string("第一句"),
        "status": .string("completed"),
    ]))!
    let grpMsg2 = PhoneAgentRooms.parseMessage(.object([
        "id": .string("rmsg_2222222222222222"),
        "at": .string("2026-12-21T10:02:30.000Z"),
        "author": .object(["kind": .string("agent"), "agentId": .string("a1"), "harnessId": .string("standard")]),
        "text": .string("第二句"),
        "status": .string("completed"),
    ]))!
    let grpMsgQuote = PhoneAgentRooms.parseMessage(.object([
        "id": .string("rmsg_3333333333333333"),
        "at": .string("2026-12-21T10:03:00.000Z"),
        "author": .object(["kind": .string("agent"), "agentId": .string("a1"), "harnessId": .string("standard")]),
        "text": .string("引用"),
        "replyToId": .string("rmsg_1111111111111111"),
        "status": .string("completed"),
    ]))!
    let grpMsgLate = PhoneAgentRooms.parseMessage(.object([
        "id": .string("rmsg_4444444444444444"),
        "at": .string("2026-12-21T10:18:00.000Z"),
        "author": .object(["kind": .string("agent"), "agentId": .string("a1"), "harnessId": .string("standard")]),
        "text": .string("稍后"),
        "status": .string("completed"),
    ]))!
    let surfaceAndGroupingOk = surfaceCompactOk
        && surfaceRichOk
        && PhoneAgentRooms.isGroupedContinuation(previous: grpMsg1, current: grpMsg2)
        && !PhoneAgentRooms.isGroupedContinuation(previous: grpMsg1, current: grpMsgQuote)
        && !PhoneAgentRooms.isGroupedContinuation(previous: grpMsg1, current: grpMsgLate)
        && !PhoneAgentRooms.shouldShowTimeDivider(previousAt: grpMsg1.at, currentAt: grpMsg2.at)
        && PhoneAgentRooms.shouldShowTimeDivider(previousAt: grpMsg1.at, currentAt: grpMsgLate.at)
        && PhoneAgentRooms.formatTimeDivider(grpMsgLate.at) != nil

    let agentOverhaulOk = matrixAltEyesOk
        && tabBadgeRoomsOk
        && generalFaceOk
        && blockerComputerOk
        && pendingWordsOk
        && orphanOpenOk
        && unknownSettledOk
        && mentionParityOk
        && composerQueriesOk
        && surfaceAndGroupingOk

    return [
        "rfcParity": rfcParity,
        "rfcRejectsInvalid": rfcRejectsInvalid,
        "indexedAfterFirst": indexedAfterFirst,
        "indexedAfterSecond": indexedAfterSecond,
        "indexedAfterOverwrite": indexedAfterOverwrite,
        "vaultReadBackOk": readBackA == "three" && readBackB == "two",
        "invalidatedByExternal": invalidatedByExternal,
        "settledSameVersion": settledSameVersion,
        "liveBumpedVersion": liveBumpedVersion,
        "settledPreservedOnTailCommit": settledPreservedOnTailCommit,
        "adHocTurnEqualityOk": adHocEqual && adHocNotEqual,
        "chunksBounded": chunksBounded,
        "chunksLossless": chunksLossless,
        "blankLinesPreserved": blankLinesPreserved,
        "singleLineLossless": singleLineLossless,
        "previewShortNil": previewShortNil,
        "previewLongValid": previewLongValid,
        "previewLabelVisible": previewLabelVisible,
        "visibleOk": visibleASCII && visibleHidden && visibleSingleLine,
        "dedupTitle": dedupTitle,
        "subMetaOk": subMetaOk,
        "activeRunIdOk": runFromLive && runFromSummary,
        "previewFailureOk": previewFailureOk,
        "reconnectNoticeTimingOk": reconnectNoticeTimingOk,
        "bannerStateOk": bannerStateOk,
        "actionKindOk": actionKindOk,
        "connectionModeOk": connectionModeOk,
        "badgeAndNotificationsOk": badgeAndNotificationsOk,
        "agentsDashboardOk": agentsDashboardOk,
        "larkGroupsOk": groupedInboxFixture(owner: agentDocId, other: agentRecId),
        "roomFilesOk": roomFilesFixture(room: roomId, message: m1Id, reply: m3Id, agent: agentDocId),
        "appsDashboardOk": appsDashboardOk,
        "agentRoomsOk": agentRoomsOk,
        "homeSurfaceOk": homeSurfaceOk,
        "agentOverhaulOk": agentOverhaulOk,
    ]
}

private func groupedInboxFixture(owner: String, other: String) -> Bool {
    let ids = ["latest", "old", "other", "legacy-a", "legacy-b", "archived"]
    let identity = String(repeating: "d", count: 64)
    let tasks = ids.map { id in
        NativeJSON.object(["id": .string(id), "archived": .bool(id == "archived"),
            "agent": .object(["customAgentId": .string(id == "other" ? other : owner)])])
    }
    let topics = ids.enumerated().map { index, id in
        NativeJSON.object(["sessionId": .string(id), "receivedAt": .string("2026-12-18T10:0\(6 - index):00Z")])
    }
    let drafts = (0..<2).map { _ in
        NativeJSON.object(["id": .string(UUID().uuidString), "turnRequestId": .string(UUID().uuidString),
            "sessionId": .string("old"), "agentId": .string(owner)])
    }
    let snapshot = NativeJSON.object(["tasks": .array(tasks), "pluginTopics": .array(topics), "sourceReplyAttention": .array(drafts)])
    let rows = ids.reversed().map { id in
        NativeJSON.object(["sessionId": .string(id), "title": .string("编辑组"), "kind": .string("group"),
            "preview": .string(id == "old" ? "上周排班" : "交接时间"), "status": .string("sent"),
            "unknownCount": .number(id == "old" ? 1 : 0),
            "conversationId": .string(id.hasPrefix("legacy") ? "bad-id" : identity)])
    }
    let groups = PhoneSourceReply.groupedConversations(.object(["conversations": .array(rows + rows)]), snapshot: snapshot)
    guard let first = groups.first, groups.map({ $0.latest.id }) == ["latest", "other", "legacy-a", "legacy-b"] else { return false }
    return first.topics.map(\.id) == ["latest", "old"] && first.draftCount == 2 && first.unknownCount == 1
        && first.matchingTopic("排班")?.id == "old" && first.matchingTopic("未命中") == nil
}

private func roomFilesFixture(room: String, message: String, reply: String, agent: String) -> Bool {
    let attachment = NativeJSON.object(["messageId": .string(message), "attachment": .object([
        "id": .string(String(repeating: "m", count: 22)), "name": .string("联调清单.txt"), "size": .number(7),
        "sha256": .string(String(repeating: "a", count: 64)), "kind": .string("text")])])
    let source = NativeJSON.object(["sessionId": .string("member"), "agentId": .string(agent),
        "turns": .array([.object(["turnId": .string("run"), "messageId": .string(reply)])])])
    guard let page = PhoneRoomFiles(.object(["attachments": .array([attachment, attachment]),
        "sources": .array([source, source]), "nextBefore": .string(message)])),
        let path = PhoneRoomFiles.path(room: room, before: page.nextBefore),
        let first = page.sources.first else { return false }
    let files = ["note.md", "note.md", "../secret", "old.pdf"].map { name in
        NativeJSON.object(["root": .string("default"), "path": .string(name), "exists": .bool(name != "old.pdf"),
            "turnId": .string(name == "old.pdf" ? "other" : "run")])
    }
    guard let outputs = first.outputs(.object(["files": .array(files)])) else { return false }
    return page.attachments.map(\.chip.name) == ["联调清单.txt"] && page.sources.count == 1
        && path == "/link/api/agent-rooms/\(room)/files?before=\(message)"
        && NativeWorkspace.readable(path) && !NativeWorkspace.readable(path + "&after=" + message)
        && PhoneRoomFiles.path(room: room, before: "../bad") == nil && first.path == "/link/api/tasks/member/outputs"
        && outputs.map(\.path) == ["note.md", "old.pdf"] && outputs.first?.messageId == reply
        && outputs.last?.messageId == nil && outputs.last?.exists == false
}
