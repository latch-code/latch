import Foundation
import LatchNativeCore

/** A real phone connection loses the first acknowledgement, keeps the draft private, then recovers the same receipt. */
func sideQuestionFixture(_ workspace: NativeWorkspace, session: String) async throws -> [String: Any] {
    let raw = "foo**bar** · foobar", shown = "foobar · foobar"
    let answer = PhoneSideQuestions.quote("Only for Code.\nSecond line.")
    guard PhoneSideQuestions.withoutAnswers(answer).isEmpty,
          PhoneSideQuestions.withoutAnswers("Check the path.\n\n" + answer) == "Check the path." else { throw NativeFailure.invalidRecord }
    let typed = "第二点呢？"
    let cited = PhoneSideQuestions.followUpQuestion(typed, quoting: " 第一项\n\n第二项 ")
    let longCitation = PhoneSideQuestions.followUpQuestion(typed, quoting: String(repeating: "🧪", count: 2_000))
    guard PhoneSideQuestions.followUpQuestion(typed, quoting: nil) == typed,
          PhoneSideQuestions.followUpQuestion("", quoting: "第二项").isEmpty,
          cited == typed + "\n\n旁支回答：\n> 第一项\n>\n> 第二项",
          longCitation.hasPrefix(typed), longCitation.utf16.count > PhoneSideQuestions.questionLimit else { throw NativeFailure.invalidRecord }
    let readyChat = try NativeJSON.decode(Data("""
    {"device":{"status":"active","dataScope":"all","scopes":["view","run"]},
     "catalog":{"features":{"sideQuestions":true,"singleAgentChat":true,"customAgents":true}},
     "customAgents":[],"generalAgent":{"id":"general","name":"通用","harnessId":"standard","available":true},
     "agentChats":{"general":{"state":"ready","sessionId":"sess_general"}},
     "tasks":[{"id":"sess_general","generalChat":true,"harnessId":"standard"}]}
    """.utf8))
    var revoked = readyChat.object, device = readyChat["device"].object
    device["scopes"] = .array([.string("view")]); revoked["device"] = .object(device)
    var archived = readyChat.object, task = readyChat["tasks"].array[0].object
    task["archived"] = .bool(true); archived["tasks"] = .array([.object(task)])
    guard PhoneSideQuestions.chatDestination(readyChat, owner: "general") == .ready("sess_general"),
          PhoneSideQuestions.chatDestination(.object(revoked), owner: "general") == nil,
          PhoneSideQuestions.chatDestination(.object(archived), owner: "general") == nil else { throw NativeFailure.invalidRecord }
    let handoff = PhoneSideQuestions.chatQuote(excerpt: "log\r\nline\rthird\u{0085}fourth\u{2028}fifth\u{2029}sixth", answer: "return\n\nretry")
    guard handoff == "来自 Code 的引用（仅供参考）：\n> 所选内容\n> log\n> line\n> third\n> fourth\n> fifth\n> sixth\n>\n> 旁问回答\n> return\n>\n> retry",
          PhoneSideQuestions.chatQuote(excerpt: "", answer: nil).isEmpty else { throw NativeFailure.invalidRecord }
    let prior = PhoneSideQuestions.chatQuote(excerpt: "Already here", answer: nil)
    guard let both = PhoneSideQuestions.joinChatDraft("Existing draft\n\n" + prior, question: "Next question", quote: handoff),
          both.hasPrefix("Existing draft\n\nNext question\n\n来自 Code 的引用（仅供参考）："),
          both.contains("> Already here\n>\n> 所选内容"), both.hasSuffix("> retry"),
          PhoneSideQuestions.joinChatDraft("", question: "Keep question", quote: "") == "Keep question",
          PhoneSideQuestions.joinChatDraft("", question: "Too large", quote: PhoneSideQuestions.chatQuote(excerpt: String(repeating: "🐕", count: 5500), answer: nil)) == nil
    else { throw NativeFailure.invalidRecord }
    let reference = "[conversation-ref:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee] earlier chat · read_conversation_reference"
    let literal = "Check this.\n\n" + PhoneSideQuestions.chatQuote(excerpt: reference, answer: nil)
    let formatted = PhoneInputReferences(literal, collapseQuotes: true)
    let edited = PhoneInputReferences("Check this.\u{2028} Quoted Code context (reference only): \r\n" + reference, collapseQuotes: true)
    guard formatted.quotes.isEmpty, formatted.display == literal, edited.quotes.isEmpty,
          PhoneInputReferences(reference, collapseQuotes: true).quotes.count == 1 else { throw NativeFailure.invalidRecord }
    guard let grantedId = UUID(uuidString: "abcaabcd-1234-4321-1234-abcaabcd1234") else { throw NativeFailure.invalidRecord }
    let granted = PhoneInputReferences.insertingGrant(grantedId, title: "A\n" + reference, in: literal)
    let grants = PhoneInputReferences(granted, collapseQuotes: true).quotes
    guard grants.count == 1, grants[0].wire.hasPrefix("[conversation-ref:abcaabcd-1234-4321-1234-abcaabcd1234]"),
          !grants[0].wire.contains("[conversation-ref:aaaaaaaa-"), granted.hasSuffix(PhoneSideQuestions.chatQuote(excerpt: reference, answer: nil)),
          PhoneInputReferences.insertingGrant(grantedId, title: "A", in: granted) == granted,
          phonePromptTrim(PhoneInputReferences.withoutGrants(PhoneInputReferences.insertingGrant(grantedId, title: "A", in: "That change would remove data."))) == "That change would remove data.",
          PhoneInputReferences.withoutGrants(literal) == literal else { throw NativeFailure.invalidRecord }
    guard PhoneSideQuestions.textRange(raw: raw, shown: shown, selection: "foobar", offset: 0) == nil,
          PhoneSideQuestions.textRange(raw: raw, shown: shown, selection: "foobar", offset: 9) == 13..<19,
          PhoneSideQuestions.textRange(raw: "**settings**", shown: "settings", selection: "settings", offset: 0) == 2..<10,
          PhoneSideQuestions.textRange(raw: "[foo**bar**](https://example.com/foobar)", shown: "foobar", selection: "foobar", offset: 0) == nil
    else { throw NativeFailure.invalidRecord }
    guard let path = PhoneSideQuestions.path(session) else { throw NativeFailure.invalidRecord }
    // Deliberately let the Host see the GET: a metadata connection alone cannot open this private route.
    do { _ = try await workspace.read(path, body: false); throw NativeFailure.invalidRecord }
    catch NativeFailure.expired {}
    let lease = try await workspace.verify()
    let snapshot = try await workspace.snapshot()
    guard PhoneSideQuestions.available(snapshot), PhoneSideQuestions.chatDestination(snapshot, owner: "general") == .firstMessage
    else { throw NativeFailure.invalidRecord }
    let specialist = "agt_12345678-1234-1234-1234-123456789abc"
    var firstDraft = snapshot.object, slots = snapshot["agentChats"].object
    slots[specialist] = .object(["state": .string("empty")])
    firstDraft["agentChats"] = .object(slots)
    var agent: [String: NativeJSON] = ["id": .string(specialist), "harnessId": .string("standard"),
        "available": .bool(true), "memoryCount": .number(2)]
    firstDraft["customAgents"] = .array([.object(agent)])
    guard PhoneSideQuestions.chatDestination(.object(firstDraft), owner: specialist) == .firstMessage else { throw NativeFailure.invalidRecord }
    agent["harnessId"] = .string("codex"); firstDraft["customAgents"] = .array([.object(agent)])
    guard PhoneSideQuestions.chatDestination(.object(firstDraft), owner: specialist) == nil else { throw NativeFailure.invalidRecord }
    let diff = try await workspace.read("/link/api/tasks/\(session)/changes/file?scope=uncommitted&root=default&path=tracked.txt&context=100000", body: true)
    let pick = PhoneLineSelection(side: .new, start: 2, end: 2, anchor: 2)
    guard let anchor = PhoneSideQuestions.diffAnchor(diff, scope: "uncommitted", turn: nil, root: "default", path: "tracked.txt", selection: pick),
          let excerpt = anchor["text"].string,
          let offset = anchor["start"].integer, let end = anchor["end"].integer else { throw NativeFailure.invalidRecord }
    let request = try NativePendingWrite(method: .post, path: path, fields: ["targetAgentId": .string("general"),
        "question": .string("What does this line say?"), "anchor": anchor])
    do { _ = try await workspace.submit(request); throw NativeFailure.invalidRecord }
    catch NativeFailure.resultUnknown {}
    let other = try await workspace.pendingWrites(sideSession: "another-session")
    let ordinary = try await workspace.pendingWrites()
    guard other.isEmpty, ordinary.isEmpty, let saved = try await workspace.pendingWrites(sideSession: session).first,
          saved.requestId == request.requestId, saved.body == request.body else { throw NativeFailure.invalidRecord }

    let next = try NativePendingWrite(method: .post, path: "/link/api/tasks/\(session)/prompt", fields: ["prompt": .string("Continue working in Code.")])
    _ = try await workspace.submit(next)
    // A new verification challenge revokes this window. Let the Host finish checking the diff under the
    // original authorization while the write still has no acknowledgement, then recover the exact result.
    var answered: NativeJSON?
    for _ in 0..<100 {
        let rows = try await workspace.readSideQuestions(session)["questions"].array
        guard rows.count == 1, let row = rows.first, PhoneSideQuestions.matches(row, write: request) else { throw NativeFailure.invalidRecord }
        if row["status"].string == "completed", row["answer"].string?.isEmpty == false { answered = row; break }
        try await Task.sleep(for: .milliseconds(30))
    }
    await workspace.invalidateContentWindow(lease)
    do { _ = try await workspace.pendingWrites(sideSession: session); throw NativeFailure.invalidRecord }
    catch NativeFailure.expired {}
    do { _ = try await workspace.readSideQuestions(session); throw NativeFailure.invalidRecord }
    catch NativeFailure.expired {}
    _ = try await workspace.verify()

    let receipt = try await workspace.submit(saved, mustBePending: true)["question"]
    guard PhoneSideQuestions.matches(receipt, write: request), let id = receipt["id"].string else { throw NativeFailure.invalidRecord }
    let recovered = try await workspace.readSideQuestions(session)["questions"].array
    let completed = answered == receipt && recovered == [receipt]
    let kept = try await largeSideQuestionsFixture(workspace, session: session, path: path, first: id)
    let cleared = try await workspace.pendingWrites(sideSession: session).isEmpty
    _ = await workspace.closeOpening()
    return ["sameReceipt": true, "pendingPrivate": true, "windowRequired": true, "ordinaryContinued": true,
        "cleared": cleared, "completed": completed, "text": excerpt, "start": offset, "end": end, "retained": kept]
}

private func largeSideQuestionsFixture(_ workspace: NativeWorkspace, session: String, path: String, first: String) async throws -> Int {
    let quote = String(repeating: "摘", count: 8_000), answer = String(repeating: "答", count: 12_000)
    let detail = try await workspace.detail(session)
    guard let message = detail["messages"].array.first(where: { $0["text"].string == quote })?["id"].string else { throw NativeFailure.invalidRecord }
    let anchor = NativeJSON.object(["kind": .string("message"), "messageId": .string(message), "start": .number(0),
        "end": .number(Double(quote.utf16.count)), "text": .string(quote)])
    let question = "长旁问" + String(repeating: "问", count: 3_997)
    var ids = [first]
    for _ in 0..<16 {
        let write = try NativePendingWrite(method: .post, path: path, fields: ["targetAgentId": .string("general"),
            "anchor": anchor, "question": .string(question)])
        guard let id = try await workspace.submit(write)["question"]["id"].string else { throw NativeFailure.invalidRecord }
        ids.append(id)
        for _ in 0..<100 {
            let visible = try await workspace.readSideQuestions(session)["questions"].array
            if visible.first?["id"].string == id, visible.first?["status"].string == "completed" { break }
            try await Task.sleep(for: .milliseconds(20))
        }
    }
    let listing = try await workspace.readSideQuestions(session)
    let rows = listing["questions"].array
    guard rows.compactMap({ $0["id"].string }) == Array(ids.reversed()),
          rows.dropLast().allSatisfy({ $0["answer"].string == answer && $0["anchor"]["text"].string == quote }),
          listing["targets"].array.contains(where: { $0["id"].string == "general" }) else { throw NativeFailure.invalidRecord }
    return rows.count
}
