import Foundation
import LatchNativeCore

/**
 * The first read of a session the phone cannot hold whole: always the conversation, its newest message clipped when it
 * alone is too long, and every character of it readable field by field. A stale Host's page is a failure, not a reader.
 */
@MainActor func bodyTranscriptFixture(_ workspace: NativeWorkspace, id: String) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id)
    let update: NativeBodyUpdate
    do { update = try await workspace.readBody(for: reading) } catch {
        await workspace.endBody(reading)
        return ["mode": "failed:" + ((error as? NativeFailure)?.rawValue ?? "other")]
    }
    guard let applied = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(applied)
    let messages = update.detail["messages"].array, range = PhoneConversation.messageWindow(update.detail)
    guard let range, let last = messages.last, let lastId = last["id"].string else { throw NativeFailure.invalidRecord }
    let fields = NativeTranscriptPage.fields(of: last)
    var first: NativeTranscriptPage?, page: NativeTranscriptPage?, tail = ""
    let index = range.start + messages.count - 1
    _ = try await workspace.readTranscript(for: reading, index: index, messageId: lastId, field: .text, part: 0, version: nil).apply { page = $0; return true }
    guard let page, page.parts > 1 else { throw NativeFailure.invalidRecord }
    let final = try await workspace.readTranscript(for: reading, index: index, messageId: lastId, field: .text, part: page.parts - 1, version: page.version)
    _ = final.apply { tail = String($0.text.suffix(6)); return true }
    if let firstId = (range.start == 0 ? messages.first : nil)?["id"].string {
        _ = try await workspace.readTranscript(for: reading, index: 0, messageId: firstId, field: .text, part: 0, version: nil).apply { first = $0; return true }
    }
    // A page asked for under the wrong message is refused rather than shown.
    var mismatch = ""
    do { _ = try await workspace.readTranscript(for: reading, index: index, messageId: "other", field: .text, part: 0, version: nil) }
    catch { mismatch = (error as? NativeFailure)?.rawValue ?? "other" }
    let cached = try await workspace.cachedDetail(id)
    await workspace.endBody(reading)
    let stale = final.apply { _ in true }
    return ["mode": "conversation", "window": [range.start, range.total], "clipped": fields.map(\.rawValue),
        "lastText": String((last["text"].string ?? "").suffix(6)), "first": first?.text ?? "", "tail": tail, "parts": page.parts,
        "mismatch": mismatch, "cached": cached.map { PhoneConversation.messageWindow($0) != nil } ?? false, "stale": stale]
}

/**
 * A long session and one dense with paths, as an agent session reads: both open as the conversation. The long one holds
 * its newest messages, loads the ones before them on demand, and keeps them through a later read of the window; the dense
 * one comes whole although Swift's own encoder writes each `/` as `\/`.
 */
@MainActor func bodyWindowFixture(_ workspace: NativeWorkspace, id: String) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id)
    let update = try await workspace.readBody(for: reading)
    guard let applied = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(applied)
    let detail = update.detail
    let messages = detail["messages"].array, range = PhoneConversation.messageWindow(detail)
    var held: PhoneEarlierMessages?, reads = 0, refused = ""
    while let next = PhoneEarlierMessages.next(detail: detail, held: held) {
        let offer = try await workspace.readEarlier(for: reading, before: next.before, following: next.following)
        _ = offer.apply { held = PhoneEarlierMessages.adding($0, to: held, detail: detail); return true }
        reads += 1
        if held == nil || reads > 8 { throw NativeFailure.invalidRecord }
    }
    // A range that does not end at the held message is refused.
    if let range, range.start > 1 {
        do { _ = try await workspace.readEarlier(for: reading, before: range.start - 1, following: messages.first?["id"].string) }
        catch { refused = (error as? NativeFailure)?.rawValue ?? "other" }
    }
    // The same window read again keeps everything loaded above it.
    let again = try await workspace.readBody(for: reading)
    let carried = held?.carried(from: detail, into: again.detail)
    var turns = PhoneTranscriptTurns()
    turns.update(again.detail, earlier: carried?.messages ?? [])
    let cached = try await workspace.cachedDetail(id)
    await workspace.endBody(reading)
    return ["mode": "conversation", "messages": messages.count, "window": range.map { [$0.start, $0.total] } ?? [],
        "lastText": String((messages.last?["text"].string ?? "").suffix(6)), "reads": reads, "held": held?.start ?? -1,
        "carried": carried.map { $0.messages.count + again.detail["messages"].array.count } ?? 0,
        "firstText": String((turns.turns.first?.user?["text"].string ?? "")), "refused": refused,
        "cached": cached?["messages"].array.count ?? 0]
}

/** Each read answer the Host shaped for a hostile session, as the phone takes it: a conversation, or why not. */
@MainActor func bodyShapedFixture(_ workspace: NativeWorkspace, id: String, reads: Int) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id)
    var results: [[String: Any]] = []
    for _ in 0..<reads {
        do {
            let update = try await workspace.readBody(for: reading)
            guard let applied = reading.publication.apply(update, to: { _ in true }) else { results.append(["mode": "refused"]); continue }
            try await workspace.applied(applied)
            let detail = update.detail, messages = detail["messages"].array
            let window = PhoneConversation.messageWindow(detail)
            results.append(["mode": "conversation", "window": window.map { [$0.start, $0.total] } ?? [], "messages": messages.count,
                "last": messages.last?["id"].string ?? "", "clipped": messages.last.map { NativeTranscriptPage.fields(of: $0).map(\.rawValue) } ?? [],
                "approvals": try String(decoding: NativeJSON.array(detail["approvals"].array).stored(), as: UTF8.self),
                "questions": try String(decoding: NativeJSON.array(detail["questions"].array).stored(), as: UTF8.self)])
        } catch {
            results.append(["mode": "failed:" + ((error as? NativeFailure)?.rawValue ?? "\(type(of: error))")])
        }
    }
    await workspace.endBody(reading)
    return ["reads": results]
}

@MainActor func bodyConnectionFixture(_ workspace: NativeWorkspace, keys: FixtureKeys, id: String,
    reopen: @escaping @Sendable () async throws -> NativeHTTPConnection) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id), first = try await workspace.readBody(for: reading)
    guard let applied = reading.publication.apply(first, to: { _ in true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(applied)
    let held = try await workspace.readBody(for: reading), signatures = await keys.verificationCalls.value
    _ = try await workspace.install(reopen)
    let oldConnection = reading.publication.apply(held) { _ in true } == nil
    let lower = try await workspace.readBody(for: reading)
    let keptFloor = reading.publication.apply(lower) { _ in true } == nil
    let higher = try await workspace.readBody(for: reading)
    guard let next = reading.publication.apply(higher, to: { _ in true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(next)
    let reusedWindow = await keys.verificationCalls.value == signatures
    await workspace.endBody(reading); await workspace.closeOpening()
    return ["oldConnectionRejected": oldConnection, "revisionFloorKept": keptFloor, "newerAccepted": true, "restoredWithoutSigning": reusedWindow]
}

@MainActor func bodyScopeFixture(_ workspace: NativeWorkspace, vault: EncryptedVault, lease: BodyLease, keys: FixtureKeys, id: String, mode: String) async throws -> [String: Any] {
    let signatures = await keys.verificationCalls.value
    let held = try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: ["mode": .string("chat"), "prompt": .string("Unknown retained write")])
    try await vault.storeBody(JSONEncoder().encode(held), name: "pending-" + held.requestId, lease: lease)
    try await vault.storeMetadata(JSONEncoder().encode([held.requestId]), name: "pending-index")
    let reading = try await workspace.beginBody(id), stream = try await workspace.events(for: reading)
    var iterator = stream.events.makeAsyncIterator()
    guard let event = try await iterator.next(),
          case let .update(update) = try await workspace.receive(event, from: stream, for: reading) else { throw NativeFailure.invalidRecord }
    if mode == "scope" {
        let old = try await workspace.detail(id)
        guard try await workspace.cachedDetail(id) == old else { throw NativeFailure.invalidRecord }
    }
    let snapshot = try await workspace.snapshot()
    let withdrawn = reading.publication.apply(update) { _ in true } == nil
    var staleRead = false, scopeReason = false
    do { _ = try await workspace.readBody(for: reading) } catch { staleRead = true; scopeReason = (error as? NativeReadFailure) == .bodyAccessChanged }
    let pending = try await workspace.pendingWrites()
    if mode == "scope-no-view" {
        var metadataRefused = false
        do { _ = try await workspace.snapshot() } catch { metadataRefused = true }
        let noNewSignatures = await keys.verificationCalls.value == signatures
        await workspace.closeOpening()
        return ["scopeReason": scopeReason, "metadataRefused": metadataRefused, "noNewSignatures": noNewSignatures,
            "pendingUnchanged": pending.count == 1 && pending[0].requestId == held.requestId && pending[0].body == held.body]
    }
    let cacheWithdrawn = try await workspace.cachedDetail(id) == nil
    let current = try await workspace.beginBody(id), next = try await workspace.readBody(for: current)
    let allowed = current.publication.apply(next) { _ in true } != nil
    let windowKept = lease.valid, noNewSignatures = await keys.verificationCalls.value == signatures
    await workspace.invalidateContentWindow(lease)
    var expiredWins = false
    do { _ = try await workspace.readBody(for: reading) } catch { expiredWins = (error as? NativeFailure) == .expired }
    await workspace.endBody(current); await workspace.closeOpening()
    return ["scope": snapshot["device"]["dataScope"].string ?? "", "oldOfferWithdrawn": withdrawn, "oldCacheWithdrawn": cacheWithdrawn,
        "oldReadingRejected": staleRead, "newPublicReadingAllowed": allowed,
        "scopeReason": scopeReason, "windowKept": windowKept, "noNewSignatures": noNewSignatures, "expiredWins": expiredWins,
        "pendingUnchanged": pending.count == 1 && pending[0].requestId == held.requestId && pending[0].body == held.body]
}

@MainActor func bodyOpeningFixture(_ workspace: NativeWorkspace, id: String) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id)
    let first = Task { try await workspace.events(for: reading, incremental: true) }
    try await Task.sleep(for: .milliseconds(80))
    let second = try await workspace.events(for: reading, incremental: true)
    var rejected = false
    do { let old = try await first.value; await old.cancel() } catch { rejected = true }
    var iterator = second.events.makeAsyncIterator(), applied = false
    if let event = try await iterator.next(), case let .update(update) = try await workspace.receive(event, from: second, for: reading),
       let receipt = reading.publication.apply(update, to: { _ in true }) {
        try await workspace.applied(receipt); applied = true
    }
    await workspace.endBody(reading); await workspace.closeOpening()
    return ["lateOpeningRejected": rejected, "currentReaderApplied": applied]
}

/** An applied cursor stays off the event path: it reaches the vault on the coalescing timer, or when the opening closes. */
@MainActor func cursorCoalescingFixture(_ workspace: NativeWorkspace, vault: EncryptedVault, id: String, scheduled: Bool,
    reopen: () throws -> EncryptedVault) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id), stream = try await workspace.events(for: reading, incremental: true)
    var iterator = stream.events.makeAsyncIterator()
    guard let foreign = try await iterator.next(), case .ignore = try await workspace.receive(foreign, from: stream, for: reading),
          let current = try await iterator.next(), case .hostState = try await workspace.receive(current, from: stream, for: reading),
          let body = try await iterator.next(), case let .update(update) = try await workspace.receive(body, from: stream, for: reading),
          let receipt = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(receipt)
    let onEventPath = try await vault.metadata(name: "event-cursors")
    if scheduled { try await Task.sleep(for: .seconds(2)) }
    let beforeClose = try await vault.metadata(name: "event-cursors")
    await workspace.endBody(reading); await workspace.closeOpening()
    let stored = try await reopen().metadata(name: "event-cursors").map { try NativeJSON.decode($0) }
    return ["heldOffEventPath": onEventPath == nil, "writtenBeforeClose": beforeClose != nil,
        "cursor": stored?.array.first?["cursor"]["sequence"].integer ?? 0]
}

@MainActor func bodyOrderingFixture(_ workspace: NativeWorkspace, vault: EncryptedVault, id: String, mode: String) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id), stream = try await workspace.events(for: reading, incremental: true)
    var iterator = stream.events.makeAsyncIterator()
    if mode.hasSuffix("-notices") {
        let delayed = mode == "late-notices" ? try await workspace.currentCheckpointOffer(for: reading) : nil
        guard let first = try await iterator.next(),
              case let .notice(older) = try await workspace.receive(first, from: stream, for: reading),
              let second = try await iterator.next(),
              case let .notice(newer) = try await workspace.receive(second, from: stream, for: reading) else { throw NativeFailure.invalidRecord }
        if mode == "late-notices" {
            guard let delayed, let receipt = reading.publication.apply(delayed, to: { $0.checkpoint != nil }) else { throw NativeFailure.invalidRecord }
            try await workspace.applied(receipt)
        }
        guard let update = try await workspace.readPendingBody(for: reading, after: newer) else { throw NativeFailure.invalidRecord }
        var published = false
        guard let receipt = reading.publication.apply(update, to: { value in
            published = value.detail?["summary"]["id"].string == id
            return value.checkpoint != nil
        }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(receipt)
        let redundant = try await workspace.readPendingBody(for: reading, after: older)
        let cursor = try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }
        await workspace.endBody(reading); await workspace.closeOpening()
        return ["body": published, "skipped": redundant == nil, "cursor": cursor?.array.first?["cursor"]["sequence"].integer ?? 0]
    }
    if mode == "display-burst" {
        var publications = 0
        for _ in 0..<32 {
            guard let event = try await iterator.next() else { throw NativeFailure.invalidRecord }
            let result = try await workspace.receiveForDisplay(event, from: stream, for: reading)
            guard case let .update(update) = result.event else { throw NativeFailure.invalidRecord }
            if result.shouldDrain {
                guard let receipt = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
                try await workspace.applied(receipt); publications += 1
            }
        }
        let cursor = try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }
        await workspace.endBody(reading); await workspace.closeOpening()
        return ["publications": publications, "cursor": cursor?.array.first?["cursor"]["sequence"].integer ?? 0]
    }
    if mode == "cached-reader" {
        guard let initial = try await iterator.next(),
              case let .update(update) = try await workspace.receive(initial, from: stream, for: reading),
              let receipt = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(receipt)
        // A replacement stream for this reader resumes. A newly opened reader showing the same cached
        // text has no receipt yet and needs a checkpoint even if the Host is idle.
        let resumed = try await workspace.events(for: reading, incremental: true, resume: .ifApplied)
        await resumed.cancel()
        await workspace.endBody(reading)
        let cached = try await workspace.cachedDetail(id)
        let opened = try await workspace.beginBody(id)
        let fresh = try await workspace.events(for: opened, incremental: true, resume: .ifApplied)
        var events = fresh.events.makeAsyncIterator()
        guard let next = try await events.next(), case let .notice(notice) = try await workspace.receive(next, from: fresh, for: opened),
              let replacement = try await workspace.readPendingBody(for: opened, after: notice),
              let applied = opened.publication.apply(replacement, to: { $0.detail != nil && $0.checkpoint != nil }) else {
            throw NativeFailure.invalidRecord
        }
        try await workspace.applied(applied)
        await workspace.endBody(opened); await workspace.closeOpening()
        return ["cached": cached != nil, "confirmed": true]
    }
    if mode == "replay-interrupted" {
        func cursor() async throws -> UInt64 {
            try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }?.array.first?["cursor"]["sequence"].integer ?? 0
        }
        guard let first = try await iterator.next(),
              case let .update(initial) = try await workspace.receive(first, from: stream, for: reading),
              let start = reading.publication.apply(initial, to: { $0.detail != nil }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(start)
        // A same-revision HTTP result can arrive during handoff. Its receipt cannot discharge a stream frame.
        let http = try await workspace.readBody(for: reading)
        guard let httpReceipt = reading.publication.apply(http, to: { $0.detail != nil }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(httpReceipt)
        let delayed = try await workspace.readBody(for: reading)
        guard let second = try await iterator.next(),
              case let .update(shown) = try await workspace.receive(second, from: stream, for: reading),
              let interrupted = reading.publication.apply(shown, to: { $0.detail != nil }) else { throw NativeFailure.invalidRecord }
        let resumed = try await workspace.events(for: reading, incremental: true, resume: .ifApplied)
        var staleRefused = false
        do { try await workspace.applied(interrupted) } catch { staleRefused = true }
        if let late = reading.publication.apply(delayed, to: { $0.detail == nil }) { try await workspace.applied(late) }
        let before = try await cursor()
        var events = resumed.events.makeAsyncIterator(), duplicates = 0
        guard let frame = try await events.next(),
              case let .update(replayed) = try await workspace.receive(frame, from: resumed, for: reading) else { throw NativeFailure.invalidRecord }
        guard reading.publication.apply(replayed, to: { _ in false }) == nil, try await cursor() == before else {
            throw NativeFailure.invalidRecord
        }
        if let fresh = reading.publication.apply(replayed, to: { value in
            if value.detail != nil { duplicates += 1 }
            return true
        }) {
            try await workspace.applied(fresh)
            try await workspace.applied(fresh)
        }
        guard reading.publication.apply(replayed, to: { _ in true }) == nil,
              try await workspace.cachedDetail(id) == http.detail else { throw NativeFailure.invalidRecord }
        let after = try await cursor()
        await workspace.endBody(reading); await workspace.closeOpening()
        return ["before": before, "staleRefused": staleRefused, "after": after, "duplicateAssignments": duplicates]
    }
    if mode == "replay-repair" {
        guard let first = try await iterator.next(), case let .update(update) = try await workspace.receive(first, from: stream, for: reading),
              let receipt = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(receipt)
        let before = try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }
        guard let bad = try await iterator.next(), case .repair = try await workspace.receive(bad, from: stream, for: reading) else {
            throw NativeFailure.invalidRecord
        }
        let fresh = try await workspace.events(for: reading, incremental: true, resume: .repair)
        var frames = fresh.events.makeAsyncIterator()
        guard let next = try await frames.next(), case let .notice(notice) = try await workspace.receive(next, from: fresh, for: reading),
              let replacement = try await workspace.readPendingBody(for: reading, after: notice),
              let applied = reading.publication.apply(replacement, to: { $0.checkpoint != nil }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(applied)
        let after = try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }
        await workspace.endBody(reading); await workspace.closeOpening()
        return ["before": before?.array.first?["cursor"]["sequence"].integer ?? 0,
                "after": after?.array.first?["cursor"]["sequence"].integer ?? 0]
    }
    if mode == "host-state" {
        guard let foreign = try await iterator.next(), case .ignore = try await workspace.receive(foreign, from: stream, for: reading),
              let current = try await iterator.next(), case let .hostState(state) = try await workspace.receive(current, from: stream, for: reading),
              let body = try await iterator.next(), case let .update(update) = try await workspace.receive(body, from: stream, for: reading),
              let receipt = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
        let before = try await workspace.storedCursors(vault)
        try await workspace.applied(receipt)
        let after = try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }
        let value = try NativeJSON.decode(state.data)
        await workspace.endBody(reading); await workspace.closeOpening()
        return ["foreignIgnored": true, "state": value["state"].string ?? "", "noLifecycleAck": before == nil,
            "cursor": after?.array.first?["cursor"]["sequence"].integer ?? 0]
    }
    if mode == "metadata" || mode == "metadata-retry" || mode == "detail-retry" {
        guard let initial = try await iterator.next(),
              case let .notice(notice) = try await workspace.receive(initial, from: stream, for: reading) else { throw NativeFailure.invalidRecord }
        let start = ContinuousClock.now
        let refresh = Task { try await PhoneUnlock.retryBodyRead(current: { !Task.isCancelled }) { try await workspace.refreshBody(for: reading, after: notice) } }
        var text = ""
        for _ in 0..<2 {
            guard let event = try await iterator.next(),
                  case let .update(update) = try await workspace.receive(event, from: stream, for: reading),
                  let receipt = reading.publication.apply(update, to: { value in text = value.detail?["liveText"].string ?? ""; return true }) else { throw NativeFailure.invalidRecord }
            try await workspace.applied(receipt)
        }
        let before = try await workspace.storedCursors(vault)
        let update = try await refresh.value
        let list = NativeListPublication()
        var shown = NativeJSON.null
        if mode == "metadata" {
            let current = try await workspace.listCheckpoint()
            guard !list.hasDisplayed(on: current.transport), update.checkpoint?.value["tasks"].array.isEmpty == true,
                  update.snapshot?["revision"] == current.value["revision"],
                  list.apply(current, on: current.transport, to: { shown = $0; return true }),
                  list.hasDisplayed(on: current.transport) else { throw NativeFailure.invalidRecord }
        }
        var onlyMetadata = false
        guard let receipt = reading.publication.apply(update, to: { value in
            guard let checkpoint = value.checkpoint else { return false }
            onlyMetadata = value.detail == nil
            return list.apply(checkpoint, on: checkpoint.transport) { shown = $0; return true }
        }) else { throw NativeFailure.invalidRecord }
        try await workspace.applied(receipt)
        let cursor = try await workspace.storedCursors(vault).map { try NativeJSON.decode($0) }
        let elapsed = start.duration(to: .now).components
        await workspace.endBody(reading); await workspace.closeOpening()
        return ["cursorHeld": before == nil, "metadataOnly": onlyMetadata, "text": text,
            "lateNoticeKeptSession": shown["tasks"].array.contains { $0["id"].string == id },
            "cursor": cursor?.array.first?["cursor"]["sequence"].integer ?? 0,
            "metadataMs": Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15]
    }
    var held: NativeBodyUpdate?, updates = 0, repaired = false
    var diagnosis: NativeBodyRepair?
    var refresh: Task<NativeBodyUpdate, Error>?
    let start = ContinuousClock.now
    for _ in 0..<9 {
        guard let event = try await iterator.next() else { throw NativeFailure.invalidRecord }
        switch try await workspace.receive(event, from: stream, for: reading) {
        case let .update(update): held = update; updates += 1
        case let .notice(notice):
            if mode == "overflow" { refresh = Task { try await workspace.refreshBody(for: reading, after: notice) } }
        case let .repair(value): repaired = true; diagnosis = value
        case .ignore, .hostState: throw NativeFailure.invalidRecord
        }
        if repaired { break }
    }
    guard repaired, let held else { throw NativeFailure.invalidRecord }
    let repairTime = start.duration(to: .now).components
    var metadataCancelled = false
    if let refresh {
        refresh.cancel()
        do { _ = try await refresh.value } catch { metadataCancelled = error is CancellationError }
    }
    let invalidated = reading.publication.apply(held) { _ in true } == nil
    let replacement = try await workspace.events(for: reading, incremental: true)
    var next = replacement.events.makeAsyncIterator()
    guard let event = try await next.next(),
          case let .update(update) = try await workspace.receive(event, from: replacement, for: reading),
          let receipt = reading.publication.apply(update, to: { _ in true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(receipt)
    var terminalFailure = false
    if mode == "repair" {
        guard let bad = try await next.next() else { throw NativeFailure.invalidRecord }
        do { _ = try await workspace.receive(bad, from: replacement, for: reading) }
        catch { terminalFailure = true }
    }
    await workspace.endBody(reading); await workspace.closeOpening()
    var result: [String: Any] = ["updates": updates, "repaired": repaired, "oldOfferInvalidated": invalidated,
        "fallbackApplied": true, "secondFailureStops": terminalFailure]
    if let diagnosis {
        result["cause"] = diagnosis.cause.rawValue; result["pending"] = diagnosis.pending; result["covered"] = diagnosis.covered
        result["coveredPrefixCount"] = diagnosis.coveredPrefixCount; result["firstUncoveredKind"] = diagnosis.firstUncoveredKind.rawValue
    }
    if mode == "overflow" {
        result["metadataCancelled"] = metadataCancelled
        result["repairMs"] = Double(repairTime.seconds) * 1000 + Double(repairTime.attoseconds) / 1e15
    }
    return result
}

/** The Host's authenticated response is replaced with shared, public wire vectors only after route authorization. */
@MainActor func bodyShadowFixture(_ workspace: NativeWorkspace, vault: EncryptedVault, id: String) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id), http = try await workspace.readBody(for: reading)
    guard let first = reading.publication.apply(http, to: { $0.detail?["liveText"].string == "HTTP newer" }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(first)
    let stream = try await workspace.events(for: reading, incremental: true)
    var iterator = stream.events.makeAsyncIterator(), ignored = 0
    for _ in 0..<2 {
        guard let event = try await iterator.next(), case .ignore = try await workspace.receive(event, from: stream, for: reading) else { throw NativeFailure.invalidRecord }
        ignored += 1
    }
    guard let event = try await iterator.next(),
          case let .update(update) = try await workspace.receive(event, from: stream, for: reading) else { throw NativeFailure.invalidRecord }
    var text = ""
    guard let receipt = reading.publication.apply(update, to: { value in text = value.detail?["liveText"].string ?? ""; return true }) else { throw NativeFailure.invalidRecord }
    try await workspace.applied(receipt)
    var priority = true
    for _ in 0..<12 {
        let sameRevisionHTTP = try await workspace.readBody(for: reading)
        priority = priority && reading.publication.apply(sameRevisionHTTP) { _ in true } == nil
    }
    let data = try await workspace.storedCursors(vault)
    let cursor = try data.map { try NativeJSON.decode($0) }.flatMap { $0.array.first?["cursor"]["sequence"].integer }
    // An HTTP prefetch at the same revision cannot replace the already-applied stream or clear its dirty bit.
    let prefetch = try await workspace.prefetchDetail(id)
    let cache = try await workspace.cachedDetail(id)
    await workspace.closeOpening()
    return ["ignoredOlder": ignored, "text": text, "httpUnchanged": http.detail["liveText"].string == "HTTP newer",
        "streamWinsSameRevision": priority, "cursor": cursor ?? 0, "cachedText": cache?["liveText"].string ?? "",
        "prefetchKeptStream": prefetch == update.detail]
}

/** Real authenticated HTTP/SSE offers. No pure candidate or caller-provided revision can produce a receipt. */
@MainActor func bodyReadingFixture(_ workspace: NativeWorkspace, vault: EncryptedVault, lease: BodyLease,
    keys: FixtureKeys) async throws -> [String: Any] {
    let started = try await workspace.submit(NativePendingWrite(method: .post, path: "/link/api/tasks",
        fields: ["mode": .string("chat"), "prompt": .string("Native body publication fixture")]))
    guard let id = started["sessionId"].string else { throw NativeFailure.invalidRecord }
    var idle = false
    for _ in 0..<100 {
        if try await workspace.read("/link/api/tasks/" + id, body: true)["summary"]["status"].string == "idle" { idle = true; break }
        try await Task.sleep(for: .milliseconds(20))
    }
    guard idle else { throw NativeFailure.unavailable }
    let reading = try await workspace.beginBody(id), stream = try await workspace.events(for: reading)
    var iterator = stream.events.makeAsyncIterator()
    guard let event = try await iterator.next(),
          case let .notice(notice) = try await workspace.receive(event, from: stream, for: reading) else { throw NativeFailure.invalidRecord }
    let update = try await workspace.refreshBody(for: reading, after: notice)
    let before = try await workspace.storedCursors(vault)
    let rejected = reading.publication.apply(update) { _ in false } == nil
    let cursorAfterRefusal = try await workspace.storedCursors(vault), cacheAfterRefusal = try await workspace.cachedDetail(id)
    let untouched = cursorAfterRefusal == before && cacheAfterRefusal == nil
    var nestedRejected = false, assignments = 0
    guard let receipt = reading.publication.apply(update, to: { value in
        nestedRejected = reading.publication.apply(update) { _ in true } == nil
        guard value.detail?["summary"]["id"].string == id, value.snapshot?["instanceId"].string != nil else { return false }
        assignments += 1; return true
    }) else { throw NativeFailure.invalidRecord }
    let cursorBeforeReceipt = try await workspace.storedCursors(vault), cacheBeforeReceipt = try await workspace.cachedDetail(id)
    let beforeReceipt = cursorBeforeReceipt == before && cacheBeforeReceipt == nil
    try await workspace.applied(receipt)
    let cursor = try await workspace.storedCursors(vault)
    let cached = try await workspace.cachedDetail(id)
    try await workspace.applied(receipt)
    let repeatedReceipt = try await workspace.storedCursors(vault) == cursor
    var oldAckRefused = false
    do { try await workspace.acknowledge(event, from: stream, sessionId: id, appliedRevision: update.detail["sync"]["revision"].integer ?? 0) }
    catch { oldAckRefused = true }
    let oldAccepts = try await workspace.accepts(event, from: stream, sessionId: id)
    let duplicate = reading.publication.apply(update) { _ in assignments += 1; return true } == nil

    let heldReading = try await workspace.beginBody(id), held = try await workspace.readBody(for: heldReading)
    let nextReading = try await workspace.beginBody(id)
    let stale = heldReading.publication.apply(held) { _ in true } == nil
    let crossed = nextReading.publication.apply(held) { _ in true } == nil
    let next = try await workspace.readBody(for: nextReading)
    let signatures = await keys.verificationCalls.value
    await workspace.invalidateContentWindow(lease)
    let expired = nextReading.publication.apply(next) { _ in true } == nil
    var closedRead = false
    do { _ = try await workspace.beginBody(id) } catch { closedRead = (error as? NativeFailure) == .expired }
    let noVerification = await keys.verificationCalls.value == signatures
    _ = try await workspace.verify()
    let finalReading = try await workspace.beginBody(id), final = try await workspace.readBody(for: finalReading)
    await workspace.closeOpening()
    let closed = finalReading.publication.apply(final) { _ in true } == nil
    return ["refusedApplication": rejected, "noProgressBeforeApplication": untouched && beforeReceipt,
        "nestedPublicationRefused": nestedRejected, "appliedOnce": assignments == 1, "cacheAfterReceipt": cached == update.detail,
        "cursorAfterReceipt": cursor != nil, "idempotentReceipt": repeatedReceipt, "duplicateRefused": duplicate,
        "legacyAccepts": oldAccepts, "legacyAckRefused": oldAckRefused, "staleSelectionRefused": stale,
        "foreignPublicationRefused": crossed, "expiredPublicationRefused": expired, "closedRead": closedRead,
        "noImplicitVerification": noVerification, "closedPublicationRefused": closed]
}

/** Stress the same reader pressure signal with a slow (100 ms) display and real Host events. */
@MainActor func bodyCadenceFixture(_ workspace: NativeWorkspace, id: String) async throws -> [String: Any] {
    let reading = try await workspace.beginBody(id)
    let initial = try await workspace.readBody(for: reading)
    if let receipt = reading.publication.apply(initial, to: { _ in true }) { try await workspace.applied(receipt) }
    let stream = try await workspace.events(for: reading, incremental: true)
    var held: NativeBodyUpdate?, publication: Task<Void, Never>?, metadata: Task<Void, Never>?
    var updates = 0, applied = 0, notices = 0, repairs = 0, full = 0, delta = 0, finalBytes = 0
    var failure = "", timings: [[String: Any]] = []
    var finalText = ""
    let start = ContinuousClock.now
    func mark(_ kind: String) {
        let elapsed = start.duration(to: .now).components
        timings.append(["kind": kind, "ms": Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15,
            "updates": updates, "applied": applied, "delta": delta])
    }
    _ = try await workspace.submit(NativePendingWrite(method: .post, path: "/link/api/tasks/" + id + "/prompt", fields: ["prompt": .string("count 6000")]))
    do {
        for try await event in stream.events {
            if event.type == "task-state" { full += 1 }
            if event.type == "task-delta" { delta += 1 }
            let delivery = try await workspace.receiveForDisplay(event, from: stream, for: reading)
            switch delivery.event {
            case let .update(update):
                updates += 1; held = update
                if publication == nil {
                    publication = Task {
                        defer { publication = nil }
                        do {
                            while held != nil {
                                try await Task.sleep(for: .milliseconds(100))
                                guard !Task.isCancelled, let next = held else { return }; held = nil
                                if let receipt = reading.publication.apply(next, to: { value in
                                    if let detail = value.detail, detail["summary"]["status"].string == "idle" {
                                        finalText = detail["messages"].array.last?["text"].string ?? ""
                                    }
                                    return true
                                }) {
                                    try await workspace.applied(receipt); applied += 1
                                }
                            }
                        } catch { if !Task.isCancelled { failure = "publication-" + String(describing: error); mark("publication-failed") } }
                    }
                }
            case let .notice(notice):
                notices += 1; mark("notice")
                metadata = Task {
                    do {
                        guard let next = try await workspace.readPendingBody(for: reading, after: notice) else { return }
                        mark("metadata-returned")
                        if let receipt = reading.publication.apply(next, to: { _ in true }) { try await workspace.applied(receipt) }
                        mark("metadata-applied")
                    } catch { if !Task.isCancelled { failure = "metadata-" + String(describing: error); mark("metadata-failed") } }
                }
            case let .repair(value): repairs += 1; mark("repair-" + value.cause.rawValue)
            case .ignore, .hostState: break
            }
            if repairs > 0 { break }
            if delivery.shouldDrain { await publication?.value; await metadata?.value }
            if event.type == "task-state", let value = try? NativeJSON.decode(event.data),
               value["detail"]["summary"]["status"].string == "idle", value["detail"]["messages"].array.count >= 22 {
                finalBytes = value["detail"]["messages"].array.last?["text"].string?.utf8.count ?? 0; break
            }
        }
    } catch { failure = "stream-" + String(describing: error); mark("stream-failed") }
    await publication?.value; await metadata?.value
    mark("finished")
    await stream.cancel(); await workspace.endBody(reading); await workspace.closeOpening()
    return ["updates": updates, "applied": applied, "notices": notices, "repairs": repairs, "full": full, "delta": delta,
        "finalBytes": finalBytes, "ordered": finalText == (0..<6000).map { "\($0) " }.joined(),
        "failure": failure, "timings": timings]
}
