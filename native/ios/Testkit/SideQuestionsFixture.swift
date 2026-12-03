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
    guard try await PhoneSideQuestions.available(workspace.snapshot()) else { throw NativeFailure.invalidRecord }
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
    await workspace.invalidateContentWindow(lease)
    do { _ = try await workspace.pendingWrites(sideSession: session); throw NativeFailure.invalidRecord }
    catch NativeFailure.expired {}
    do { _ = try await workspace.readSideQuestions(session); throw NativeFailure.invalidRecord }
    catch NativeFailure.expired {}
    _ = try await workspace.verify()

    let receipt = try await workspace.submit(saved, mustBePending: true)["question"]
    guard PhoneSideQuestions.matches(receipt, write: request), let id = receipt["id"].string else { throw NativeFailure.invalidRecord }
    var completed = false
    for _ in 0..<100 {
        let list = try await workspace.readSideQuestions(session)
        guard list["questions"].array.count == 1, list["questions"].array.first?["id"].string == id else { throw NativeFailure.invalidRecord }
        let row = list["questions"].array[0]
        if row["status"].string == "completed", row["answer"].string?.isEmpty == false { completed = true; break }
        try await Task.sleep(for: .milliseconds(30))
    }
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
