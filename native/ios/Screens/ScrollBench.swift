import Foundation
import LatchNativeCore
import UIKit

/**
 * Deterministic scroll-jitter & frame-smoothness benchmark compiled only into LatchScreens (`-LatchScene scroll-bench`).
 * Exercises the real ConversationView + ConversationReader + TurnView + MarkdownView stack inside a live UIScrollView
 * and reports pixel-accurate visual anchor jumps, frame timings, and SwiftUI body counts to tmp/scroll-bench-<nonce>.json.
 */
@MainActor enum ScrollBench {
    static let session = "ses_review"
    private static let windowTotal = 180
    private static let windowStart = 90
    private static let stamp: ISO8601DateFormatter = {
        let value = ISO8601DateFormatter()
        value.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return value
    }()

    static var nonce: String? {
        guard let value = UserDefaults.standard.string(forKey: "LatchScrollBench"), UUID(uuidString: value) != nil else { return nil }
        return value
    }

    static func stage(_ model: PhoneModel) {
        model.tab = .code
        model.sessionId = session
        let initial = initialDetail()
        model.stagedEarlierRead = earlierRead()
        model.stagePublishedDetail(initial, session: session)

        Task { @MainActor in
            // Let SwiftUI mount and settle initial bottom layout.
            try? await Task.sleep(for: .milliseconds(1500))
            let runner = Runner(model: model, detail: initial)
            let report = await runner.run()
            if let nonce {
                if let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) {
                    try? data.write(to: FileManager.default.temporaryDirectory.appendingPathComponent("scroll-bench-\(nonce).json"))
                }
            }
        }
    }

    private static func earlierRead() -> PhoneModel.EarlierRead {
        return { before, following in
            try await Task.sleep(for: .milliseconds(120))
            let start = max(0, before - 30)
            let value: NativeJSON = .object([
                "bodyFormat": .string("messages-v1"),
                "sessionId": .string(session),
                "messages": .array(makeMessages(start: start, end: before)),
                "messageWindow": .object(["start": .number(Double(start)), "total": .number(Double(windowTotal))]),
                "following": following.map(NativeJSON.string) ?? .null,
                "sync": .object(["instanceId": .string("screens"), "revision": .number(100)]),
            ])
            let range = try NativeMessageRange(value, session: session, instance: "screens", before: before, following: following)
            return { publish in publish(range) }
        }
    }

    private static func initialDetail() -> NativeJSON {
        let now = Date()
        let started = NativeJSON.string(stamp.string(from: now.addingTimeInterval(-30)))
        var messages = makeMessages(start: windowStart, end: windowTotal - 1)
        messages.append(.object([
            "id": .string("u-live"),
            "role": .string("user"),
            "createdAt": started,
            "text": .string("请帮我分析一下当前滚动性能并给出完整的对比表格和代码示例。"),
        ]))
        return .object([
            "summary": .object([
                "id": .string(session),
                "title": .string("Agent 对话滚动基准测试"),
                "status": .string("running"),
                "runId": .string("scroll-bench-run"),
                "harnessId": .string("codex"),
                "workspaceId": .string("latch"),
                "mode": .string("agent"),
                "updatedAt": started,
                "live": .object([
                    "activity": .string("model"),
                    "runId": .string("scroll-bench-run"),
                    "runStartedAt": started,
                    "lastEventAt": started,
                ]),
            ]),
            "sync": .object(["instanceId": .string("screens"), "revision": .number(100)]),
            "messageWindow": .object(["start": .number(Double(windowStart)), "total": .number(Double(windowTotal))]),
            "approvals": .array([]),
            "questions": .array([]),
            "queue": .array([]),
            "messages": .array(messages),
            "liveMessageId": .string("live-reply"),
            "liveText": .string(String(streamPayload.prefix(80))),
        ])
    }

    private static func makeMessages(start: Int, end: Int) -> [NativeJSON] {
        let now = Date()
        func time(_ offset: Double) -> NativeJSON { .string(stamp.string(from: now.addingTimeInterval(offset))) }
        var out: [NativeJSON] = []
        // Group into user + tool + assistant triples (3 messages per turn).
        for idx in start..<end {
            let slot = idx % 3
            let turnNum = idx / 3
            let at = Double(idx - windowTotal) * 60
            if slot == 0 {
                out.append(.object([
                    "id": .string("m\(idx)"),
                    "role": .string("user"),
                    "createdAt": time(at),
                    "text": .string("第 \(turnNum + 1) 轮问题 [T\(turnNum)]: 请核对这个模块的渲染、表格与代码块布局。"),
                ]))
            } else if slot == 1 {
                out.append(.object([
                    "id": .string("m\(idx)"),
                    "role": .string("tool"),
                    "text": .string(""),
                    "toolName": .string("shell"),
                    "state": .string("completed"),
                    "createdAt": time(at + 10),
                    "tool": .object([
                        "kind": .string("execute"),
                        "command": .string("swift test --filter ScrollBench\(turnNum)"),
                        "output": .string("Executed 12 tests, with 0 failures in 0.42 seconds (turn \(turnNum))."),
                    ]),
                ]))
            } else {
                let template = richReplies[turnNum % richReplies.count]
                out.append(.object([
                    "id": .string("m\(idx)"),
                    "role": .string("assistant"),
                    "createdAt": time(at + 20),
                    "text": .string("### 回合 #\(turnNum + 1) 分析\n\n" + template),
                ]))
            }
        }
        return out
    }

    private static let richReplies: [String] = [
        """
        检查完毕。这个模块在向上滚动时存在几个关键因素需要关注：

        - `ConversationReader.swift` 监听 `onScrollGeometryChange` 并在主线程触发状态更新
        - `LazyVStack` 对未测量的历史回合使用默认估算高度，滑入视口时实际高度展开
        - 异步 Markdown 解析和图片尺寸回填会改变视口上方的内容高度

        ```swift
        struct AnchorTracker {
            let turnId: String
            let viewportOffsetY: CGFloat
            func compensation(currentY: CGFloat) -> CGFloat {
                currentY - viewportOffsetY
            }
        }
        ```

        其余部分符合规范，无需修改。
        """,
        """
        以下是各场景的实测数据汇总表：

        | 场景 | 指标 | 当前值 | 目标值 | 状态 |
        |---|---|---:|---:|:---:|
        | 向上滚动加载 | 最大跳动 | 320 pt | 0 pt | 需优化 |
        | 流式输出回看 | 帧耗时 P95 | 28 ms | < 8 ms | 需优化 |
        | 富文本表格 | 建视图数 | 32 个 | 1 个 | 需优化 |
        | 历史消息拼接 | 视口偏移 | 180 pt | 0 pt | 需优化 |
        | 图片与图表 | 占位匹配 | 72 pt | 真实比例 | 需优化 |

        > 结论：需要在 UIKit 布局提交前同步完成锚点补偿，并缓存测量结果避免重复 TextKit 布局。
        """,
        """
        长文本段落测试：当一个 Agent 回合包含较长的解释说明、行内代码如 `PhoneTranscriptFrame.position(after:away:scrolling:)`、多级列表以及多个代码块时，如果每次滚入视口都要重新构造 TextKit 2 布局管理器并同步测量 `sizeThatFits`，主线程在 120Hz ProMotion 屏幕上非常容易超过 8.3ms 帧预算，导致肉眼可见的卡顿和跳动。

        1. 第一步：预先缓存已结算回合的解析块与属性字符串
        2. 第二步：在同一次布局周期内保持可见锚点在屏幕上的位置不变
        3. 第三步：流式输出期间如果手指正在交互，绝不把视口拉回底部

        ```typescript
        export function stabilizeScrollAnchor(prevY: number, nextY: number): number {
          const delta = nextY - prevY
          return Math.abs(delta) > 0.5 ? delta : 0
        }
        ```
        """,
    ]

    private static let streamPayload: String = {
        var chunks: [String] = []
        for i in 1...16 {
            chunks.append("## 流式段落 \(i)\n\n这是 Agent 正在实时生成的第 \(i) 段回复内容，包含 `ConversationReader` 和 `TurnView` 的详细说明。用户此时可能会向上滑动查看历史消息，页面绝不应该把用户拉回底部或产生任何抖动。\n\n- 要点 \(i).1：保持当前阅读位置稳定\n- 要点 \(i).2：流式刷新不影响历史回合布局\n\n```swift\nlet step\(i) = \(i) * 2\nprint(step\(i))\n```\n")
        }
        return chunks.joined(separator: "\n")
    }()

    @MainActor private final class Runner {
        let model: PhoneModel
        var detail: NativeJSON
        var revision = 100
        var streamOffset = 80
        var streamTask: Task<Void, Never>?

        init(model: PhoneModel, detail: NativeJSON) {
            self.model = model
            self.detail = detail
        }

        func startStreaming() {
            stopStreaming()
            let bytes = Array(streamPayload.utf8)
            streamTask = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(90))
                    guard let self, !Task.isCancelled else { return }
                    self.streamOffset = min(bytes.count, self.streamOffset + 55)
                    var end = self.streamOffset
                    while end > 0, end < bytes.count, bytes[end] & 0xC0 == 0x80 { end -= 1 }
                    self.revision += 1
                    let text = String(decoding: bytes[..<end], as: UTF8.self)
                    let now = ScrollBench.stamp.string(from: Date())
                    var obj = self.detail.object
                    var summary = self.detail["summary"].object
                    var live = self.detail["summary"]["live"].object
                    summary["updatedAt"] = .string(now)
                    live["lastEventAt"] = .string(now)
                    live["lastOutputAt"] = .string(now)
                    summary["live"] = .object(live)
                    obj["summary"] = .object(summary)
                    obj["liveText"] = .string(text)
                    obj["lastOutputAt"] = .string(now)
                    var sync = self.detail["sync"].object
                    sync["revision"] = .number(Double(self.revision))
                    sync["hostTime"] = .string(now)
                    obj["sync"] = .object(sync)
                    self.detail = .object(obj)
                    self.model.stagePublishedDetail(self.detail, session: ScrollBench.session)
                    if end >= bytes.count { self.streamOffset = 80 }
                }
            }
        }

        func stopStreaming() {
            streamTask?.cancel()
            streamTask = nil
        }

        func findConversationScrollView() -> UIScrollView? {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            var candidates: [UIScrollView] = []
            func walk(_ view: UIView) {
                if let sv = view as? UIScrollView, !(sv is UITextView) {
                    if sv.bounds.height > 250 && sv.contentSize.height > sv.bounds.height * 0.8 {
                        candidates.append(sv)
                    }
                }
                for child in view.subviews { walk(child) }
            }
            for scene in scenes {
                for window in scene.windows where !window.isHidden { walk(window) }
            }
            return candidates.max { ($0.bounds.height * $0.contentSize.height) < ($1.bounds.height * $1.contentSize.height) }
        }

        func visibleTextViews(in scrollView: UIScrollView) -> [(key: String, view: UIView, screenY: CGFloat)] {
            var out: [(String, UIView, CGFloat)] = []
            let viewport = scrollView.bounds
            func walk(_ view: UIView) {
                guard !view.isHidden, view.alpha > 0.01, view.layer.opacity > 0.01 else { return }
                if let tv = view as? UITextView, !tv.text.isEmpty {
                    let frameInScroll = tv.convert(tv.bounds, to: scrollView)
                    if frameInScroll.intersects(viewport), frameInScroll.height > 10 {
                        let screenY = tv.convert(CGPoint.zero, to: scrollView.superview).y
                        let key = String(tv.text.prefix(36))
                        out.append((key, tv, screenY))
                    }
                    return
                }
                for child in view.subviews { walk(child) }
            }
            walk(scrollView)
            return out.sorted { $0.2 < $1.2 }
        }

        func run() async -> [String: Any] {
            guard let sv = findConversationScrollView() else {
                return ["error": "no_scroll_view_found"]
            }

            var results: [String: Any] = [
                "initialContentHeight": Double(sv.contentSize.height.rounded()),
                "viewportHeight": Double(sv.bounds.height.rounded()),
            ]

            // 1. Scroll up from bottom while streaming (small gentle drag steps: 20, 40, 60, 80, 120 pt).
            startStreaming()
            results["drag_up_while_streaming"] = await measureDragUpWhileStreaming(sv)

            // 2. Hold mid-conversation while streaming arrives at bottom.
            results["read_mid_while_streaming"] = await measureReadMidWhileStreaming(sv)

            // 3. Smooth scroll UP through unmeasured lazy turns toward top.
            results["scroll_up_materialize"] = await measureScrollUpMaterialize(sv)

            // 4. Trigger earlier-message prepend while streaming & scrolling near top.
            results["prepend_while_scrolling"] = await measurePrependWhileScrolling(sv)

            // 5. Trigger earlier-message prepend while idle near top (streaming stopped).
            stopStreaming()
            results["prepend_while_idle"] = await measurePrependWhileIdle(sv)

            // 6. Rapid back-and-forth scroll across rich turns (tables, code, prose).
            results["scroll_down_and_up_rich"] = await measureScrollDownAndUpRich(sv)

            // 7. Tap 「回到最新」 from deep in history while live streaming actively grows the tail.
            startStreaming()
            results["jump_to_latest_while_streaming"] = await measureJumpToLatestWhileStreaming(sv)
            stopStreaming()

            return results
        }

        private func waitFrames(_ count: Int, onTick: @escaping (CFTimeInterval) -> Void = { _ in }) async {
            let waiter = FrameDriver(remaining: count, onTick: onTick)
            await waiter.run()
        }

        private func measureDragUpWhileStreaming(_ sv: UIScrollView) async -> [String: Any] {
            // Start at bottom.
            let bottomY = max(-sv.adjustedContentInset.top, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
            sv.setContentOffset(CGPoint(x: 0, y: bottomY), animated: false)
            await waitFrames(15)

            var yankCount = 0
            var maxYank: CGFloat = 0
            var anchorJumps: [CGFloat] = []
            var lastOffsetY = sv.contentOffset.y
            var lastIntendedDelta: CGFloat = 0
            var prevAnchors: [String: CGFloat] = [:]
            var stepIndex = 0

            // Simulate user gently dragging up by 3 pt/frame for 60 frames (~180 pt total) while streaming runs.
            await waitFrames(90) { _ in
                let curOffset = sv.contentOffset.y
                // Detect if something pulled contentOffset.y DOWNWARD (toward bottom) since last frame!
                if stepIndex > 0 {
                    let unexpectedDown = curOffset - lastOffsetY
                    if unexpectedDown > 2.0 {
                        yankCount += 1
                        maxYank = max(maxYank, unexpectedDown)
                    }
                }
                let visible = self.visibleTextViews(in: sv)
                if !prevAnchors.isEmpty {
                    var bestDelta: CGFloat?
                    for item in visible {
                        if let oldY = prevAnchors[item.key] {
                            let expectedY = oldY - lastIntendedDelta
                            let err = abs(item.screenY - expectedY)
                            bestDelta = bestDelta.map { min($0, err) } ?? err
                        }
                    }
                    if let d = bestDelta { anchorJumps.append(d) }
                }
                var map: [String: CGFloat] = [:]
                for item in visible { map[item.key] = item.screenY }
                prevAnchors = map

                if stepIndex < 60 {
                    let nextY = max(-sv.adjustedContentInset.top, sv.contentOffset.y - 3.0)
                    lastIntendedDelta = nextY - sv.contentOffset.y
                    sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: nextY)
                } else {
                    lastIntendedDelta = 0
                }
                lastOffsetY = sv.contentOffset.y
                stepIndex += 1
            }

            return [
                "yankBackCount": yankCount,
                "maxYankBackPt": round1(maxYank),
                "maxAnchorJumpPt": round1(anchorJumps.max() ?? 0),
                "jumpsOver4pt": anchorJumps.filter { $0 > 4 }.count,
            ]
        }

        private func measureReadMidWhileStreaming(_ sv: UIScrollView) async -> [String: Any] {
            let midY = max(-sv.adjustedContentInset.top, sv.contentSize.height - sv.bounds.height - 650)
            sv.setContentOffset(CGPoint(x: 0, y: midY), animated: false)
            await waitFrames(20)

            let startVisible = visibleTextViews(in: sv)
            let anchorKey = startVisible[safe: startVisible.count / 2]?.key ?? startVisible.first?.key
            let anchorStartY = startVisible.first(where: { $0.key == anchorKey })?.screenY

            var prevY = anchorStartY
            var maxJump: CGFloat = 0
            var maxDrift: CGFloat = 0
            var frameTimes: [Double] = []
            var prevTS: CFTimeInterval?

            RenderProbe.start()
            await waitFrames(110) { ts in
                if let p = prevTS { frameTimes.append((ts - p) * 1000) }
                prevTS = ts
                if let anchorKey, let cur = self.visibleTextViews(in: sv).first(where: { $0.key == anchorKey })?.screenY {
                    if let p = prevY { maxJump = max(maxJump, abs(cur - p)) }
                    if let s = anchorStartY { maxDrift = max(maxDrift, abs(cur - s)) }
                    prevY = cur
                }
            }
            RenderProbe.finish(seconds: 1.8, ticks: 20, settledTurns: 12, replyBytes: streamOffset)

            return summarizeFrames(frameTimes, extra: [
                "anchorTracked": anchorKey != nil,
                "maxAnchorJumpPt": round1(maxJump),
                "maxAnchorDriftPt": round1(maxDrift),
            ])
        }

        private func measureScrollUpMaterialize(_ sv: UIScrollView) async -> [String: Any] {
            let startY = max(-sv.adjustedContentInset.top, sv.contentSize.height - sv.bounds.height - 300)
            sv.setContentOffset(CGPoint(x: 0, y: startY), animated: false)
            await waitFrames(15)

            var prevAnchors: [String: CGFloat] = [:]
            var prevContentH = sv.contentSize.height
            var maxAnchorJump: CGFloat = 0
            var totalUnexpectedJump: CGFloat = 0
            var jumpsOver4 = 0
            var contentSizeDeltaSum: CGFloat = 0
            var maxContentSizeJump: CGFloat = 0
            var frameTimes: [Double] = []
            var prevTS: CFTimeInterval?
            var lastIntendedDelta: CGFloat = 0

            await waitFrames(140) { ts in
                if let p = prevTS { frameTimes.append((ts - p) * 1000) }
                prevTS = ts

                let curH = sv.contentSize.height
                let dh = abs(curH - prevContentH)
                if dh > 0.5 {
                    contentSizeDeltaSum += dh
                    maxContentSizeJump = max(maxContentSizeJump, dh)
                }
                prevContentH = curH

                let visible = self.visibleTextViews(in: sv)
                if !prevAnchors.isEmpty {
                    // Pick median error across all surviving visible anchors to ignore a single view leaving/entering.
                    var errs: [CGFloat] = []
                    for item in visible {
                        if let oldY = prevAnchors[item.key] {
                            let expectedY = oldY - lastIntendedDelta
                            errs.append(abs(item.screenY - expectedY))
                        }
                    }
                    errs.sort()
                    if !errs.isEmpty {
                        let med = errs[errs.count / 2]
                        if med > 4 { jumpsOver4 += 1; totalUnexpectedJump += med }
                        maxAnchorJump = max(maxAnchorJump, med)
                    }
                }

                // Capture pre-step screen positions so expectedY = oldY - lastIntendedDelta catches both sync & async jumps.
                var map: [String: CGFloat] = [:]
                for item in visible { map[item.key] = item.screenY }
                prevAnchors = map

                // Drive scroll UP smoothly, stopping well above the earlier-message trigger (keep top > 900).
                let minY = -sv.adjustedContentInset.top + 900
                if sv.contentOffset.y > minY {
                    let nextY = max(minY, sv.contentOffset.y - 26)
                    lastIntendedDelta = nextY - sv.contentOffset.y
                    sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: nextY)
                } else {
                    lastIntendedDelta = 0
                }
            }

            return summarizeFrames(frameTimes, extra: [
                "maxAnchorJumpPt": round1(maxAnchorJump),
                "totalUnexpectedJumpPt": round1(totalUnexpectedJump),
                "jumpsOver4pt": jumpsOver4,
                "contentSizeDeltaSumPt": round1(contentSizeDeltaSum),
                "maxContentSizeJumpPt": round1(maxContentSizeJump),
            ])
        }

        private func isUniqueAnchorKey(_ key: String) -> Bool {
            key.contains("轮问题") || key.contains("回合 #")
        }

        private func measurePrependWhileScrolling(_ sv: UIScrollView) async -> [String: Any] {
            // Materialize the top turn above `nearStart` first so starting at 760 pt does not trigger a pre-test resize clamp.
            sv.setContentOffset(CGPoint(x: 0, y: -sv.adjustedContentInset.top + 700), animated: false)
            await waitFrames(15)
            sv.setContentOffset(CGPoint(x: 0, y: -sv.adjustedContentInset.top + 760), animated: false)
            await waitFrames(10)
            let prependsBefore = model.earlierPrepends

            // Capture a uniquely-identified near-top visible anchor BEFORE scrolling up 400 pt so it stays inside the viewport across the prepend!
            let startVisible = visibleTextViews(in: sv)
            let pickedStart = startVisible.first(where: { $0.screenY >= 24 && $0.screenY <= 340 && $0.key.contains("轮问题") })
                ?? startVisible.first(where: { $0.screenY >= 40 && $0.screenY <= 300 && isUniqueAnchorKey($0.key) })
                ?? startVisible.first(where: { $0.screenY >= 16 && $0.screenY <= 340 && isUniqueAnchorKey($0.key) })
                ?? startVisible.first(where: { $0.screenY >= 80 && $0.screenY <= 260 })
                ?? startVisible.first
            let anchorKey: String? = pickedStart?.key
            let anchorView: UIView? = pickedStart?.view
            var expectedAnchorY: CGFloat? = pickedStart?.screenY
            var prePrependMaxJump: CGFloat = 0
            var maxJumpDuringPrepend: CGFloat = 0
            var maxDriftAfterPrepend: CGFloat = 0
            var finalDrift: CGFloat = 0
            var jumpsOver4 = 0
            var frameTimes: [Double] = []
            var prevTS: CFTimeInterval?
            var step = 0

            await waitFrames(150) { ts in
                if let p = prevTS { frameTimes.append((ts - p) * 1000) }
                prevTS = ts

                // Drive gently upward for first 25 frames to cross nearStart -> loadEarlier().
                var intendedDelta: CGFloat = 0
                if step < 25 {
                    let nextY = max(-sv.adjustedContentInset.top, sv.contentOffset.y - 16)
                    intendedDelta = nextY - sv.contentOffset.y
                    sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: nextY)
                }

                let visible = self.visibleTextViews(in: sv)
                if let key = anchorKey, let exp = expectedAnchorY {
                    let nextExp = exp - intendedDelta
                    expectedAnchorY = nextExp
                    let matched = visible.first(where: { $0.view === anchorView }) ?? visible.first(where: { $0.key == key })
                    if let cur = matched?.screenY {
                        let err = abs(cur - nextExp)
                        maxJumpDuringPrepend = max(maxJumpDuringPrepend, err)
                        finalDrift = err
                        if err > 4 { jumpsOver4 += 1 }
                        if self.model.earlierPrepends > prependsBefore {
                            maxDriftAfterPrepend = max(maxDriftAfterPrepend, err)
                        } else {
                            prePrependMaxJump = max(prePrependMaxJump, err)
                        }
                    } else if self.model.earlierPrepends > prependsBefore {
                        maxJumpDuringPrepend = max(maxJumpDuringPrepend, sv.bounds.height)
                        maxDriftAfterPrepend = max(maxDriftAfterPrepend, sv.bounds.height)
                        finalDrift = sv.bounds.height
                        jumpsOver4 += 1
                    }
                }
                step += 1
            }

            return summarizeFrames(frameTimes, extra: [
                "prependsDelta": model.earlierPrepends - prependsBefore,
                "anchorTracked": anchorKey != nil,
                "anchorKey": anchorKey ?? "",
                "endOffsetY": round1(sv.contentOffset.y),
                "prePrependMaxJumpPt": round1(prePrependMaxJump),
                "finalDriftPt": round1(finalDrift),
                "maxAnchorJumpPt": round1(maxJumpDuringPrepend),
                "maxDriftAfterPrependPt": round1(maxDriftAfterPrepend),
                "jumpsOver4pt": jumpsOver4,
            ])
        }

        private func measurePrependWhileIdle(_ sv: UIScrollView) async -> [String: Any] {
            let prependsBefore = model.earlierPrepends
            let startY = -sv.adjustedContentInset.top + 720
            sv.setContentOffset(CGPoint(x: 0, y: startY), animated: false)
            await waitFrames(25)

            let startVisible = visibleTextViews(in: sv)
            let anchor = startVisible.first(where: { $0.screenY >= 80 && $0.screenY <= 520 && isUniqueAnchorKey($0.key) })
                ?? startVisible[safe: startVisible.count / 2]
                ?? startVisible.first
            let anchorKey = anchor?.key
            let anchorStartY = anchor?.screenY

            var maxJump: CGFloat = 0
            var finalDrift: CGFloat = 0
            var jumpsOver4 = 0
            var frameTimes: [Double] = []
            var prevTS: CFTimeInterval?
            var triggered = false

            await waitFrames(110) { ts in
                if let p = prevTS { frameTimes.append((ts - p) * 1000) }
                prevTS = ts
                if !triggered {
                    triggered = true
                    Task { await self.model.loadEarlier() }
                }
                if let key = anchorKey, let startY = anchorStartY {
                    if let cur = self.visibleTextViews(in: sv).first(where: { $0.key == key })?.screenY {
                        let err = abs(cur - startY)
                        maxJump = max(maxJump, err)
                        finalDrift = err
                        if err > 4 { jumpsOver4 += 1 }
                    } else if self.model.earlierPrepends > prependsBefore {
                        maxJump = max(maxJump, sv.bounds.height)
                        finalDrift = sv.bounds.height
                        jumpsOver4 += 1
                    }
                }
            }

            return summarizeFrames(frameTimes, extra: [
                "prependsDelta": model.earlierPrepends - prependsBefore,
                "anchorTracked": anchorKey != nil,
                "endOffsetY": round1(sv.contentOffset.y),
                "maxAnchorJumpPt": round1(maxJump),
                "finalDriftPt": round1(finalDrift),
                "jumpsOver4pt": jumpsOver4,
            ])
        }

        private func measureScrollDownAndUpRich(_ sv: UIScrollView) async -> [String: Any] {
            var frameTimes: [Double] = []
            var prevTS: CFTimeInterval?
            var prevAnchors: [String: CGFloat] = [:]
            var lastIntendedDelta: CGFloat = 0
            var maxJump: CGFloat = 0
            var jumpsOver4 = 0
            var step = 0

            await waitFrames(160) { ts in
                if let p = prevTS { frameTimes.append((ts - p) * 1000) }
                prevTS = ts

                let visible = self.visibleTextViews(in: sv)
                if !prevAnchors.isEmpty {
                    var errs: [CGFloat] = []
                    for item in visible {
                        if let oldY = prevAnchors[item.key] {
                            errs.append(abs(item.screenY - (oldY - lastIntendedDelta)))
                        }
                    }
                    errs.sort()
                    if !errs.isEmpty {
                        let med = errs[errs.count / 2]
                        maxJump = max(maxJump, med)
                        if med > 4 { jumpsOver4 += 1 }
                    }
                }

                var map: [String: CGFloat] = [:]
                for item in visible { map[item.key] = item.screenY }
                prevAnchors = map

                let minY = -sv.adjustedContentInset.top + 600
                let maxY = max(minY, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
                let delta: CGFloat = step < 80 ? 38 : -38
                let nextY = min(maxY, max(minY, sv.contentOffset.y + delta))
                lastIntendedDelta = nextY - sv.contentOffset.y
                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: nextY)
                step += 1
            }

            return summarizeFrames(frameTimes, extra: [
                "maxAnchorJumpPt": round1(maxJump),
                "jumpsOver4pt": jumpsOver4,
            ])
        }

        private func findStabilizer(in sv: UIScrollView) -> ConversationScrollStabilizer? {
            func walk(_ view: UIView) -> ConversationScrollStabilizer? {
                if let host = view as? ScrollViewStabilizerHost.HostView, let stab = host.stabilizer {
                    return stab
                }
                for child in view.subviews {
                    if let found = walk(child) { return found }
                }
                return nil
            }
            return walk(sv)
        }

        private func measureJumpToLatestWhileStreaming(_ sv: UIScrollView) async -> [String: Any] {
            // Scroll 6 screens up into history so reading mode and the floating 「回到最新」 state engage.
            let historyY = max(-sv.adjustedContentInset.top + 1200, sv.contentSize.height - sv.bounds.height * 6.5)
            let stabilizer = findStabilizer(in: sv)
            stabilizer?.setAway(true)
            sv.setContentOffset(CGPoint(x: 0, y: historyY), animated: false)
            await waitFrames(15)

            let wasAway = stabilizer?.isAway == true
            stabilizer?.jumpToBottom(animated: true)

            var frameTimes: [Double] = []
            var prevTS: CFTimeInterval?
            await waitFrames(30) { ts in
                if let p = prevTS { frameTimes.append((ts - p) * 1000) }
                prevTS = ts
            }
            let maxY = max(-sv.adjustedContentInset.top, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
            let finalGap = max(0, maxY - sv.contentOffset.y)
            return summarizeFrames(frameTimes, extra: [
                "wasAway": wasAway,
                "returnedToFollow": stabilizer?.isAway == false,
                "finalGapPt": round1(finalGap),
            ])
        }

        private func summarizeFrames(_ times: [Double], extra: [String: Any]) -> [String: Any] {
            let sorted = times.sorted()
            func pct(_ p: Double) -> Double {
                guard !sorted.isEmpty else { return 0 }
                return round1(sorted[min(sorted.count - 1, Int(Double(sorted.count - 1) * p))])
            }
            var out = extra
            out["frames"] = sorted.count
            out["p50FrameMs"] = pct(0.5)
            out["p95FrameMs"] = pct(0.95)
            out["maxFrameMs"] = round1(sorted.last ?? 0)
            out["hitchesOver22ms"] = sorted.filter { $0 > 22 }.count
            out["hitchesOver36ms"] = sorted.filter { $0 > 36 }.count
            return out
        }

        private func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
        private func round1(_ v: CGFloat) -> Double { (Double(v) * 10).rounded() / 10 }
    }

    @MainActor private final class FrameDriver: NSObject {
        private var remaining: Int
        private let onTick: (CFTimeInterval) -> Void
        private var link: CADisplayLink?
        private var continuation: CheckedContinuation<Void, Never>?

        init(remaining: Int, onTick: @escaping (CFTimeInterval) -> Void) {
            self.remaining = remaining
            self.onTick = onTick
        }

        func run() async {
            await withCheckedContinuation { cont in
                self.continuation = cont
                let dl = CADisplayLink(target: self, selector: #selector(step(_:)))
                dl.add(to: .main, forMode: .common)
                self.link = dl
            }
        }

        @objc private func step(_ link: CADisplayLink) {
            onTick(link.timestamp)
            remaining -= 1
            if remaining <= 0 {
                link.invalidate()
                self.link = nil
                let cont = continuation
                continuation = nil
                cont?.resume()
            }
        }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
