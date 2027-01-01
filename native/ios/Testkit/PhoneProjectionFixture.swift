import Foundation
import LatchNativeCore
import Security

/** Reads synthetic Host JSON through the App's own projections, and answers in plain values the test can compare. */
func phoneProjectionFixture(_ input: [String: Any]) throws -> [String: Any] {
    if let cases = input["nativeJsonCases"] as? [String] {
        return ["decoded": cases.map { (try? NativeJSON.decode(Data($0.utf8))) != nil }]
    }
    if let cases = input["storedSizes"] as? [String] {
        return ["stored": cases.map { (try? NativeJSON.decode(Data($0.utf8)).stored().count) ?? -1 }]
    }
    // Each piece is a whole Host answer, so the script as a whole may be larger than one answer.
    if let script = input["earlierScript"] as? [String: Any] { return try earlierMessagesFixture(script) }
    if input["invariantsProperty"] != nil { return try invariantsPropertyFixture() }
    if let probe = input["transportCompression"] as? [String: Any] { return try transportCompressionFixture(probe) }
    let value = try NativeJSON.decode(JSONSerialization.data(withJSONObject: input))
    if case let .array(cases) = value["questionFields"] {
        return ["accepted": cases.map { item in
            PhoneQuestionField.problem(item, chosen: item["optionIds"].array.count, text: item["text"].string ?? "") == nil
        }]
    }
    if case let .array(cases) = value["questionRecords"] {
        return ["records": cases.map { message -> Any in
            guard let record = PhoneQuestionRecord(asked: message) ?? PhoneQuestionRecord(reply: message) else {
                return PhoneConversation.withoutCode(message["text"].string ?? "")
            }
            return ["words": record.words, "text": record.text, "rows": record.rows.map { row -> [String: Any] in
                switch row.answer {
                case let .given(answer): ["title": row.title, "answer": answer]
                case .skipped: ["title": row.title, "skipped": true]
                case let .open(options): ["title": row.title, "options": options]
                }
            }] as [String: Any]
        }]
    }
    if case let .array(cases) = value["forkAccountCases"] {
        let fork = PhoneForkDraft(taskId: "source", upToMessageId: "turn", title: "Source", turn: 1)
        return ["choices": cases.map { item in
            let catalog = item["catalog"]
            let choice = fork.choice(catalog, source: item["source"])
            return ["harnessId": choice.harnessId ?? "", "blocker": PhoneStart.blocker(catalog, choice: choice) ?? ""]
        }]
    }
    if case let .array(cases) = value["startPermissionCases"] {
        return ["answers": try cases.map { item -> [String: Any] in
            let catalog = item["catalog"], harness = PhoneStart.harness(catalog, item["harnessId"].string)
            var choice = PhoneStartChoice(harnessId: item["harnessId"].string, workspaceId: item["workspaceId"].string)
            if let value = item["ownModel"].string { choice.ownModel = PhoneStart.ownModels(harness).first { $0.value == value } }
            if let service = item["service"].string { choice.model = PhoneStart.models(catalog).first { $0.model == service } }
            choice.permission = item["permission"].string
            let view = PhoneStart.permission(catalog, choice: choice, carried: item["carried"].string,
                standard: item["standard"].bool, elevated: item["elevated"].bool)
            var sent = choice
            sent.permission = view.chosen
            var answer: [String: Any] = [
                "label": view.label, "amber": view.amber, "own": view.ownSetting ?? "", "chosen": view.chosen ?? "",
                "rows": (view.control?.rows ?? []).map { [$0.value, $0.name, view.unavailable[$0.value] ?? "", $0.current ? "current" : $0.more ? "more" : ""] },
                "fields": try JSONSerialization.jsonObject(with: NativeJSON.object(PhoneStart.newSessionFields(catalog, choice: sent, prompt: "x")).encoded()),
                "commands": try JSONSerialization.jsonObject(with: NativeJSON.object(PhoneStart.commandCatalogueFields(catalog, choice: sent)).encoded()),
            ]
            if item["source"] != .null {
                let fork = PhoneForkDraft(taskId: "source", upToMessageId: "turn", title: "Source", turn: 1)
                let plan = fork.plan(catalog, source: item["source"], choice: sent)
                answer["fork"] = try JSONSerialization.jsonObject(with: NativeJSON.object(fork.fields(catalog, plan: plan, prompt: "x")).encoded())
                answer["forkMissed"] = plan.missed
            }
            return answer
        }]
    }
    if let id = value["accountHarness"].string {
        let catalog = value["catalog"], harness = PhoneStart.harness(catalog, id)
        var choice = PhoneStartChoice(harnessId: id)
        let models = PhoneStart.ownModels(harness)
        choice.ownModel = models.last
        let thinking = PhoneStart.ownThinking(harness, model: choice.ownModel)
        choice.ownThinking = thinking.last
        let start = PhoneStart.newSessionFields(catalog, choice: choice, prompt: "test")
        let fork = PhoneForkDraft(taskId: "source", upToMessageId: "turn", title: "Source", turn: 1)
        let plan = fork.plan(catalog, source: value["source"], choice: choice)
        let forked = fork.fields(catalog, plan: plan, prompt: "test")
        choice.ownModel = models.first
        let nextModel = PhoneStart.newSessionFields(catalog, choice: choice, prompt: "test")
        let thinkingAfterModelChange = PhoneStart.ownThinking(harness, model: choice.ownModel)
        choice.ownThinking = thinkingAfterModelChange.last
        choice.harnessId = value["otherHarness"].string
        let next = PhoneStart.newSessionFields(catalog, choice: choice, prompt: "test")
        return ["models": models.map(\.value), "start": try JSONSerialization.jsonObject(with: NativeJSON.object(start).encoded()),
            "thinking": thinking.map(\.value), "fork": try JSONSerialization.jsonObject(with: NativeJSON.object(forked).encoded()),
            "nextModel": try JSONSerialization.jsonObject(with: NativeJSON.object(nextModel).encoded()),
            "thinkingAfterModelChange": thinkingAfterModelChange.map(\.value),
            "other": try JSONSerialization.jsonObject(with: NativeJSON.object(next).encoded()),
            "thinkingAfterAccountChange": PhoneStart.ownThinking(PhoneStart.harness(catalog, choice.harnessId), model: choice.ownModel).map(\.value),
            "projectRoutes": [id, choice.harnessId].map { PhoneStart.newSessionModel(catalog, harnessId: $0, workspaceId: "project")?.model ?? "own" },
            "limits": PhoneUsage.quotaPage(catalog, now: Date()).blocks.map { [$0.id, $0.name] },
            "widget": PhoneQuotaWidget.shelf(catalog, now: Date())["harnesses"].array.map { [$0["id"].string ?? "", PhoneStart.engineName($0)] }]
    }
    if value["newSessionDraftCases"] != .null {
        let catalog = value["catalog"]
        let models = PhoneStart.models(catalog)
        let reasoner = models.first { $0.model == "deepseek-reasoner" }!
        let reasonerHigh = reasoner.withEffort("high")
        let chat = models.first { $0.model == "deepseek-chat" }!
        let claude = models.first { $0.model == "claude-sonnet" }!
        let switchedCompat = PhoneStart.switchServiceModel(catalog, from: reasonerHigh, to: claude)
        let switchedIncompat = PhoneStart.switchServiceModel(catalog, from: reasonerHigh, to: chat)

        // Start in chat-only mode on built-in Harness, then switch to project-only Codex, then back to built-in.
        var standardChoice = PhoneStartChoice(harnessId: "standard", workspaceId: nil, model: reasonerHigh)
        standardChoice.permission = "standard"
        let toCodex = PhoneStart.reconciledChoice(catalog, current: standardChoice, remembered: nil, to: "codex")
        var customizedCodex = toCodex
        let codexHarness = PhoneStart.harness(catalog, "codex")
        customizedCodex.ownModel = PhoneStart.ownModels(codexHarness).first { $0.value == "gpt-5" }
        customizedCodex.ownThinking = PhoneStart.ownThinking(codexHarness, model: customizedCodex.ownModel).first { $0.value == "high" }
        customizedCodex.permission = "read-only"

        let backToStandard = PhoneStart.reconciledChoice(catalog, current: customizedCodex, remembered: standardChoice, to: "standard")
        let backToCodex = PhoneStart.reconciledChoice(catalog, current: backToStandard, remembered: customizedCodex, to: "codex")

        // Stale effort on a model that does not declare it must be stripped by newSessionFields.
        var staleEffortChoice = PhoneStartChoice(harnessId: "standard", workspaceId: "proj-a", model: chat.withEffort("high"))
        let sanitizedFields = PhoneStart.newSessionFields(catalog, choice: staleEffortChoice, prompt: "hello")
        staleEffortChoice.model = reasonerHigh
        let validEffortFields = PhoneStart.newSessionFields(catalog, choice: staleEffortChoice, prompt: "hello")

        // Default thinking label on external Harness.
        let codexDefaultThinking = PhoneStart.ownThinkingDefaultName(codexHarness, model: nil) ?? ""

        // Stale remembered choice against reduced catalog must drop removed model/thinking cleanly.
        let reducedCatalog = value["reducedCatalog"]
        let reconciledReduced = PhoneStart.reconciledChoice(reducedCatalog, current: backToStandard, remembered: customizedCodex, to: "codex")

        return [
            "sameModelIgnoresEffort": reasoner.sameModel(as: reasonerHigh),
            "serviceThinking": PhoneStart.serviceThinking(catalog, model: reasoner),
            "serviceThinkingLabels": PhoneStart.serviceThinking(catalog, model: reasoner).map(PhoneStart.serviceThinkingLabel),
            "switchedCompatEffort": switchedCompat.effort ?? "",
            "switchedIncompatEffort": switchedIncompat.effort ?? "",
            "toCodexWorkspace": toCodex.workspaceId ?? "",
            "backToStandardModel": backToStandard.model?.model ?? "",
            "backToStandardEffort": backToStandard.model?.effort ?? "",
            "backToCodexModel": backToCodex.ownModel?.value ?? "",
            "backToCodexThinking": backToCodex.ownThinking?.value ?? "",
            "backToCodexPermission": backToCodex.permission ?? "",
            "codexDefaultThinking": codexDefaultThinking,
            "sanitizedFields": try JSONSerialization.jsonObject(with: NativeJSON.object(sanitizedFields).encoded()),
            "validEffortFields": try JSONSerialization.jsonObject(with: NativeJSON.object(validEffortFields).encoded()),
            "reconciledReducedModel": reconciledReduced.ownModel?.value ?? "",
            "reconciledReducedThinking": reconciledReduced.ownThinking?.value ?? "",
        ]
    }
    if case let .array(cases) = value["inboxAttentionCases"] {
        return ["answers": cases.map { item -> [String: Any] in
            let snapshot = item["snapshot"], approvals = PhoneSessions.listedApprovals(snapshot)
            let shelves = PhoneSessions.shelves(in: snapshot, teamsVisible: false, archived: item["archived"].bool, query: item["query"].string ?? "")
            let rows = shelves.flatMap { shelf in shelf.rows.map { row -> [String] in
                let approval = approvals.contains(row.id)
                let status = PhoneSessions.rowStatus(row.task, frozen: item["offline"].bool, listedApproval: approval)
                let mark = PhoneSessions.mark(status, unread: false)
                return [shelf.id, row.id, mark.map { String(describing: $0) } ?? "",
                    PhoneSessions.waitWords(row.task, listedApproval: approval) ?? "", PhoneSessions.unknownWords(row.task) ?? ""]
            } }
            return ["rows": rows, "code": PhoneTabs.waitingCount(snapshot, space: .code), "total": PhoneTabs.waitingCount(snapshot),
                "codeDot": PhoneTabs.codeDot(snapshot, current: .settings), "agentsDot": PhoneTabs.agentsDot(snapshot, current: .settings)]
        }]
    }
    if case let .array(cases) = value["inboxStatusCases"] {
        return ["answers": cases.map { item -> [String: Any] in
            let task = item["task"], frozen = item["offline"].bool, listedApproval = item["listedApproval"].bool
            let status = PhoneSessions.rowStatus(task, frozen: frozen, listedApproval: listedApproval)
            let line = PhoneSessions.inboxStatus(task, status: status, frozen: frozen, listedApproval: listedApproval)
            let mark = PhoneSessions.mark(status, unread: false, unknownChecked: PhoneSessions.unknownResultsChecked(task))
            return [
                "row": line?.text ?? "", "hint": line?.accessibilityHint ?? "", "tone": line.map { String(describing: $0.tone) } ?? "",
                "mark": mark.map { String(describing: $0) } ?? "",
                "detail": PhoneConversation.runEnd(task, engine: "Codex")?.text ?? "",
                "canCheckOnComputer": PhoneSessions.canCheckOnComputer(task),
                "approvalFirst": PhoneSessions.presentsApprovalFirst(task, detail: item["detail"]),
            ]
        }]
    }
    if case let .array(cases) = value["teamShelfCases"] {
        let answers = cases.map { item -> [String: Any] in
            var snapshot = item["snapshot"]
            if item["closed"].bool { snapshot = PhoneAgents.withoutPrivate(snapshot) }
            if item["offline"].bool { snapshot = PhoneSessions.withoutTeams(snapshot) }
            if let id = item["detail"]["summary"]["id"].string {
                snapshot = PhoneSessions.projectingCurrentSummary(snapshot: snapshot, detail: item["detail"], sessionId: id, cached: false)
            }
            let tasks = snapshot["tasks"].array
            let teamsVisible = !item["closed"].bool && !item["offline"].bool && !item["readingTeams"].bool
            let visible = PhoneSessions.shelves(in: snapshot, teamsVisible: teamsVisible, archived: item["archived"].bool, query: item["query"].string ?? "")
            return ["rows": visible.flatMap { shelf in shelf.rows.map { row -> [String: Any] in
                ["shelf": shelf.id, "id": row.id, "parent": row.parentId ?? "", "count": row.memberCount, "last": row.isLastMember]
            } }, "hasTeams": snapshot.object["teams"] != nil, "linked": tasks.filter { $0["teamOf"] != .null }.compactMap { $0["id"].string }]
        }
        return ["answers": answers]
    }
    if case let .array(cases) = value["submissionCases"] {
        let answers = try cases.map { item -> [String] in
            let request = try NativePendingWrite(method: .post, path: "/link/api/tasks/selected/prompt", fields: item["fields"].object,
                requestId: "fixture-request-id")
            let detail = item["detail"], pending = item["pending"].bool ? [request] : []
            let submission = PhoneSubmittingPrompt(requestId: item["active"].bool ? request.requestId : nil, pending: pending,
                session: item["session"].string ?? "selected", detail: detail)
            let turns = PhoneConversation.turns(PhoneConversation.rendered(detail))
            let live = PhoneConversation.liveTurn(last: turns.last, running: true, summary: detail["summary"], submitting: submission)
            return [submission?.showsDraft == true ? submission?.text ?? "" : "", submission?.awaitingEcho == true ? submission?.status ?? "" : "", live?.id ?? ""]
        }
        return ["answers": answers]
    }
    if case let .array(cases) = value["runStatusCases"], let now = PhoneTime.parse(value["hostNow"]) {
        return ["answers": cases.map { item -> [String: Any] in
            let detail = item["detail"], stopping = item["stopping"].bool
            let waiting = PhoneConversation.turns(PhoneConversation.rendered(detail)).last.map(PhoneConversation.waitingForReply) ?? true
            let status = PhoneConversation.runStatus(detail, stopping: stopping, engine: "Codex", hostNow: now, waitingForReply: waiting)
            let helper = PhoneHelperSpeech.status(detail, stopping: stopping, engine: "Codex", hostNow: now, waitingForReply: waiting)
            var row = ["text": status.text, "helper": helper.text, "tone": "\(status.tone)",
                       "topic": PhoneAgentChat.topicWords(detail["summary"], frozen: false) ?? ""]
            row["clock"] = status.clock
            return row
        }]
    }
    if let readings = input["transcriptFrames"] as? [[String: Int]] {
        var prior: PhoneTranscriptFrame?, away = false
        var fill = [Int]()
        let positions = try readings.map { reading -> [Bool] in
            guard let height = reading["height"], let viewport = reading["viewport"], let offset = reading["offset"] else {
                throw NativeFailure.invalidRecord
            }
            let frame = PhoneTranscriptFrame(contentHeight: CGFloat(height), viewportHeight: CGFloat(viewport), offset: CGFloat(offset))
            if frame.needsHistory { fill.append(height) }
            let phase = reading["drag"].map { $0 == 1 }
            let position = frame.position(after: prior, away: away, scrolling: phase)
            prior = frame; away = position.away
            return [position.away, position.followEnd]
        }
        return ["positions": positions, "fill": fill]
    }
    if case let .string(text) = value["pageText"], let length = value["pageLength"].integer, length > 0 && length <= 16_000 {
        let limit = Int(length)
        func pages(from cursor: PhoneTranscriptTextPage.Cursor, backwards: Bool) -> [String] {
            var page = PhoneTranscriptTextPage(text, at: cursor, limit: limit), result = [String(page.text)]
            while let next = backwards ? page.earlier : page.later {
                page = PhoneTranscriptTextPage(text, at: next, limit: limit)
                result.append(String(page.text))
            }
            return result
        }
        let last = PhoneTranscriptTextPage(text, at: .last, limit: limit)
        let anchored = last.earlier.map { PhoneTranscriptTextPage(text + "!", at: $0, limit: limit).text }
        return ["forwards": pages(from: .first, backwards: false), "backwards": pages(from: .last, backwards: true),
                "afterAppend": String(anchored ?? "")]
    }
    if case let .array(cases) = value["conversationFindCases"] {
        var finder = PhoneConversationFinder()
        return ["hits": cases.map { item in
            let turns = PhoneConversation.turns(PhoneConversation.rendered(item["detail"]))
            return finder.find(item["query"].string ?? "", in: turns).map { hit -> [String: Any] in
                let message: String? = if case let .message(id) = hit.id { id } else { nil }
                return ["message": message ?? "", "turn": hit.turnId, "number": hit.turnNumber, "prompt": hit.prompt,
                    "before": hit.before, "match": hit.match, "after": hit.after]
            }
        }]
    }
    if let session = value["chatHistorySession"].string {
        let turns = PhoneConversation.turns(value["messages"].array)
        return ["sources": PhoneConversation.historySources(turns, session: session).mapValues { rows in
            rows.map { ["id": $0.id, "turn": $0.turnId, "excerpt": $0.excerpt] }
        }]
    }
    if case let .array(cases) = value["projectViewMarks"] {
        var records = PhoneProjectMarks()
        return ["marks": cases.map { item -> [String: Any] in
            let snapshot = item["snapshot"], project = item["project"].string ?? ""
            let proof = PhoneProjectActivity.markTimestamp(snapshot, project: project)
            if let proof, let marked = records.marking(project, at: proof) { records = marked }
            let mark = records.time(for: project)
            let view = PhoneProjectActivity.view(snapshot, project: project, filter: .marked,
                hostNow: PhoneTime.parse(snapshot["hostTime"]) ?? Date(), mark: mark)
            return ["proof": proof ?? "", "mark": mark.map { ISO8601DateFormatter().string(from: $0) } ?? "",
                "rows": view.rows.map(\.id)]
        }]
    }
    if case let .array(cases) = value["projectActivity"] {
        return ["activity": cases.map { item -> [String: Any] in
            let snapshot = item["snapshot"]
            let filter = item["filter"].string.flatMap(PhoneProjectActivity.Filter.init) ?? .all
            let view = PhoneProjectActivity.view(snapshot, project: item["project"].string ?? "", filter: filter,
                hostNow: PhoneTime.parse(item["now"]) ?? .distantPast, page: Int(clamping: item["page"].integer ?? 0))
            var cache = PhoneProjectActivity.SourceCache()
            let previous = item["previous"]
            cache.observe(previous["messages"], replacing: .null)
            _ = cache.sources(previous["snapshot"])
            cache.observe(item["messages"], replacing: previous["messages"])
            cache.updateList(snapshot, replacing: previous["snapshot"])
            let sources = cache.sources(snapshot)
            if item["inspect"].bool {
                return ["inspected": sources.mapValues { rows in
                    rows.inspected.mapValues { record -> [String: Any] in ["part": record.part, "changed": record.changed] }
                }]
            }
            return [
                "rows": view.rows.map(\.id),
                "hasMore": view.hasMore,
                "sources": sources.mapValues { source in ["titles": source.rows.map(\.title), "partial": source.partial, "missing": source.hasMissing] }
            ]
        }]
    }
    if case let .array(snapshots) = value["projectQuestionRecipients"] {
        return ["recipients": snapshots.map { snapshot in
            PhoneProjectActivity.questionRecipients(snapshot).map { [$0.id, $0.name] }
        }]
    }
    if case let .array(cases) = value["bodyAvailability"] {
        return ["allowed": cases.map { PhoneSessions.mayReadBody(snapshot: $0, sessionId: "selected") }]
    }
    if case let .array(cases) = value["currentSummaryCases"] {
        return ["current": cases.map { item in
            let summary = PhoneSessions.currentSummary(snapshot: item["snapshot"], detail: item["detail"], sessionId: item["sessionId"].string, cached: item["cached"].bool)
            return summary["title"].string ?? "none"
        }]
    }
    if case let .array(cases) = value["projectedSummaryCases"] {
        return ["projected": cases.map { item -> [String: Any] in
            let snapshot = PhoneSessions.projectingCurrentSummary(snapshot: item["snapshot"], detail: item["detail"], sessionId: item["sessionId"].string, cached: item["cached"].bool)
            let changed = PhoneSessions.projectedCurrentSummary(snapshot: item["snapshot"], detail: item["detail"], sessionId: item["sessionId"].string, cached: item["cached"].bool) != nil
            return ["revision": snapshot["revision"].integer ?? 0, "tasks": snapshot["tasks"].array.compactMap { $0["title"].string },
                "face": "\(PhoneAgents.face(snapshot, id: "helper", available: true))", "changed": changed]
        }]
    }
    if case let .array(steps) = value["shelfDisclosure"] {
        let shelves = PhoneSessions.shelves(tasks: value["tasks"].array, workspaces: value["workspaces"].array, query: value["query"].string ?? "")
        var disclosure = PhoneShelfDisclosure()
        let collapsed = steps.map { step in
            let shelf = step["shelf"].string ?? "", computer = step["computer"].string ?? ""
            if case let .bool(forced) = step["setCollapsed"] {
                disclosure.setCollapsed(shelf, computer: computer, collapsed: forced)
            } else if step["toggle"].bool {
                disclosure.toggle(shelf, computer: computer)
            }
            return disclosure.isCollapsed(shelf, computer: computer, filtering: step["filtering"].bool)
        }
        return ["collapsed": collapsed, "shelves": shelves.map { ["id": $0.id, "tasks": $0.tasks.compactMap { $0["id"].string }] }]
    }
    if case let .array(cases) = value["turnFilesCases"] {
        return ["results": cases.map { item -> [String: Any] in
            let detail = item["detail"]
            let scope = PhoneFileScope(detail["summary"])
            let turns = PhoneConversation.turns(PhoneConversation.rendered(detail))
            let perTurn = turns.map { turn -> [String: Any] in
                let files = PhoneConversation.turnFiles(turn, scope: scope)
                return [
                    "summary": files.summary.files.map { ["id": $0.id, "path": $0.path, "deleted": $0.deleted, "add": $0.add ?? -1, "del": $0.del ?? -1] as [String: Any] },
                    "produced": files.produced.map { ["id": $0.id, "path": $0.path, "fileName": $0.fileName, "folderPath": $0.folderPath ?? "", "kind": $0.kind ?? "", "size": $0.size.map { Int($0) } ?? -1, "gitIgnored": $0.gitIgnored] as [String: Any] },
                    "onlyProduced": files.onlyProduced,
                    "partial": files.partial,
                    "ignoredCount": files.ignoredProducedCount,
                    "isEmpty": files.isEmpty,
                ]
            }
            let sessionFiles = PhoneConversation.sessionFiles(turns: turns, scope: scope).map(\.path)
            let formattedSizes = item["sizes"].array.compactMap { $0.integer }.map(PhoneConversation.formatByteSize)
            return ["turns": perTurn, "sessionFiles": sessionFiles, "sizes": formattedSizes]
        }]
    }
    if case let .array(cases) = value["foldSummaryCases"] {
        return [
            "collapsible": value["shelfIds"].array.compactMap { $0.string }.map(PhoneSessions.isCollapsibleShelf),
            "summaries": cases.map { item -> Any in
                let approvals = Set(item["approvals"].array.compactMap { $0.string })
                let unreadIds = Set(item["unread"].array.compactMap { $0.string })
                guard let summary = PhoneSessions.foldSummary(
                    tasks: item["tasks"].array,
                    frozen: item["frozen"].bool,
                    listedApprovals: approvals,
                    unread: { unreadIds.contains($0["id"].string ?? "") }
                ) else { return NSNull() }
                return ["mark": "\(summary.mark)", "words": summary.words]
            },
        ]
    }
    if case let .array(cases) = value["stableOrderCases"] {
        return [
            "shelves": cases.map { item -> [[String: Any]] in
                let shelves = PhoneSessions.shelves(
                    tasks: item["tasks"].array,
                    workspaces: item["workspaces"].array,
                    query: item["query"].string ?? "",
                    approvals: Set(item["approvals"].array.compactMap { $0.string })
                )
                return shelves.map { ["id": $0.id, "ids": $0.tasks.compactMap { $0["id"].string }] }
            },
            "sameRow": value["sameRowPairs"].array.map { pair -> Bool in
                PhoneSessions.sameVisibleRow(pair["left"], pair["right"])
            },
        ]
    }
    let hostNow = PhoneTime.parse(value["hostNow"]) ?? Date()
    func words(_ status: PhoneRowStatus) -> String {
        switch status {
        case .waiting: "waiting"; case .silent: "silent"; case .stopping: "stopping"; case .running: "running"; case .failed: "failed"
        case let .ended(word, unknown): "ended:\(word):\(unknown)"; case .frozen: "frozen"; case .read: "read"; case .unknown: "unknown"
        }
    }
    let tasks = value["tasks"].array, workspaces = value["workspaces"].array, catalog = value["catalog"], detail = value["detail"]
    let turns = PhoneConversation.turns(PhoneConversation.rendered(detail))
    func item(_ work: PhoneWorkItem) -> String {
        switch work {
        case let .tool(message): let label = PhoneConversation.toolLabel(message); return [label.verb, label.object].compactMap { $0 }.joined(separator: " ")
        case .thinking: return "thinking"
        case let .run(items): return "run:" + PhoneWorkRuns.words(PhoneWorkRuns.tools(items))
        }
    }
    func block(_ value: PhoneTurnBlock) -> Any {
        switch value {
        case let .work(_, items): return ["work": items.map(item)]
        case let .prose(message): return ["prose": message["text"].string ?? ""]
        case let .note(message): return [message["steered"].bool ? "steer" : "note": message["text"].string ?? ""]
        case let .ui(message): return ["ui": message["tool"]["ui"]["title"].string ?? message["tool"]["mcpApp"]["title"].string ?? ""]
        }
    }
    let choice = PhoneStart.defaults(catalog)
    func fieldValue(_ json: NativeJSON) throws -> Any { try JSONSerialization.jsonObject(with: json.encoded(), options: .fragmentsAllowed) }
    let status = PhoneConversation.runStatus(detail, stopping: value["stopping"].bool, engine: "Codex", hostNow: hostNow,
        waitingForReply: turns.last.map(PhoneConversation.waitingForReply) ?? true)
    let subtitle = PhoneConversation.subtitle(detail, engine: "Codex")
    let delivered = PhoneConversation.turns(value["delivered"]["messages"].array)
    func hours(_ count: Double) -> Date { hostNow.addingTimeInterval(count * -3600) }
    func ended(_ end: PhoneRunEnd?) -> Any { end.map { ["failed": $0.failed, "text": $0.text, "unknown": $0.unknown] as [String: Any] } ?? NSNull() }
    return [
        "sameScope": PhoneFileScope(value["scopes"].array.first ?? .null) == PhoneFileScope(value["scopes"].array.last ?? .null),
        "parsed": value["stamps"].array.map { PhoneTime.parse($0)?.timeIntervalSince1970 ?? -1 },
        "confirmed": [PhoneTime.message(hostNow, now: hostNow) == PhoneTime.clock(hostNow), PhoneTime.message(hours(24), now: hostNow).hasPrefix("昨天"), PhoneTime.message(hours(96), now: hostNow).contains("月")],
        "clocks": [PhoneTime.runClock(seconds: 47), PhoneTime.runClock(seconds: 723), PhoneTime.runClock(seconds: 3723)],
        "durations": [0.5, 1.25, 12, 133, 3720].map { PhoneTime.duration(seconds: $0) ?? "" },
        "runEnds": value["runEnds"].array.map { ended(PhoneConversation.runEnd($0, engine: "Codex")) },
        "outcomes": value["statuses"].array.compactMap { status in delivered.first.map { PhoneConversation.outcome($0, latestStatus: status.string) } },
        "delivery": delivered.first.flatMap { PhoneConversation.delivery(value["delivered"], turn: $0) } ?? "",
        "hasFiles": [PhoneConversation.hasFiles(detail), PhoneConversation.hasFiles(value["delivered"])],
        "promptTooLong": [String(repeating: "a", count: 16_001), "\u{feff}" + String(repeating: "🙂", count: 8_000) + "\n",
                         String(repeating: "🙂", count: 8_001), "[引用回复 s/m@0]\n> " + String(repeating: "x", count: 15_995)]
            .map { PhoneConversation.promptLengthIssue($0) != nil },
        "noteTooLong": [PhoneConversation.rejectionNoteTooLong(String(repeating: "字", count: 500)), PhoneConversation.rejectionNoteTooLong(String(repeating: "字", count: 501)), PhoneConversation.rejectionNoteTooLong(" " + String(repeating: "字", count: 500) + "\n")],
        "faceId": [("com.apple.LocalAuthentication", -2), ("com.apple.LocalAuthentication", -4), ("com.apple.LocalAuthentication", -1), (kCFErrorDomainOSStatus as String, -128), (kCFErrorDomainOSStatus as String, -25300), ("", 0)]
            .map { SecureDeviceKeys.verificationFailure(domain: $0.0, code: $0.1) == .declined },
        "verificationAsksPresence": SecureDeviceKeys.verificationAccess.contains(.userPresence),
        "unlock": [false, true].map { ["reopen": PhoneUnlock.reopenWords(faceID: $0), "symbol": PhoneUnlock.closedWindowSymbol(faceID: $0), "atExpiry": PhoneUnlock.reopensAtExpiry(faceID: $0)] as [String: Any] },
        "teamListRead": [false, true].map { faceID in
            [(false, false), (true, false), (true, true), (false, true)].map { open, confirmed in
                String(describing: PhoneUnlock.teamListRead(windowOpen: open, confirmed: confirmed, faceID: faceID))
            }
        },
        "rows": tasks.map { words(PhoneSessions.rowStatus($0)) },
        "frozen": tasks.map { words(PhoneSessions.rowStatus($0, frozen: true)) },
        "waits": tasks.map { PhoneSessions.waitWords($0) ?? "" },
        "marks": [false, true].map { unread in tasks.map { PhoneSessions.mark(PhoneSessions.rowStatus($0), unread: unread).map { String(describing: $0) } ?? "" } },
        "activities": [["activity": "command"], ["activity": "model"], ["activity": "starting"], ["activity": "tool"], ["queued": true], ["queuedFor": "DeepSeek"], [:]]
            .map { PhoneSessions.activityWords(NativeJSON.object($0.mapValues { value -> NativeJSON in (value as? Bool).map(NativeJSON.bool) ?? .string(value as? String ?? "") })) },
        "shelves": PhoneSessions.shelves(tasks: tasks, workspaces: workspaces).map { ["label": $0.label, "ids": $0.tasks.compactMap { $0["id"].string }] },
        "found": PhoneSessions.shelves(tasks: tasks, workspaces: workspaces, query: value["query"].string ?? "").map { $0.label },
        "turns": turns.map { turn -> [String: Any] in
            let summary = PhoneConversation.summary(turn, outputs: value["outputs"].array, scope: PhoneFileScope(detail["summary"]))
            let outcome = PhoneConversation.outcome(turn, latestStatus: nil)
            return ["blocks": PhoneConversation.blocks(turn, settled: true).map(block), "folds": PhoneConversation.workFolds(turn, outcome: outcome),
                "fold": PhoneConversation.foldWords(turn), "files": summary.files.map(\.path), "add": summary.add ?? -1, "del": summary.del ?? -1]
        },
        "keys": turns.map { turn -> [String: Any] in
            func ids(_ settled: Bool) -> [[String: Any]] {
                PhoneConversation.keyed(PhoneConversation.blocks(turn, settled: settled), key: \.key).map { entry -> [String: Any] in
                    guard case let .work(_, items) = entry.element else { return ["id": entry.id] }
                    return ["id": entry.id, "rows": PhoneConversation.keyed(PhoneSubagents.gather(items), key: \.key).map(\.id)]
                }
            }
            return ["live": ids(false), "settled": ids(true)]
        },
        "fallbackKeys": PhoneConversation.keyed(["tool:a", "tool:", "tool:a", "", "prose:b"], key: { $0 }).map(\.id),
        "dividers": turns.map { PhoneConversation.divider($0) ?? "" },
        "own": {
            let turns = PhoneConversation.turns(value["own"].array)
            return turns.enumerated().map { index, turn -> [String: Any] in
                let offered = PhoneTurnActions.of(turn, latest: index == turns.count - 1, running: false, canSend: true, canFork: true)
                return ["id": turn.id, "replies": turn.replies.compactMap { $0["id"].string }, "line": PhoneConversation.ownTurn(turn)?.words ?? "",
                    "timer": PhoneConversation.ownTurn(turn)?.timer ?? false, "fold": PhoneConversation.foldWords(turn), "retry": offered.retry != nil]
            }
        }(),
        "switches": PhoneConversation.switches(PhoneConversation.turns(value["switching"].array)),
        "cleared": [detail, value["delivered"]].map { PhoneConversation.clearedNote($0, engine: "Codex").map { [$0.title, $0.line] } ?? [] },
        "status": ["text": status.text, "clock": status.clock ?? "", "tone": "\(status.tone)"],
        "subtitle": subtitle.parts, "neverAsks": subtitle.neverAsks,
        "judged": PhoneConversation.rendered(detail).compactMap { PhoneConversation.judgement($0).map { "\($0.review):\($0.words)" } },
        "blocked": PhoneConversation.rendered(detail).compactMap { PhoneConversation.blocked($0).map { "\($0.model):\($0.line)" } },
        "input": value["inputs"].array.map { PhoneConversation.inputGate(summary: $0["summary"], permission: $0["permission"], canRun: $0["canRun"].bool, connected: $0["connected"].bool) ?? "" },
        "approvals": value["approvals"].array.map { approval -> [String: Any] in
            let gate = PhoneConversation.approvalGate(approval, canApproveStandard: value["canApprove"].bool, canApproveElevated: value["canApproveElevated"].bool, canRun: value["canRun"].bool)
            return ["heading": gate.heading, "canAllow": gate.canAllow, "option": gate.allowOption ?? "", "refusal": gate.refusal ?? "", "clause": gate.riskClause ?? ""]
        },
        "engines": PhoneStart.engines(catalog).map { ["id": $0.id, "name": $0.name] },
        "projects": PhoneStart.projects(catalog).map { ["id": $0.id] },
        "choice": ["harness": choice.harnessId ?? "", "workspace": choice.workspaceId ?? "", "model": choice.model?.model ?? ""],
        "blocker": PhoneStart.blocker(catalog, choice: choice) ?? "",
        "fields": try fieldValue(.object(PhoneStart.fields(catalog, choice: choice, prompt: "开始"))),
    ]
}

/** A window, the ranges read above it, and later reads of the window: what stays held and how it joins. */
private func earlierMessagesFixture(_ script: [String: Any]) throws -> [String: Any] {
    func json(_ key: String) throws -> NativeJSON {
        guard let piece = script[key] else { return .null }
        return try NativeJSON.decode(JSONSerialization.data(withJSONObject: piece))
    }
    let session = script["session"] as? String ?? "", instance = script["instance"] as? String ?? ""
    let tail = try json("tail")
    var held: PhoneEarlierMessages?, refused: [String] = []
    var turns = PhoneTranscriptTurns()
    turns.update(tail)
    var matches = true, reused = 0
    for item in script["ranges"] as? [[String: Any]] ?? [] {
        guard let next = PhoneEarlierMessages.next(detail: tail, held: held), let body = item["value"] else { break }
        do {
            let value = try NativeJSON.decode(JSONSerialization.data(withJSONObject: body))
            let range = try NativeMessageRange(value, session: session, instance: instance, before: next.before,
                following: item["following"] as? String ?? next.following)
            let prior = turns.turns.dropLast().last
            guard let joined = turns.prepend(range, to: held, detail: tail) else { throw NativeFailure.invalidRecord }
            held = joined
            let expected = PhoneConversation.turns(joined.messages + PhoneConversation.rendered(tail))
            matches = matches && turns.turns == expected && turns.switches == PhoneConversation.switches(expected)
            // A settled prompt-led turn just before the streaming tail should survive every prepend.
            if let prior, prior.user != nil, !prior.replies.isEmpty,
               let current = turns.turns.dropLast().last, current.id == prior.id,
               prior.replies.withUnsafeBufferPointer({ old in current.replies.withUnsafeBufferPointer { old.baseAddress == $0.baseAddress } }) {
                reused += 1
            }
        } catch { refused.append((error as? NativeFailure)?.rawValue ?? "other") }
    }
    func carried(_ key: String) throws -> [Int] {
        try held?.carried(from: tail, into: json(key)).map { [$0.start, $0.messages.count] } ?? []
    }
    let ids = (held?.messages ?? []).compactMap { $0["id"].string } + tail["messages"].array.compactMap { $0["id"].string }
    return ["held": held.map { [$0.start, $0.messages.count] } ?? [], "refused": refused, "next": try carried("next"),
        "moved": try carried("moved"), "rewound": try carried("rewound"), "whole": try carried("whole"), "replaced": try carried("replaced"),
        "contiguous": ids == (0..<ids.count).map { "m\($0)" }, "turns": turns.turns.count,
        "matches": matches, "reused": reused, "more": PhoneEarlierMessages.next(detail: tail, held: held)?.before ?? -1]
}

/** Each case's line kinds, and whether the comparison is complete. */
func phoneLineDiffFixture(_ data: Data) throws -> [String: Any] {
    ["cases": try NativeJSON.decode(data)["cases"].array.map { item -> [String: Any] in
        let old = item["old"].string ?? "", new = item["new"].string ?? ""
        let tool = NativeJSON.object(["diffs": .array([.object(["path": .string("a.ts"), "oldText": .string(old), "newText": .string(new)])])])
        return ["kinds": PhoneConversation.diffLines(old: old, new: new).map { switch $0.kind { case .context: " "; case .add: "+"; case .remove: "-" } }.joined(),
                "complete": PhoneConversation.diffStat(tool, requireComplete: true) != nil]
    }]
}
