import Foundation
import LatchNativeCore

/** Several computers' 等你处理, names and menu words from synthetic lists, as plain values. */
func phoneComputersFixture(_ input: [String: Any]) throws -> [String: Any] {
    let value = try NativeJSON.decode(JSONSerialization.data(withJSONObject: input))
    try checkQuestionAttention()
    let subject = NativeJSON.object(["session": .string("same-session"), "kind": .string("approval"), "id": .string("exact-approval")])
    guard let target = PhonePushTarget(subject),
          PhonePushHint(route: UUID().uuidString, ticket: String(repeating: "b", count: 32), intent: .reject)?.reject == true,
          PhonePushHint(route: UUID().uuidString, ticket: String(repeating: "b", count: 32))?.intent == .view,
          // A tap on the body is a plain view: only the two actions, or their Live Activity links, choose a button.
          PhonePushHint.Intent(notificationAction: "com.apple.UNNotificationDefaultActionIdentifier") == .view,
          PhonePushHint.Intent(notificationAction: PhonePushHint.Intent.approveAction) == .approve,
          PhonePushHint.Intent(notificationAction: PhonePushHint.Intent.rejectAction) == .reject,
          [PhonePushHint.Intent.view, .approve, .reject].allSatisfy({ PhonePushHint.Intent(pathComponent: $0.pathComponent) == $0 }),
          PhonePushHint.Intent(pathComponent: "decide") == nil,
          PhonePushHint(route: "unknown", ticket: "other") == nil else { throw NativeFailure.invalidRecord }
    func pushDetail(_ session: String, _ ids: [String]) -> NativeJSON {
        .object(["summary": .object(["id": .string(session)]), "approvals": .array(ids.map { .object(["id": .string($0)]) })])
    }
    guard target.record(in: pushDetail("same-session", ["other", "exact-approval"]))?["id"].string == "exact-approval",
          target.record(in: pushDetail("same-session", ["other"])) == nil,
          target.record(in: pushDetail("other-session", ["exact-approval"])) == nil else { throw NativeFailure.invalidRecord }
    let settledTarget = PhonePushTarget(.object(["session": .string("ready-session"), "kind": .string("completed"), "id": .string("cmp:ready-session:r1")]))
    guard settledTarget?.isSettlement == true,
          settledTarget?.approval == false,
          settledTarget?.record(in: pushDetail("ready-session", []))?["id"].string == "ready-session",
          settledTarget?.record(in: pushDetail("other-session", [])) == nil else { throw NativeFailure.invalidRecord }
    let activeRoute = UUID().uuidString.lowercased()
    let otherRoute = UUID().uuidString.lowercased()
    guard PhoneForegroundNoticePresentation.decide(isRemotePush: true, pushRoute: activeRoute, activeForegroundRoute: activeRoute, transportReady: true, privateContentVisible: true) == .suppress,
          // Face ID locked or private snapshot not yet confirmed: never swallow generic APNs alerts for private sessions.
          PhoneForegroundNoticePresentation.decide(isRemotePush: true, pushRoute: activeRoute, activeForegroundRoute: activeRoute, transportReady: true, privateContentVisible: false) == .silentBanner,
          // Reconnecting grace window (`connected` still true while `transportReady` is false): keep silent APNs banner.
          PhoneForegroundNoticePresentation.decide(isRemotePush: true, pushRoute: activeRoute, activeForegroundRoute: activeRoute, transportReady: false, privateContentVisible: true) == .silentBanner,
          // Another computer or inactive route: keep silent banner.
          PhoneForegroundNoticePresentation.decide(isRemotePush: true, pushRoute: otherRoute, activeForegroundRoute: activeRoute, transportReady: true, privateContentVisible: true) == .silentBanner,
          PhoneForegroundNoticePresentation.decide(isRemotePush: true, pushRoute: activeRoute, activeForegroundRoute: nil, transportReady: true, privateContentVisible: true) == .silentBanner,
          // Local notices (30 s grace fallback returning to foreground, or other-computer notices): keep silent banner.
          PhoneForegroundNoticePresentation.decide(isRemotePush: false, pushRoute: nil, activeForegroundRoute: activeRoute, transportReady: true, privateContentVisible: true) == .silentBanner else {
        throw NativeFailure.invalidRecord
    }
    try checkForegroundFeed()
    try checkNotificationFormattingAndInbox()
    // Offline by cause: no network here first; with a relay nothing narrower is claimed.
    func reason(down: Bool = false, local: Bool = true, nearby: Bool = true, relay: Bool = false) -> String? {
        PhoneComputers.offlineReason(networkDown: down, onLocalNetwork: local, seenNearby: nearby, hasRelay: relay, device: "iPhone")
    }
    guard reason(down: true, relay: true) == "这台 iPhone 没有联网", reason(relay: true) == nil,
          reason(local: false) == "不在同一网络，也没有配置中继", reason(nearby: false) == "这个网络里没找到它，也没有配置中继",
          reason() == "未配置中继，只能在同一网络直连" else { throw NativeFailure.invalidRecord }
    guard PhoneAttachments.interrupted(PhoneAttachTray()) == 0, PhoneAttachments.interruptedWords(0).contains("1 个附件") else { throw NativeFailure.invalidRecord }
    let snapshot = value["snapshot"]
    let items = PhoneComputers.attention(snapshot)
    let sessions = PhoneSessions.shelves(tasks: snapshot["tasks"].array, workspaces: []).first { $0.id == "waiting" }?.tasks.compactMap { $0["id"].string } ?? []
    let named = PhoneComputers.names(value["computers"].array.map { ($0["id"].string ?? "", $0["hostId"].string ?? "", $0["name"].string ?? "") })
    let seen = Date(timeIntervalSince1970: 1_793_000_000)
    func state(_ text: String?) -> NativeComputerState? { text.flatMap(NativeComputerState.init(rawValue:)) }
    let groups = PhoneComputers.groups(value["readings"].array.map { ($0["id"].string ?? "", $0["name"].string ?? "", state($0["state"].string), $0["list"]) })
    return [
        "items": items.map { ["id": $0.taskId, "title": $0.title, "kind": $0.kind.rawValue, "words": $0.kind.words] },
        "sessionsWaiting": sessions,
        "titleLengths": items.map { $0.title.unicodeScalars.count },
        "names": named,
        "states": ["connecting", "online", "offline", "revoked", "wrong-host", "none"].map { PhoneComputers.stateWords(state($0), lastSeen: $0 == "offline" ? seen : nil) },
        "lines": [
            PhoneComputers.menuLine(state: .online, lastSeen: seen, waiting: 2),
            PhoneComputers.menuLine(state: .offline, lastSeen: seen, waiting: 3),
            PhoneComputers.menuLine(state: .revoked, lastSeen: seen, waiting: 3),
            PhoneComputers.menuLine(state: .online, lastSeen: seen, waiting: 0),
        ],
        "clock": PhoneTime.clock(seen),
        "groups": groups.map { ["id": $0.id, "name": $0.name, "live": $0.live, "count": $0.items.count] },
        "freshFirst": PhoneComputers.fresh(previous: nil, now: items),
        "freshSame": PhoneComputers.fresh(previous: Set(items.map(\.taskId)), now: items),
        "freshNew": PhoneComputers.fresh(previous: Set(items.dropFirst().map(\.taskId)), now: items),
        "body": PhoneComputers.notificationBody(named["b"] ?? ""),
        "rows": try JSONSerialization.jsonObject(with: NativeListWatcher.rows(snapshot).encoded()),
        "desk": deskFixture(),
        "notices": noticeFixture(),
    ]
}

private func checkQuestionAttention() throws {
    func list(_ count: Int, complete: Bool = true, scope: String = "run") -> NativeJSON {
        func task(_ id: String, count: Int, status: String = "running", archived: Bool = false, cancelling: Bool = false) -> NativeJSON {
            .object(["id": .string(id), "pendingQuestions": .number(Double(count)), "status": .string(status), "archived": .bool(archived),
                     "live": .object(["activity": .string(cancelling ? "cancelling" : "working")])])
        }
        return .object(["device": .object(["status": .string("active"), "scopes": .array([.string("view"), .string(scope)])]),
                        "tasksComplete": .bool(complete),
                        "tasks": .array([task("one", count: count), task("two", count: count),
                                         task("archived", count: 1, archived: true), task("cancelled", count: 1, cancelling: true),
                                         task("idle", count: 1, status: "idle"), task("bad id", count: 1)])])
    }
    guard let first = PhoneQuestionAttention(computer: "mac", snapshot: list(1)),
          let next = PhoneQuestionAttention(computer: "mac", snapshot: list(2)),
          let done = PhoneQuestionAttention(computer: "mac", snapshot: list(0)),
          let switched = PhoneQuestionAttention(computer: "other", snapshot: list(2)),
          first.sessions == ["one", "two"], done.entries.isEmpty,
          first.newlyWaiting(since: nil, excluding: nil) == nil,
          first.newlyWaiting(since: first, excluding: nil) == nil,
          done.newlyWaiting(since: next, excluding: nil) == nil,
          switched.newlyWaiting(since: first, excluding: nil) == nil,
          next.newlyWaiting(since: first, excluding: "one")?.session == "two",
          next.newlyWaiting(since: first, excluding: nil)?.count == 2,
          PhoneQuestionAttention(computer: "mac", snapshot: list(1, complete: false)) == nil,
          PhoneQuestionAttention(computer: "mac", snapshot: list(1, scope: "manage")) == nil else { throw NativeFailure.invalidRecord }

    // Execution counts, single-session progress classification, timer anchor quantization, privacy filtering and plan counts.
    let now = Date(timeIntervalSince1970: 1_800_000_120)
    let startedAt = PhoneTime.format(Date(timeIntervalSince1970: 1_800_000_000))
    let catalog: NativeJSON = .object([
        "harnesses": .array([
            .object(["id": .string("codex-work"), "presetId": .string("codex")]),
            .object(["id": .string("custom-bin"), "capabilities": .object(["display": .object(["mark": .string("unknown-custom")])])]),
        ]),
    ])
    let multiSnap: NativeJSON = .object([
        "device": .object(["status": .string("active"), "scopes": .array([.string("view"), .string("run")])]),
        "tasksComplete": .bool(true),
        "catalog": catalog,
        "tasks": .array([
            .object([
                "id": .string("run-cmd"), "title": .string("修复登录重定向"), "status": .string("running"),
                "harnessId": .string("codex-work"), "archived": .bool(false),
                "live": .object(["activity": .string("command"), "runStartedAt": .string(startedAt), "runWaitMs": .number(10_000)]),
            ]),
            .object([
                "id": .string("run-model"), "title": .string("私有会话标题"), "status": .string("running"),
                "harnessId": .string("custom-bin"), "agentPrivate": .bool(true), "archived": .bool(false),
                "live": .object(["activity": .string("model"), "runStartedAt": .string(startedAt)]),
            ]),
            .object([
                "id": .string("run-queued"), "title": .string("排队任务"), "status": .string("running"),
                "harnessId": .string("codex-work"), "archived": .bool(false),
                "live": .object(["activity": .string("model"), "harnessQueue": .object([:])]),
            ]),
            .object([
                "id": .string("run-silent"), "title": .string("无输出任务"), "status": .string("running"),
                "harnessId": .string("codex-work"), "archived": .bool(false),
                "live": .object(["activity": .string("tool"), "silent": .bool(true), "runStartedAt": .string(startedAt)]),
            ]),
            .object([
                "id": .string("run-member"), "title": .string("子成员"), "status": .string("running"),
                "teamOf": .object(["teamId": .string("t1"), "leadSessionId": .string("run-cmd")]), "archived": .bool(false),
                "live": .object(["activity": .string("tool")]),
            ]),
            .object([
                "id": .string("wait-apr"), "title": .string("待审批"), "status": .string("waiting-approval"),
                "archived": .bool(false),
            ]),
        ]),
    ])
    guard let rich = PhoneQuestionAttention(computer: "mac", snapshot: multiSnap, hostClockOffset: 0, now: now),
          rich.runningSessions == ["run-cmd", "run-model", "run-queued", "run-silent"],
          rich.approvalSessions == ["wait-apr"],
          rich.runningDetails.count == 4,
          rich.runningDetails[0].activity == .command,
          rich.runningDetails[0].presetAgent == "codex",
          rich.runningDetails[0].isPrivate == false,
          rich.runningDetails[0].publicTitle == "修复登录重定向",
          rich.runningDetails[0].startedAt == Date(timeIntervalSince1970: 1_800_000_010),
          rich.runningDetails[1].activity == .model,
          rich.runningDetails[1].presetAgent == nil,
          rich.runningDetails[1].isPrivate == true,
          rich.runningDetails[1].publicTitle == nil,
          rich.runningDetails[2].activity == .queued,
          rich.runningDetails[3].activity == .silent,
          rich.runningDetails[3].startedAt == nil,
          rich.runningBreakdown == PhoneRunningBreakdown(model: 1, command: 1, queued: 1, silent: 1),
          rich.runningBreakdown.summaryText == "1 跑命令 · 1 等模型 · 1 排队中" else { throw NativeFailure.invalidRecord }

    let planDetail: NativeJSON = .object([
        "summary": .object(["id": .string("run-cmd")]),
        "plan": .array([
            .object(["status": .string("completed")]),
            .object(["status": .string("completed")]),
            .object(["status": .string("in_progress")]),
            .object(["status": .string("pending")]),
        ]),
    ])
    guard let plan = PhoneQuestionAttention.planProgress(from: planDetail, matching: "run-cmd"),
          plan.done == 2, plan.total == 4,
          PhoneQuestionAttention.planProgress(from: planDetail, matching: "other") == nil else { throw NativeFailure.invalidRecord }
}

private func checkForegroundFeed() throws {
    func snap(seq: Int, activeIds: [String], items: [NativeJSON]) -> NativeJSON {
        .object([
            "device": .object(["status": .string("active"), "scopes": .array([.string("view"), .string("run")])]),
            "tasksComplete": .bool(true),
            "tasks": .array([
                .object(["id": .string("s-one"), "status": .string("running"), "archived": .bool(false)]),
                .object(["id": .string("s-two"), "status": .string("idle"), "archived": .bool(false)]),
            ]),
            "notifications": .object([
                "sequence": .number(Double(seq)),
                "activeIds": .array(activeIds.map(NativeJSON.string)),
                "items": .array(items),
            ]),
        ])
    }
    var feed = PhoneForegroundFeed()
    // Initial snapshot establishes watermark silently.
    guard feed.observe(computer: "mac", snapshot: snap(seq: 1, activeIds: [], items: []), visibleSession: nil, currentBanner: nil) == nil else {
        throw NativeFailure.invalidRecord
    }
    let approvalItem = NativeJSON.object([
        "seq": .number(2), "eventId": .string("apr:1"), "category": .string("decision"),
        "kind": .string("approval"), "active": .bool(true), "sessionId": .string("s-one"),
    ])
    let banner = feed.observe(computer: "mac", snapshot: snap(seq: 2, activeIds: ["apr:1"], items: [approvalItem]), visibleSession: "s-two", currentBanner: nil)
    guard banner?.kind == .approval, banner?.session == "s-one" else { throw NativeFailure.invalidRecord }
    // Retracts when `apr:1` leaves `activeIds`, and surfaces a new completion without retracting it on subsequent empty `activeIds`.
    let readyItem = NativeJSON.object([
        "seq": .number(3), "eventId": .string("cmp:s-two:r1"), "category": .string("ready"),
        "kind": .string("completed"), "active": .bool(false), "sessionId": .string("s-two"),
    ])
    let readyBanner = feed.observe(computer: "mac", snapshot: snap(seq: 3, activeIds: [], items: [readyItem]), visibleSession: nil, currentBanner: banner)
    guard readyBanner?.kind == .completed, readyBanner?.session == "s-two" else { throw NativeFailure.invalidRecord }
    let keptReady = feed.observe(computer: "mac", snapshot: snap(seq: 4, activeIds: [], items: []), visibleSession: nil, currentBanner: readyBanner)
    guard keptReady == readyBanner else { throw NativeFailure.invalidRecord }
    // Opening `s-two` dismisses the banner immediately.
    guard feed.observe(computer: "mac", snapshot: snap(seq: 4, activeIds: [], items: []), visibleSession: "s-two", currentBanner: keptReady) == nil else {
        throw NativeFailure.invalidRecord
    }

    // Reconnect to same Host instanceId preserves watermark and surfaces missed completions, while skipping `opened` and `readIds`.
    func instSnap(instance: String, seq: Int, activeIds: [String], items: [NativeJSON]) -> NativeJSON {
        .object([
            "instanceId": .string(instance),
            "device": .object(["status": .string("active"), "scopes": .array([.string("view"), .string("run")])]),
            "tasksComplete": .bool(true),
            "tasks": .array([
                .object(["id": .string("s-pub"), "title": .string("重构推送模块"), "status": .string("idle"), "archived": .bool(false)]),
                .object(["id": .string("s-priv"), "title": .string("私密指令"), "agentPrivate": .bool(true), "status": .string("idle"), "archived": .bool(false)]),
                .object(["id": .string("s-open"), "title": .string("已读会话"), "status": .string("idle"), "archived": .bool(false)]),
            ]),
            "notifications": .object([
                "sequence": .number(Double(seq)),
                "activeIds": .array(activeIds.map(NativeJSON.string)),
                "items": .array(items),
            ]),
        ])
    }
    var resilient = PhoneForegroundFeed()
    _ = resilient.observeQueue(computer: "mac", snapshot: instSnap(instance: "inst-1", seq: 2, activeIds: [], items: []), visibleSession: nil, currentQueue: [])
    let longExcerpt = String(repeating: "最新回复内容", count: 25)
    let pubDone = NativeJSON.object([
        "seq": .number(3), "eventId": .string("rdy:s-pub:r1"), "category": .string("ready"),
        "kind": .string("completed"), "active": .bool(true), "sessionId": .string("s-pub"),
        "sessionTitle": .string("重构推送模块"), "projectName": .string("latch"), "agentName": .string("Codex"),
        "excerpt": .string(longExcerpt), "private": .bool(false),
    ])
    let privDone = NativeJSON.object([
        "seq": .number(4), "eventId": .string("rdy:s-priv:r1"), "category": .string("ready"),
        "kind": .string("completed"), "active": .bool(true), "sessionId": .string("s-priv"),
        "sessionTitle": .string("私密指令"), "projectName": .string("secret"), "agentName": .string("Agent"),
        "excerpt": .string("私密摘要不能泄露"), "private": .bool(true),
    ])
    let openedDone = NativeJSON.object([
        "seq": .number(5), "eventId": .string("rdy:s-open:r1"), "category": .string("ready"),
        "kind": .string("completed"), "active": .bool(true), "opened": .bool(true), "sessionId": .string("s-open"),
        "sessionTitle": .string("已读会话"), "private": .bool(false),
    ])
    let bgSnap = instSnap(instance: "inst-1", seq: 5, activeIds: ["rdy:s-pub:r1", "rdy:s-priv:r1", "rdy:s-open:r1"], items: [pubDone, privDone, openedDone])
    let bgAlerts = resilient.observeBackground(computer: "mac", snapshot: bgSnap)
    guard bgAlerts.count == 2,
          let pubAlert = bgAlerts.first(where: { $0.session == "s-pub" }),
          pubAlert.sessionTitle == "重构推送模块", pubAlert.projectName == "latch", pubAlert.isPrivate == false,
          let pubExcerpt = pubAlert.excerpt, pubExcerpt.unicodeScalars.count == 120, pubExcerpt.hasSuffix("…"),
          let privAlert = bgAlerts.first(where: { $0.session == "s-priv" }),
          privAlert.sessionTitle == nil, privAlert.projectName == nil, privAlert.agentName == nil, privAlert.excerpt == nil, privAlert.isPrivate == true else {
        throw NativeFailure.invalidRecord
    }
    // Same checkpoint re-evaluated in background never duplicates local alerts.
    guard resilient.observeBackground(computer: "mac", snapshot: bgSnap).isEmpty else {
        throw NativeFailure.invalidRecord
    }
    // Host restart with a new instanceId resets watermark cleanly without replaying old history.
    guard resilient.observeQueue(computer: "mac", snapshot: instSnap(instance: "inst-2", seq: 1, activeIds: ["rdy:s-pub:r1"], items: [pubDone]), visibleSession: nil, currentQueue: []).isEmpty else {
        throw NativeFailure.invalidRecord
    }
}

private func checkNotificationFormattingAndInbox() throws {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = .autoupdatingCurrent
    let now = cal.date(from: DateComponents(year: 2026, month: 12, day: 21, hour: 11, minute: 30, second: 0))!
    let tenSecAgo = now.addingTimeInterval(-10)
    let elevenMinAgo = now.addingTimeInterval(-(10 * 60 + 57))
    let twoHoursAgo = cal.date(from: DateComponents(year: 2026, month: 12, day: 21, hour: 9, minute: 5, second: 0))!
    let yesterday = cal.date(from: DateComponents(year: 2026, month: 12, day: 20, hour: 19, minute: 42, second: 0))!
    let earlier = cal.date(from: DateComponents(year: 2026, month: 11, day: 3, hour: 8, minute: 15, second: 0))!
    guard PhoneTime.notificationStamp(tenSecAgo, now: now) == "刚刚",
          PhoneTime.notificationStamp(elevenMinAgo, now: now) == "10 分钟前",
          PhoneTime.notificationStamp(twoHoursAgo, now: now) == "09:05",
          PhoneTime.notificationStamp(yesterday, now: now) == "昨天 19:42",
          PhoneTime.notificationStamp(earlier, now: now) == "11月3日" else {
        throw NativeFailure.invalidRecord
    }

    func inboxSnap(opened: Bool) -> NativeJSON {
        .object([
            "tasks": .array([
                .object(["id": .string("ses-done"), "title": .string("修复通知中心"), "status": .string("idle"), "archived": .bool(false),
                         "board": .object(["group": .string("done"), "settle": .string("r1")])]),
                .object(["id": .string("ses-priv"), "title": .string("私密会话"), "agentPrivate": .bool(true), "status": .string("idle"), "archived": .bool(false),
                         "board": .object(["group": .string("done"), "settle": .string("r2")])]),
            ]),
            "notifications": .object([
                "sequence": .number(2),
                "activeIds": .array([.string("rdy:ses-done:r1"), .string("rdy:ses-priv:r2")]),
                "items": .array([
                    .object([
                        "seq": .number(1), "eventId": .string("rdy:ses-done:r1"), "category": .string("ready"),
                        "kind": .string("completed"), "active": .bool(true), "opened": .bool(opened), "private": .bool(false),
                        "sessionId": .string("ses-done"), "sessionTitle": .string("修复通知中心"),
                        "excerpt": .string("已完成 3 处修复\u{202E}并通过回归测试。"),
                        "at": .string(PhoneTime.format(elevenMinAgo)),
                    ]),
                    .object([
                        "seq": .number(2), "eventId": .string("rdy:ses-priv:r2"), "category": .string("ready"),
                        "kind": .string("completed"), "active": .bool(true), "opened": .bool(true), "private": .bool(true),
                        "sessionId": .string("ses-priv"), "sessionTitle": .string("私密会话"),
                        "excerpt": .string("不该展示的摘要"),
                        "at": .string(PhoneTime.format(elevenMinAgo)),
                    ]),
                ]),
            ]),
        ])
    }
    let unreadSnap = inboxSnap(opened: false)
    let readSnap = inboxSnap(opened: true)
    let unreadSummary = PhoneNotificationInbox.build(snapshot: unreadSnap, readIds: [], dismissedIds: [])
    let unlockedSummary = PhoneNotificationInbox.build(snapshot: unreadSnap, readIds: [], dismissedIds: [], privateConfirmed: true)
    let readSummary = PhoneNotificationInbox.build(snapshot: readSnap, readIds: [], dismissedIds: [])
    guard unreadSummary.entries.count == 2,
          let doneEntry = unreadSummary.entries.first(where: { $0.id == "rdy:ses-done:r1" }),
          let privEntry = unreadSummary.entries.first(where: { $0.id == "rdy:ses-priv:r2" }),
          let unlockedPrivEntry = unlockedSummary.entries.first(where: { $0.id == "rdy:ses-priv:r2" }),
          doneEntry.unread == true,
          doneEntry.settle == "r1",
          doneEntry.excerpt == "已完成 3 处修复\\u{202E}并通过回归测试。",
          privEntry.isPrivate == true,
          privEntry.excerpt == nil,
          unlockedPrivEntry.excerpt == "不该展示的摘要",
          unreadSummary.readyUnreadCount == 1,
          unreadSummary.badgeCount == 1,
          readSummary.entries.count == 2,
          readSummary.entries.first(where: { $0.id == "rdy:ses-done:r1" })?.unread == false,
          readSummary.readyUnreadCount == 0,
          readSummary.badgeCount == 0,
          PhoneNotificationInbox.cacheSignature(snapshot: unreadSnap) != PhoneNotificationInbox.cacheSignature(snapshot: readSnap) else {
        throw NativeFailure.invalidRecord
    }
}

/** The App's guards on readings: token, selected and watched computers, baselines, and what a switch forgets. */
private func deskFixture() -> [String] {
    func list(_ ids: [String]) -> NativeJSON {
        .object(["tasks": .array(ids.map { .object(["id": .string($0), "title": .string($0), "status": .string("waiting-approval"), "updatedAt": .string("2026-11-01T10:00:00Z")]) })])
    }
    func words(_ outcome: PhoneComputerDesk.Outcome) -> String {
        switch outcome {
        case .dropped: "dropped"; case .kept: "kept"
        case let .notify(session): "notify:" + session
        case .retire: "retire"
        }
    }
    var desk = PhoneComputerDesk(), result: [String] = []
    let first = desk.watch(selected: "a", others: ["a", "b", "c"])
    func read(_ token: UUID, _ id: String, _ state: NativeComputerState = .online, _ ids: [String] = ["x"], notifying: Bool = true) -> String {
        words(desk.receive(NativeWatchReading(token: token, id: id, state: state, list: list(ids), lastSeen: nil), notifying: notifying))
    }
    result.append(read(UUID(), "b"))                  // another watch's token
    result.append(read(first, "a"))                   // the selected computer
    result.append(read(first, "z"))                   // not watched
    result.append(read(first, "b"))                   // first reading: the baseline
    result.append(read(first, "b"))                   // nothing new
    result.append(read(first, "b", .online, ["x", "y"]))
    result.append(read(first, "b", .online, ["x", "y", "w"], notifying: false))
    let second = desk.watch(selected: "b", others: ["a", "c"])
    result.append(read(first, "c"))                   // late, from before the switch
    result.append(read(second, "b", .online, ["x", "y", "w", "v"]))
    result.append(desk.readings["b"] == nil ? "pruned" : "kept-b")
    let third = desk.watch(selected: "a", others: ["b", "c"])
    result.append(read(third, "b", .online, ["x", "y", "w", "v"])) // back again: a baseline, not a notification
    result.append(read(third, "b", .offline, ["x"]))
    result.append(desk.readings["b"]?.state.rawValue ?? "none")
    return result
}

private func noticeFixture() -> [String] {
    var targets = PhoneNoticeTargets(), result: [String] = []
    let first = targets.add(computer: "b", session: "s1")
    let other = targets.add(computer: "c", session: "s2")
    result.append(targets.take(first).map { $0.computer + "/" + $0.session } ?? "none")
    result.append(targets.take(first).map { $0.computer } ?? "none")
    result.append(targets.take("unknown").map { $0.computer } ?? "none")
    let preserved = targets.add(computer: "b", session: "s3")
    result.append(targets.forget(computer: "c") == [other] ? "only-c" : "wrong-ids")
    result.append(targets.take(other).map { $0.computer } ?? "none")
    result.append(targets.take(preserved).map { $0.computer + "/" + $0.session } ?? "none")
    let oldest = targets.add(computer: "b", session: "old")
    for index in 0..<32 { _ = targets.add(computer: "b", session: "s\(index)") }
    result.append(targets.take(oldest).map { $0.session } ?? "none")
    return result
}

/** What the watcher published, in order, with the moments the test changed what it watches. */
final class WatchLog: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(token: UUID, id: String, state: NativeComputerState, titles: [String], marker: String?)] = []
    func add(_ reading: NativeWatchReading) {
        lock.lock(); defer { lock.unlock() }
        entries.append((reading.token, reading.id, reading.state, reading.list["tasks"].array.compactMap { $0["title"].string }, nil))
        readings.append(reading)
    }
    func mark(_ name: String) { lock.lock(); defer { lock.unlock() }; entries.append((UUID(), "", .connecting, [], name)) }
    var all: [(token: UUID, id: String, state: NativeComputerState, titles: [String], marker: String?)] { lock.lock(); defer { lock.unlock() }; return entries }
    private var readings: [NativeWatchReading] = []
    /** The readings themselves, oldest first, each handed out once. */
    func take() -> [NativeWatchReading] { lock.lock(); defer { lock.unlock() }; let value = readings; readings = []; return value }
}

private func pairFixture(payload: String, port: UInt16, keys: FixtureKeys) async throws -> PreparedNativeDevice {
    let invitation = try PairingInvitation.parse(payload, privateOnly: false)
    let pairing = try NativePairing(invitation: invitation, keys: keys)
    let temporary = try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: invitation.rootSpki, knockKey: invitation.knockKey)
    defer { Task { await temporary.close() } }
    _ = try await pairing.begin(on: temporary, name: "Swift watcher fixture", gatewayHash: Data(repeating: 0, count: 32))
    for _ in 0..<60 {
        if let view = try await pairing.status(on: temporary), view.status == "approved" {
            return try await pairing.complete(on: temporary) { _ in }
        }
        try await Task.sleep(for: .milliseconds(50))
    }
    throw NativeFailure.unavailable
}

private func directTarget(_ id: String, device: PreparedNativeDevice, keys: FixtureKeys, port: UInt16, gate: FixtureGate? = nil) -> NativeWatchTarget {
    NativeWatchTarget(id: id, device: device) {
        [try NativePathCandidate(id: "direct", kind: .direct) {
            // Detached, so the watcher's cancellation does not stop it: a gated connection really arrives late.
            try await Task.detached {
                if let gate { try await gate.wait() }
                return try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity())
            }.value
        }]
    }
}

/** A device record with one field changed, to stand for a computer that is not the one this profile names. */
private func altered(_ device: PreparedNativeDevice, deviceId: String? = nil, rootSpki: Data? = nil) throws -> PreparedNativeDevice {
    var object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(device)) as? [String: Any] ?? [:]
    if let deviceId { object["deviceId"] = deviceId }
    if let rootSpki { object["rootSpki"] = rootSpki.base64EncodedString() }
    return try JSONDecoder().decode(PreparedNativeDevice.self, from: JSONSerialization.data(withJSONObject: object))
}

private func waitFor(_ seconds: Double = 8, _ condition: () async -> Bool) async throws -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline { if await condition() { return true }; try await Task.sleep(for: .milliseconds(25)) }
    return await condition()
}

/**
 * Two real Hosts watched by `NativeListWatcher`: with room for one the readings alternate and never hold more than one
 * connection, each names only its own computer's sessions, a snapshot still on its way when the watched set changes is
 * never published, an unreachable computer and a wrong Root are 不在线 (not 不是这台电脑) and back off, a snapshot naming
 * another device is 不是这台电脑 with nothing kept, and B's waiting session, seen while A is selected, opens on B and
 * not on A. The Host side records what the watching devices sent.
 */
func runNativeListWatcher(_ input: [String: Any]) async throws -> [String: Any] {
    guard let hosts = input["hosts"] as? [[String: Any]], hosts.count == 2, let codes = input["codeDir"] as? String else { throw NativeFailure.invalidRecord }
    // A Host keeps one pairing sheet at a time, so the test writes each code only after the previous one was used.
    func code(_ name: String) async throws -> String {
        let file = URL(fileURLWithPath: codes).appendingPathComponent(name)
        for _ in 0..<800 {
            if let text = try? String(contentsOf: file, encoding: .utf8), !text.isEmpty { return text }
            try await Task.sleep(for: .milliseconds(25))
        }
        throw NativeFailure.unavailable
    }
    var devices: [PreparedNativeDevice] = [], keyring: [FixtureKeys] = [], ports: [UInt16] = []
    var openers: [(PreparedNativeDevice, FixtureKeys)] = []
    for (index, host) in hosts.enumerated() {
        let port = try fixturePort(host), keys = try FixtureKeys(), opener = try FixtureKeys()
        devices.append(try await pairFixture(payload: try await code("watcher-\(index)"), port: port, keys: keys))
        openers.append((try await pairFixture(payload: try await code("opener-\(index)"), port: port, keys: opener), opener))
        keyring.append(keys); ports.append(port)
    }
    func target(_ index: Int, gate: FixtureGate? = nil) -> NativeWatchTarget {
        directTarget(["a", "b"][index], device: devices[index], keys: keyring[index], port: ports[index], gate: gate)
    }
    let log = WatchLog()
    let watcher = NativeListWatcher(limit: 1, interval: .milliseconds(150), rotation: .milliseconds(400)) { log.add($0) }
    // Alternation: one at a time, each with its own list, never two connections.
    let first = UUID()
    await watcher.watch([target(0), target(1)], token: first)
    var turns: [String] = [], most = 0
    for _ in 0..<320 {
        most = max(most, await watcher.openConnections())
        turns = log.all.filter { $0.token == first && $0.state == .online }.map(\.id).reduce(into: [String]()) { if $1 != $0.last { $0.append($1) } }
        if turns.count >= 4 { break }
        try await Task.sleep(for: .milliseconds(25))
    }
    let online = log.all.filter { $0.state == .online }
    let ownLists = online.allSatisfy { entry in entry.titles.allSatisfy { $0.hasPrefix(entry.id == "a" ? "Alpha" : "Beta") || $0.hasPrefix("permission") && entry.id == "b" } }
        && online.contains { $0.id == "a" && $0.titles.contains("Alpha waits") } && online.contains { $0.id == "b" && $0.titles.contains("Beta waits") }
    // A switch while B's connection is still being made: whatever B answers later belongs to nothing on screen.
    let slow = FixtureGate()
    await watcher.close()
    let second = UUID()
    await watcher.watch([target(1, gate: slow)], token: second)
    _ = try await waitFor { await slow.waiting }
    let third = UUID()
    await watcher.watch([target(0)], token: third)
    log.mark("switched")
    await slow.release()
    _ = try await waitFor { log.all.contains { $0.token == third && $0.state == .online } }
    try await Task.sleep(for: .milliseconds(400))
    let afterLate = await watcher.openConnections()
    // A new network closes every connection and reads again.
    await watcher.networkChanged()
    let closedOnNetwork = await watcher.openConnections() == 0
    _ = try await waitFor { await watcher.openConnections() == 1 }
    await watcher.close()
    log.mark("closed")
    try await Task.sleep(for: .milliseconds(400))
    let entries = log.all
    let switched = entries.firstIndex { $0.marker == "switched" } ?? 0, closed = entries.firstIndex { $0.marker == "closed" } ?? 0
    let late = entries[switched...].filter { $0.marker == nil && ($0.token != third || $0.id != "a") }
    let afterClose = entries[closed...].filter { $0.marker == nil }

    // Ways in that fail, and a computer that is not the one named.
    let other = WatchLog()
    let checks = NativeListWatcher(limit: 3, interval: .milliseconds(150), rotation: .seconds(60), backoffCap: .milliseconds(600)) { other.add($0) }
    let downDevice = devices[0], downKeys = keyring[0]
    let down = NativeWatchTarget(id: "down", device: downDevice) {
        [try NativePathCandidate(id: "closed", kind: .direct) {
            try await NativeHTTPConnection.open(host: "127.0.0.1", port: 9, rootSpki: downDevice.rootSpki, knockKey: downDevice.knockKey, identity: downKeys.identity())
        }]
    }
    // A's profile dialled at B's address: B cannot prove A's Root, so the way in fails.
    let wrongRoot = directTarget("wrong-root", device: devices[0], keys: keyring[0], port: ports[1])
    // B's own credential and Root, under a profile that names A's device: B's snapshot names another device.
    let notThat = directTarget("not-that", device: try altered(devices[1], deviceId: devices[0].deviceId), keys: keyring[1], port: ports[1])
    await checks.watch([down, wrongRoot, notThat], token: UUID())
    _ = try await waitFor { Set(other.all.filter { $0.state != .connecting }.map(\.id)).count == 3 }
    try await Task.sleep(for: .milliseconds(1500))
    await checks.close()
    func last(_ id: String) -> (state: NativeComputerState, titles: [String])? { other.all.last { $0.id == id }.map { ($0.state, $0.titles) } }
    let downDials = await checks.dialCount("down")

    // While A is selected, B's waiting session shows under B, and opens on B, never on A.
    let waiting = try await code("waiting")
    var desk = PhoneComputerDesk()
    let deskLog = WatchLog()
    let deskWatcher = NativeListWatcher(limit: 3, interval: .milliseconds(150)) { deskLog.add($0) }
    let deskToken = desk.watch(selected: "a", others: ["b"])
    await deskWatcher.watch([target(1)], token: deskToken)
    var seenOnB = false
    for _ in 0..<320 where !seenOnB {
        for reading in deskLog.take() { _ = desk.receive(reading, notifying: false) }
        let groups = PhoneComputers.groups(desk.readings.map { ($0.key, $0.key, $0.value.state, $0.value.list) })
        seenOnB = groups.count == 1 && groups[0].id == "b" && groups[0].items.contains { $0.taskId == waiting }
        if !seenOnB { try await Task.sleep(for: .milliseconds(25)) }
    }
    await deskWatcher.close()
    func workspace(_ index: Int) async throws -> (NativeWorkspace, EncryptedVault, URL) {
        let (device, keys) = openers[index], port = ports[index]
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-swift-watch-" + UUID().uuidString)
        let vault = try EncryptedVault(directory: directory, key: LinkBytes.random(32), binding: device.hostId)
        let value = try NativeWorkspace(device: device, keys: keys, vault: vault)
        _ = try await value.install { try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity()) }
        _ = try await value.verify()
        return (value, vault, directory)
    }
    let (onB, vaultB, directoryB) = try await workspace(1)
    let openedOnB = try await onB.detail(waiting)["summary"]["id"].string == waiting
    await onB.closeOpening(); await vaultB.lock(); try? FileManager.default.removeItem(at: directoryB)
    let (onA, vaultA, directoryA) = try await workspace(0)
    var notOnA = false
    do { _ = try await onA.detail(waiting) } catch { notOnA = true }
    await onA.closeOpening(); await vaultA.lock(); try? FileManager.default.removeItem(at: directoryA)

    let requests = await watcher.requests() + checks.requests() + deskWatcher.requests()
    return [
        "alternated": turns.count >= 4,
        "oneConnection": most <= 1 && afterLate <= 1,
        "ownLists": ownLists,
        "lateDropped": late.isEmpty,
        "silentAfterClose": afterClose.isEmpty,
        "secondOnline": entries.contains { $0.token == second && $0.state == .online },
        "networkClosed": closedOnNetwork,
        "down": last("down")?.state.rawValue ?? "",
        "wrongRoot": last("wrong-root")?.state.rawValue ?? "",
        "notThat": last("not-that")?.state.rawValue ?? "",
        "notThatEmpty": last("not-that")?.titles.isEmpty ?? false,
        "backedOff": downDials >= 2 && downDials <= 6,
        "seenOnB": seenOnB,
        "openedOnB": openedOnB,
        "notOnA": notOnA,
        "readOnly": !requests.isEmpty && requests.allSatisfy { ["GET /link/api/native/revocation", "GET /link/api/snapshot"].contains($0) },
        "watcherDevices": devices.map(\.deviceId),
    ]
}

/** A computer that removed this device: the watcher hands over the verified proof once, never dials again, and the profile retires with it. */
func runNativeListWatcherRevoked(_ input: [String: Any]) async throws -> [String: Any] {
    let port = try fixturePort(input), keys = try FixtureKeys()
    let device = try await pairFixture(payload: input["payload"] as? String ?? "", port: port, keys: keys)
    // The device removes itself here; for the watcher a removal by the Mac reads the same.
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-swift-revoked-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vault = try EncryptedVault(directory: directory, key: LinkBytes.random(32), binding: device.hostId)
    let remover = try NativeWorkspace(device: device, keys: keys, vault: vault)
    _ = try await remover.install { try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity()) }
    await remover.removeThisDevice(); await remover.closeOpening()
    let log = WatchLog()
    let watcher = NativeListWatcher(limit: 3, interval: .milliseconds(100)) { log.add($0) }
    var desk = PhoneComputerDesk()
    let token = desk.watch(selected: "a", others: ["b"])
    await watcher.watch([directTarget("b", device: device, keys: keys, port: port)], token: token)
    var proof: VerifiedNativeRevocation?
    _ = try await waitFor {
        for reading in log.take() { if case let .retire(value) = desk.receive(reading, notifying: false) { proof = value } }
        return proof != nil
    }
    let dialled = await watcher.dialCount("b")
    try await Task.sleep(for: .milliseconds(800))
    let redialled = await watcher.dialCount("b") != dialled
    // The same watch hands the removal over once; a new watch once more, still without dialling.
    let reported = log.all.filter { $0.state == .revoked }.count
    await watcher.watch([directTarget("b", device: device, keys: keys, port: port)], token: UUID())
    try await Task.sleep(for: .milliseconds(400))
    let reportedAgain = log.all.filter { $0.state == .revoked }.count == reported + 1
    let stillNotDialled = await watcher.dialCount("b") == dialled
    await watcher.close()
    // The proof retires exactly this profile: keys erased, record gone.
    let erased = FixtureCounter()
    let profiles = FileManager.default.temporaryDirectory.appendingPathComponent("latch-swift-profiles-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: profiles) }
    let store = try await NativeProfileStore.open(directory: profiles, key: LinkBytes.random(32), eraseKeys: { _ in await erased.increment() })
    let reference = DeviceKeyReference(connectionTag: Data("fixture.watcher.connection".utf8), verificationTag: Data("fixture.watcher.verification".utf8), connectionSpki: keys.connectionSpki, verificationSpki: keys.verificationSpki)
    let saved = NativeRegisteredHost(name: "b", device: device, keys: reference, prepared: false)
    try await store.save(saved)
    if let proof { try await store.retire(saved, proof: proof) }
    let retired = await store.list().isEmpty
    for _ in 0..<40 { if await erased.value > 0 { break }; try await Task.sleep(for: .milliseconds(25)) }
    let erasedKeys = await erased.value
    await store.lock()
    return [
        "proof": proof?.deviceId == device.deviceId && proof?.hostId == device.hostId,
        "dialledOnce": dialled == 1 && !redialled && stillNotDialled,
        "reportedOnce": reported == 1 && reportedAgain,
        "retired": retired && erasedKeys >= 1,
        "readOnly": await watcher.requests().allSatisfy { ["GET /link/api/native/revocation", "GET /link/api/snapshot"].contains($0) },
    ]
}

actor FixtureGate {
    var waiting = false
    private var released = false
    func wait() async throws {
        waiting = true
        while !released { try await Task.sleep(for: .milliseconds(5)) }
    }
    func release() { released = true }
}

func profileForgetFixture(directory: URL, key: Data, profiles: [NativeRegisteredHost], draft: NativePairingDraft) async throws {
    let kept = profiles[0], removed = profiles[1], erased = FixtureCounter()
    let store = try await NativeProfileStore.open(directory: directory, key: key, eraseKeys: { keys in
        await erased.increment()
        if keys.connectionTag == kept.keys.connectionTag { throw NativeFailure.storageUnavailable }
    })
    try await store.save(kept)
    try await store.save(removed)
    var updated = removed; updated.name = "Updated computer"
    try await store.update(updated)
    guard await store.list().contains(where: { $0.id == removed.id && $0.name == updated.name }) else {
        throw NativeFailure.storageUnavailable
    }

    let keptCache = try await store.hostVault(kept), removedCache = try await store.hostVault(removed)
    try await keptCache.storeMetadata(Data("kept cache".utf8), name: "sample")
    try await removedCache.storeMetadata(Data("removed cache".utf8), name: "sample")
    let otherDraft = NativePairingDraft(payload: draft.payload, keys: DeviceKeyReference(
        connectionTag: removed.keys.connectionTag, verificationTag: kept.keys.verificationTag,
        connectionSpki: removed.keys.connectionSpki, verificationSpki: kept.keys.verificationSpki), name: draft.name)
    try await store.saveDraft(otherDraft)
    try await store.forget(removed.id)
    guard await store.list().map(\.id) == [kept.id], await erased.value == 1,
          try await store.draft()?.keys.verificationTag == kept.keys.verificationTag,
          try await keptCache.metadata(name: "sample") == Data("kept cache".utf8),
          !FileManager.default.fileExists(atPath: directory.appendingPathComponent("cache").appendingPathComponent(removed.id).path)
    else { throw NativeFailure.storageUnavailable }
    do { try await store.update(updated); throw NativeFailure.invalidRecord }
    catch NativeFailure.contextChanged {}
    do { _ = try await removedCache.metadata(name: "sample"); throw NativeFailure.invalidRecord }
    catch NativeFailure.storageUnavailable {}
    do { _ = try await store.hostVault(removed); throw NativeFailure.invalidRecord }
    catch NativeFailure.storageUnavailable {}

    try await store.clearDraft(matching: otherDraft.payload)
    try await store.saveDraft(draft)
    do { try await store.forget(kept.id); throw NativeFailure.invalidRecord }
    catch NativeFailure.storageUnavailable {}
    guard await store.list().isEmpty, try await store.draft() == nil, await erased.value == 2 else {
        throw NativeFailure.storageUnavailable
    }
    await store.lock()
    let reopened = try await NativeProfileStore.open(directory: directory, key: key, eraseKeys: { _ in await erased.increment() })
    guard await reopened.list().isEmpty, await erased.value == 3 else { throw NativeFailure.storageUnavailable }
    await reopened.lock()
}
