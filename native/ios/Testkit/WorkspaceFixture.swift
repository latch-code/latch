import Foundation
import LatchNativeCore

/** A phone's workspace against a real Host: bodies behind a window, retries keep their request, and a stop survives a lost answer. */
@MainActor func runNativeWorkspace(_ input: [String: Any]) async throws -> [String: Any] {
    let invitation = try PairingInvitation.parse(input["payload"] as? String ?? "", privateOnly: false), port = try fixturePort(input), keys = try FixtureKeys()
    let pairing = try NativePairing(invitation: invitation, keys: keys)
    let temporary = try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: invitation.rootSpki, knockKey: invitation.knockKey)
    _ = try await pairing.begin(on: temporary, name: "Swift workspace fixture", gatewayHash: Data(repeating: 0, count: 32))
    var approved = false
    for _ in 0..<60 {
        if let view = try await pairing.status(on: temporary), view.status == "approved" { approved = true; break }
        try await Task.sleep(for: .milliseconds(50))
    }
    guard approved else { throw NativeFailure.unavailable }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-swift-workspace-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vaultKey = try LinkBytes.random(32)
    let pairingVault = try EncryptedVault(directory: directory, key: vaultKey, binding: invitation.hostId)
    let device = try await pairing.complete(on: temporary) { device in
        try await pairingVault.storeMetadata(JSONEncoder().encode(device), name: "device")
    }
    await temporary.close()
    let transports = WorkTransportFixture()
    let vault: EncryptedVault
    let profile: (store: NativeProfileStore, host: NativeRegisteredHost)?
    if input["workCacheLockOpen"] as? Bool == true {
        let store = try await NativeProfileStore.open(directory: directory, key: vaultKey, eraseKeys: { _ in })
        let reference = DeviceKeyReference(connectionTag: Data("fixture.work-cache.connection".utf8),
            verificationTag: Data("fixture.work-cache.verification".utf8), connectionSpki: keys.connectionSpki,
            verificationSpki: keys.verificationSpki)
        let host = NativeRegisteredHost(name: "Swift workspace fixture", device: device, keys: reference, prepared: false)
        try await store.save(host)
        vault = try await store.hostVault(host)
        profile = (store, host)
    } else {
        vault = pairingVault
        profile = nil
    }
    let workspace = try NativeWorkspace(device: device, keys: keys, vault: vault, onTransportInstalled: { transports.record($0) })
    do {
        _ = try await workspace.install {
            try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki,
                knockKey: device.knockKey, identity: keys.identity())
        }
        var windowRequired = false
        do { _ = try await workspace.read("/link/api/plugins", body: true) }
        catch { windowRequired = (error as? NativeFailure) == .expired }
        guard windowRequired else { throw NativeFailure.identityMismatch }
        var cacheNeedsWindow = false
        do { _ = try await workspace.cachedDetail("none") }
        catch { cacheNeedsWindow = (error as? NativeFailure) == .expired }
        guard cacheNeedsWindow else { throw NativeFailure.identityMismatch }
        if input["vaultAssetCheck"] as? Bool == true {
            let lease = try await workspace.verify()
            let secret = Data("LATCH-ASSET-SECRET-MARKER-987654321".utf8)
            try await vault.storeAsset(secret, name: "thumb_etag1_960", lease: lease)
            let roundTrip = try await vault.asset(name: "thumb_etag1_960", lease: lease) == secret
            // Verify zero plaintext leakage on disk across every file in the vault directory.
            let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
            var leakedPlaintext = false
            for file in files {
                if let raw = try? Data(contentsOf: file), raw.range(of: secret) != nil { leakedPlaintext = true }
            }
            let metadataIntact = (try? await vault.metadata(name: "device")) != nil
            await workspace.invalidateContentWindow(lease)
            var readRefused = false
            do { _ = try await vault.asset(name: "thumb_etag1_960", lease: lease) }
            catch { readRefused = (error as? NativeFailure) == .expired }
            var writeRefused = false
            do { try await vault.storeAsset(secret, name: "thumb_etag2_960", lease: lease) }
            catch { writeRefused = (error as? NativeFailure) == .expired }
            let lease2 = try await workspace.verify()
            await vault.lock()
            var lockedRefused = false
            do { _ = try await vault.asset(name: "thumb_etag1_960", lease: lease2) }
            catch { lockedRefused = (error as? NativeFailure) == .storageUnavailable }
            return [
                "roundTrip": roundTrip,
                "leakedPlaintext": leakedPlaintext,
                "metadataIntact": metadataIntact,
                "readRefused": readRefused,
                "writeRefused": writeRefused,
                "lockedRefused": lockedRefused,
            ]
        }
        if let session = input["conditionalDetailSession"] as? String {
            let lease = try await workspace.verify()
            _ = try await workspace.snapshot()
            let prefetched = try await workspace.prefetchDetail(session)
            let cachedAfterPrefetch = try await workspace.cachedDetail(session)
            let cursorsUntouchedByPrefetch = (try? await workspace.storedCursors(vault)) == nil
            let reading = try await workspace.beginBody(session)
            let first = try await workspace.readBody(for: reading)
            guard let receipt = reading.publication.apply(first, to: { _ in true }) else { throw NativeFailure.invalidRecord }
            try await workspace.applied(receipt)
            let second = try await workspace.readBody(for: reading)
            var turns = PhoneTranscriptTurns()
            turns.update(first.detail)
            let gen1 = turns.settledGeneration
            turns.update(second.detail)
            let turnsReused = turns.settledGeneration == gen1 && !turns.turns.isEmpty
            let chipMsg = NativeJSON.object(["attachments": .array([.object([
                "id": .string("abcdefghijklmnopqrstuv"), "name": .string("shot.png"), "kind": .string("image"),
                "mime": .string("image/png"), "size": .number(1024),
                "sha256": .string("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
            ])])])
            let chipHashPrefix = PhoneAttachments.chips(chipMsg).first?.etagPrefix ?? ""
            // Verify EncryptedVault asset cache exceeds old 160-file cap (raised to 512).
            let sample = Data("img-thumb".utf8)
            for i in 0..<180 {
                try await vault.storeAsset(sample, name: "thumb-cap-\(i)", lease: lease)
            }
            let firstStillPresent = (try? await vault.asset(name: "thumb-cap-0", lease: lease)) == sample
            let lastStillPresent = (try? await vault.asset(name: "thumb-cap-179", lease: lease)) == sample
            await workspace.endBody(reading)
            _ = await workspace.closeOpening()
            return [
                "prefetched": prefetched?["summary"]["id"].string == session,
                "cachedAfterPrefetch": cachedAfterPrefetch?["summary"]["id"].string == session,
                "cursorsUntouchedByPrefetch": cursorsUntouchedByPrefetch,
                "sameMessageCount": first.detail["messages"].array.count == second.detail["messages"].array.count
                    && !first.detail["messages"].array.isEmpty,
                "turnsReused": turnsReused,
                "chipHashPrefix": chipHashPrefix,
                "vaultAssetCapacityOk": firstStillPresent && lastStillPresent,
            ]
        }
        if let markers = input["initialListMarkers"] as? String {
            return try await transports.exerciseInitialList(workspace, markers: URL(fileURLWithPath: markers, isDirectory: true))
        }
        if let session = input["sideQuestionSession"] as? String {
            return try await sideQuestionFixture(workspace, session: session)
        }
        if let lead = input["mentionLead"] as? String {
            _ = try await workspace.verify()
            return try await teamRoundRetryFixture(workspace, lead: lead)
        }
        if let agent = input["mentionAgent"] as? String, let item = input["mentionItem"] as? String {
            _ = try await workspace.verify()
            return try await workAgentRetryFixture(workspace, agent: agent, item: item)
        }
        if let project = input["desk"] as? String, let agent = input["deskAgent"] as? String,
           let transport = transports.latest?.epoch {
            let access = NativeFileAccess(lease: try await workspace.verify(), transport: transport)
            return try await exerciseProject(workspace, project, agent, access)
        }
        if let project = input["mentionProject"] as? String, let transport = transports.latest?.epoch {
            let access = NativeFileAccess(lease: try await workspace.verify(), transport: transport)
            let live = try await workspace.snapshot(), scope = PhoneMentionScope.project(workspace: project, harness: "standard")
            let all = try await workspace.findMentionFiles("", in: scope, access: access)
            guard let hit = all.files.first(where: { $0.path == "meeting notes.md" }) else { throw NativeFailure.invalidRecord }
            let marker = "@" + hit.root + ":" + hit.path
            let choice = PhoneStartChoice(harnessId: "standard", workspaceId: project, model: PhoneStart.defaultModel(live["catalog"], harnessId: "standard"))
            var fields = PhoneStart.newSessionFields(live["catalog"], choice: choice, prompt: "First " + marker)
            try scope.attach([hit], to: &fields, snapshot: live)
            let create = try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: fields)
            guard let id = try await workspace.submit(create)["sessionId"].string else { throw NativeFailure.invalidRecord }
            for _ in 0..<100 {
                if try await workspace.detail(id)["summary"]["status"].string == "idle" { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            let selected = PhoneMentionScope.session(id), refreshed = try await workspace.snapshot()
            let found = try await workspace.findMentionFiles("meeting", in: selected, access: access)
            guard found.files.map(\.id) == [hit.id] else { throw NativeFailure.invalidRecord }
            var next: [String: NativeJSON] = ["prompt": .string("Next " + marker)]
            try selected.attach(found.files, to: &next, snapshot: refreshed)
            let write = try NativePendingWrite(method: .post, path: "/link/api/tasks/" + id + "/prompt", fields: next)
            _ = try await workspace.submit(write)
            var queue: [String: NativeJSON] = ["queue": .bool(true)], steer: [String: NativeJSON] = ["steer": .bool(true)]
            let blocksQueue = (try? selected.attach(found.files, to: &queue, snapshot: refreshed)) == nil
            let blocksSteer = (try? selected.attach(found.files, to: &steer, snapshot: refreshed)) == nil
            _ = await workspace.closeOpening()
            let afterClose = try? await workspace.findMentionFiles("", in: scope, access: access)
            return ["session": id, "blocksQueue": blocksQueue, "blocksSteer": blocksSteer, "oldWindowClosed": afterClose == nil]
        }
        if let session = input["fileBrowserSession"] as? String, let transport = transports.latest?.epoch {
            let access = NativeFileAccess(lease: try await workspace.verify(), transport: transport)
            _ = try await workspace.snapshot()
            let roots = try await workspace.fileDirectory(session: session, folder: PhoneFileFolder(), access: access)
            guard let root = roots.roots.first else { throw NativeFailure.invalidRecord }
            let top = try await workspace.fileDirectory(session: session, folder: PhoneFileFolder(root: root.id), access: access)
            guard let folder = top.entries.first(where: { $0.kind == .directory && $0.name == "资料 + #" }) else { throw NativeFailure.invalidRecord }
            let location = PhoneFileFolder(root: root.id, dir: folder.name)
            let page = try await workspace.fileDirectory(session: session, folder: location, access: access)
            guard let file = page.entries.first(where: { $0.kind == .file && $0.name == "验收.md" }) else { throw NativeFailure.invalidRecord }
            let matches = try await workspace.findProjectFiles(session: session, query: "验收", access: access)
            let partial = try PhoneFileMatches(.object(["files": .array([]), "truncated": .bool(false),
                "unchecked": .object(["files": .number(1), "directories": .number(2)])]))
            guard matches.uncheckedCount == 0, partial.uncheckedCount == 3,
                  matches.files.contains(where: { $0.root == root.id && $0.path.utf8.elementsEqual(location.appending(file.name).utf8) }) else {
                throw NativeFailure.invalidRecord
            }
            let previews = try await workspace.resolveFile(sessionId: session, reference: location.appending(file.name), rootId: root.id, access: access)
            let previewable = previews["files"].array.first?["file"]["handle"].string != nil
            let path = location.appending(file.name)
            let inline = try await workspace.knownFileReferences(sessionId: session, references: [path, "does-not-exist.txt"], access: access)
            let unsafe = (try? PhoneFileFolder(root: root.id, dir: "../other").path(session: session)) == nil
            let wrongRoot = (try? PhoneFileDirectory(.object(["context": .object(["kind": .string("session"), "sessionId": .string(session)]),
                "roots": .array([]), "entries": .array([]), "truncated": .bool(false)]), session: session, folder: location)) == nil
            _ = try await workspace.install {
                try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity())
            }
            let oldPreview = try? await workspace.resolveFile(sessionId: session, reference: location.appending(file.name), rootId: root.id, access: access)
            let oldList = try? await workspace.fileDirectory(session: session, folder: location, access: access)
            let oldInline = try? await workspace.knownFileReferences(sessionId: session, references: [path], access: access)
            _ = await workspace.closeOpening()
            return ["inlineFiles": inline, "oldPanelClosed": oldPreview == nil && oldList == nil && oldInline == nil, "previewable": previewable, "badFolderRejected": unsafe, "wrongRootRejected": wrongRoot]
        }
        let lease = try await workspace.verify()
        if let target = input["queuedScreenshot"] as? String, let other = input["otherSession"] as? String,
           let marker = input["returnedMarker"] as? String {
            return try await queuedScreenshotFixture(workspace, target: target, other: other, marker: URL(fileURLWithPath: marker),
                renew: input["renewWindow"] as? Bool == true ? lease : nil)
        }
        if let id = input["workSettlementItem"] as? String, let markers = input["workSettlementMarkers"] as? String {
            return try await settledWorkWindowFixture(workspace, vault: vault, lease: lease, item: id, markers: URL(fileURLWithPath: markers))
        }
        if let landed = input["workCreationReceipt"] as? Bool {
            _ = try await workspace.snapshot()
            let change = PhoneWorkChange.creation(title: "移动端草稿", prompt: "保存后不启动", project: nil)
            let request = try change.request()
            do { _ = try await workspace.submit(request); throw NativeFailure.invalidRecord }
            catch { guard (error as? NativeFailure) == .resultUnknown else { throw error } }
            let pending = try await workspace.pendingWrites()
            guard pending.count == 1, let original = pending.first, original.requestId == request.requestId,
                  original.body == request.body, PhoneWorkChange(original) == change else { throw NativeFailure.invalidRecord }
            if landed {
                let answer = try await workspace.submit(original, mustBePending: true)
                guard change.confirmed(by: answer, requestId: original.requestId), try await workspace.pendingWrites().isEmpty else {
                    throw NativeFailure.invalidRecord
                }
            } else {
                do { _ = try await workspace.submit(original, mustBePending: true); throw NativeFailure.invalidRecord }
                catch { guard (error as? NativeFailure) == .resultUnknown else { throw error } }
                guard try await workspace.pendingWrites().first?.requestId == original.requestId else { throw NativeFailure.invalidRecord }
                try await workspace.settlePending(original.requestId)
            }
            let cleared = try await workspace.pendingWrites().isEmpty
            do { _ = try await workspace.submit(original, mustBePending: true); throw NativeFailure.invalidRecord }
            catch { guard (error as? NativeFailure) == .changedElsewhere else { throw error } }
            _ = await workspace.closeOpening()
            return ["confirmed": landed, "cleared": cleared]
        }
        if let id = input["workChangesItem"] as? String, let memberItem = input["workMemberItem"] as? String, let session = input["workMember"] as? String {
            return try await workChangesFixture(workspace, item: id, memberItem: memberItem, session: session, denied: input["workChangesDenied"] as? Bool == true)
        }
        if let standalone = input["boardLifecycleSession"] as? String {
            return try await boardLifecycleFixture(workspace, standaloneSession: standalone)
        }
        if let profile, let itemId = input["workCacheItem"] as? String {
            return try await transports.exerciseLockOpen(workspace, vault: vault, keys: keys, store: profile.store,
                host: profile.host, directory: directory, vaultKey: vaultKey, itemId: itemId)
        }
        if let itemId = input["workCacheItem"] as? String, let markers = input["workCacheMarkers"] as? String {
            return try await transports.exerciseCache(workspace, vault: vault, keys: keys, directory: directory,
                vaultKey: vaultKey, itemId: itemId, markers: URL(fileURLWithPath: markers, isDirectory: true)) {
                try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki,
                    knockKey: device.knockKey, identity: keys.identity())
            }
        }
        if let itemId = input["workTransportItem"] as? String {
            return try await transports.exercise(workspace, keys: keys, lease: lease, itemId: itemId) {
                try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki,
                    knockKey: device.knockKey, identity: keys.identity())
            }
        }
        if input["helperReceipt"] as? Bool == true {
            let catalog = try await workspace.snapshot()["catalog"]
            var draft = try PhoneHelperCreate.choose(catalog, harnessId: "standard", agents: [])
            draft.name = "Receipt fixture helper"
            let write = try PhoneHelperCreate.create(catalog, draft: draft)
            var unknown = false
            do { _ = try await workspace.submit(write) } catch { unknown = (error as? NativeFailure) == .resultUnknown }
            let held = try await workspace.pendingWrites()
            let same = held.count == 1 && held[0].requestId == write.requestId && held[0].body == write.body
            let response = try await workspace.submit(write)
            let id = try PhoneHelperCreate.createdId(response, for: write)
            let cleared = try await workspace.pendingWrites().isEmpty
            await workspace.closeOpening(); await vault.lock()
            return ["unknown": unknown, "sameRequest": same, "createdId": id, "cleared": cleared]
        }
        if input["bodyScript"] as? String == "transcript", let id = input["sessionId"] as? String {
            return try await bodyTranscriptFixture(workspace, id: id)
        }
        if input["bodyScript"] as? String == "window", let id = input["sessionId"] as? String {
            return try await bodyWindowFixture(workspace, id: id)
        }
        if input["bodyScript"] as? String == "shaped", let id = input["sessionId"] as? String, let reads = input["reads"] as? Int {
            return try await bodyShapedFixture(workspace, id: id, reads: reads)
        }
        if input["bodyScript"] as? String == "cadence", let id = input["sessionId"] as? String {
            return try await bodyCadenceFixture(workspace, id: id)
        }
        if let mode = input["bodyScript"] as? String, ["vault-covered", "metadata-covered"].contains(mode), let id = input["sessionId"] as? String {
            return try await bodyBacklogFixture(workspace, vault: vault, id: id, mode: mode)
        }
        if input["bodyScript"] as? String == "ledger-state", let id = input["sessionId"] as? String {
            return try await bodyLedgerFixture(workspace, lease: lease, id: id)
        }
        if input["bodyScript"] as? String == "shadow", let id = input["sessionId"] as? String {
            var result = try await bodyShadowFixture(workspace, vault: vault, id: id)
            // Reopen with the same computer and a newly verified lease. The old workspace closed without endBody.
            let recovered = try EncryptedVault(directory: directory, key: vaultKey, binding: invitation.hostId)
            let next = try NativeWorkspace(device: device, keys: keys, vault: recovered)
            _ = try await next.install {
                try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki,
                    knockKey: device.knockKey, identity: keys.identity())
            }
            _ = try await next.verify()
            _ = try await next.snapshot()
            result["reopenedText"] = try await next.cachedDetail(id)?["liveText"].string ?? ""
            await next.closeOpening()
            return result
        }
        if input["bodyScript"] as? String == "opening", let id = input["sessionId"] as? String {
            return try await bodyOpeningFixture(workspace, id: id)
        }
        if input["bodyScript"] as? String == "reconnect", let id = input["sessionId"] as? String {
            return try await bodyConnectionFixture(workspace, keys: keys, id: id) {
                try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki,
                    knockKey: device.knockKey, identity: keys.identity())
            }
        }
        if let mode = input["bodyScript"] as? String, ["scope", "scope-no-view"].contains(mode), let id = input["sessionId"] as? String {
            return try await bodyScopeFixture(workspace, vault: vault, lease: lease, keys: keys, id: id, mode: mode)
        }
        if let mode = input["bodyScript"] as? String, ["cursor-close", "cursor-scheduled"].contains(mode), let id = input["sessionId"] as? String {
            return try await cursorCoalescingFixture(workspace, vault: vault, id: id, scheduled: mode == "cursor-scheduled") {
                try EncryptedVault(directory: directory, key: vaultKey, binding: invitation.hostId)
            }
        }
        if let mode = input["bodyScript"] as? String, let id = input["sessionId"] as? String {
            return try await bodyOrderingFixture(workspace, vault: vault, id: id, mode: mode)
        }
        if input["bodyPublication"] as? Bool == true {
            return try await bodyReadingFixture(workspace, vault: vault, lease: lease, keys: keys)
        }
        if input["eventProvenance"] as? Bool == true {
            let firstStream = try await workspace.events(expectedLease: lease)
            let secondStream = try await workspace.events(expectedLease: lease)
            var firstEvents = firstStream.events.makeAsyncIterator()
            guard let first = try await firstEvents.next(), let cursor = first.cursor else { throw NativeFailure.invalidRecord }
            let own = try await workspace.accepts(first, from: firstStream, sessionId: nil)
            let crossed = try await workspace.accepts(first, from: secondStream, sessionId: nil)
            var parser = NativeEventParser()
            let wire = Data("id: \(cursor.epoch):\(cursor.sequence)\nevent: \(first.type)\ndata: ".utf8) + first.data + Data("\n\n".utf8)
            guard let copied = try parser.feed(wire).first else { throw NativeFailure.invalidRecord }
            let parsed = try await workspace.accepts(copied, from: firstStream, sessionId: nil)
            let revision = try await workspace.snapshot()["revision"].integer ?? 0
            var refused = false
            do { try await workspace.acknowledge(copied, from: firstStream, sessionId: nil, appliedRevision: revision) }
            catch { refused = true }
            try await workspace.acknowledge(first, from: firstStream, sessionId: nil, appliedRevision: revision)
            await firstStream.cancel(); await secondStream.cancel()
            await workspace.closeOpening(); await vault.lock()
            return ["ownAccepted": own, "crossStreamAccepted": crossed, "parserAccepted": parsed, "parserAckRefused": refused]
        }
        if input["eventRecovery"] as? Bool == true {
            let held = try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: ["mode": .string("chat"), "prompt": .string("Unconfirmed event fixture")])
            try await vault.storeBody(JSONEncoder().encode(held), name: "pending-" + held.requestId, lease: lease)
            try await vault.storeMetadata(JSONEncoder().encode([held.requestId]), name: "pending-index")
            var failure: Error = NativeFailure.invalidRecord
            do {
                let events = try await workspace.events(expectedLease: lease)
                for try await _ in events.events {}
                await events.cancel()
            } catch { failure = error }
            guard let recovery = await PhoneUnlock.recoverStream(failure, current: { true }, readMetadata: { try await workspace.snapshot() })
                else { throw NativeFailure.invalidRecord }
            let action = recovery.action
            var resumed = false
            if action.rawValue == "retryEvents" {
                let events = try await workspace.events(expectedLease: lease)
                for try await event in events.events {
                    resumed = try await workspace.accepts(event, from: events, sessionId: nil)
                    break
                }
                await events.cancel()
            }
            let pending = try await workspace.pendingWrites()
            let valid = lease.valid
            await workspace.closeOpening(); await vault.lock()
            return ["eventFailure": (failure as? NativeFailure)?.rawValue ?? "other", "leaseStillValid": valid,
                "metadataRead": recovery.snapshot != nil, "action": action.rawValue, "resumed": resumed, "pending": pending.count,
                "samePending": pending.first?.requestId == held.requestId && pending.first?.path == held.path
                    && pending.first?.method == held.method && pending.first?.body == held.body]
        }
        if input["agentReadFailures"] as? Bool == true {
            let held = try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: ["mode": .string("chat"), "prompt": .string("Unconfirmed fixture message")])
            try await vault.storeBody(JSONEncoder().encode(held), name: "pending-" + held.requestId, lease: lease)
            try await vault.storeMetadata(JSONEncoder().encode([held.requestId]), name: "pending-index")
            var outcomes: [String] = []
            for _ in 0..<3 {
                do { _ = try await workspace.read("/link/api/custom-agents/general", body: true); outcomes.append("ready") }
                catch { outcomes.append(String(describing: PhoneAgents.readFailure(error))) }
            }
            let read = try await workspace.read("/link/api/custom-agents/general", body: true)
            let live = try await workspace.snapshot()
            let pending = try await workspace.pendingWrites()
            await workspace.closeOpening(); await vault.lock()
            return ["outcomes": outcomes, "transportUsable": read != .null && live["device"]["id"].string == device.deviceId,
                "pending": pending.count, "samePending": pending.first?.requestId == held.requestId && pending.first?.path == held.path
                    && pending.first?.method == held.method && pending.first?.body == held.body,
                "timeout": String(describing: PhoneAgents.readFailure(NativeFailure.resultUnknown))]
        }
        let create = try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: ["mode": .string("chat"), "prompt": .string("Daily Swift conversation")])
        let task = try await workspace.submit(create)
        guard let taskId = task["sessionId"].string else { throw NativeFailure.invalidRecord }
        var settled = false
        for _ in 0..<100 {
            let detail = try await workspace.detail(taskId)
            guard detail["messages"].array.first?["text"].string == "Daily Swift conversation",
                  detail["messages"].array.first?["requestId"].string == create.requestId else { throw NativeFailure.identityMismatch }
            if detail["summary"]["status"].string == "idle" { settled = true; break }
            try await Task.sleep(for: .milliseconds(20))
        }
        guard settled, try await workspace.submit(create)["sessionId"].string == taskId else { throw NativeFailure.invalidRecord }
        _ = try await workspace.snapshot()
        guard let cached = try await workspace.cachedSnapshot(), cached["tasks"].array.contains(where: { $0["id"].string == taskId }) else { throw NativeFailure.storageUnavailable }
        // The list that survives offline holds only what its rows draw, and the bodies stay behind a window.
        guard cached["tasks"].array.allSatisfy({ $0["cwd"] == .null && $0["live"] == .null }), cached["catalog"]["providers"] == .null,
              cached["catalog"]["workspaces"].array.allSatisfy({ Set($0.object.keys) == ["id", "name"] }),
              cached["catalog"]["harnesses"].array.allSatisfy({ Set($0.object.keys) == ["id", "level", "capabilities"] && Set($0["capabilities"].object.keys) == ["display"] }),
              try await workspace.cachedDetail(taskId)?["summary"]["id"].string == taskId,
              try await workspace.cachedDetail("never-read") == nil else { throw NativeFailure.storageUnavailable }
        // A run that has ended answers 继续等 plainly; a note against a settled request is refused, not left unknown.
        guard try await workspace.keepWaiting(sessionId: taskId, runId: "gone", thresholdMs: 1000)["outcome"].string == "ended" else { throw NativeFailure.invalidRecord }
        var noteRefused = false
        do { _ = try await workspace.submit(NativePendingWrite(method: .post, path: "/link/api/approvals/settled-request", fields: ["decision": .string("reject"), "note": .string("改用别的办法")])) }
        catch { noteRefused = (error as? NativeFailure) != .resultUnknown }
        guard noteRefused, try await workspace.pendingWrites().isEmpty else { throw NativeFailure.invalidRecord }
        // An earlier build kept a message for an assistant as an unconfirmed start. It is not offered again, and sent anyway
        // the Host refuses it rather than starting an ordinary session with it.
        let sessions = try await workspace.snapshot()["tasks"].array.count
        let assistantWrite = try NativePendingWrite(method: .post, path: "/link/api/tasks",
            fields: ["prompt": .string("For the assistant"), "assistantId": .string("asst_" + UUID().uuidString.lowercased())])
        try await vault.storeBody(JSONEncoder().encode(assistantWrite), name: "pending-" + assistantWrite.requestId, lease: lease)
        try await vault.storeMetadata(JSONEncoder().encode([assistantWrite.requestId]), name: "pending-index")
        guard try await workspace.pendingWrites().isEmpty else { throw NativeFailure.invalidRecord }
        var assistantRefused = false
        do { _ = try await workspace.submit(assistantWrite) } catch { assistantRefused = (error as? NativeFailure) != .resultUnknown }
        guard assistantRefused, try await workspace.pendingWrites().isEmpty,
              try await workspace.snapshot()["tasks"].array.count == sessions else { throw NativeFailure.invalidRecord }
        // The same build kept group messages, routine changes and assistant memories the same way; this Host has no such routes.
        let groupWrite = try NativePendingWrite(method: .post, path: "/link/api/personal/groups/grp_" + UUID().uuidString.lowercased() + "/messages",
            fields: ["text": .string("For the group")])
        let routineWrite = try NativePendingWrite(method: .delete, path: "/link/api/personal/routines/rtn_" + UUID().uuidString.lowercased(), fields: [:])
        for write in [groupWrite, routineWrite] {
            try await vault.storeBody(JSONEncoder().encode(write), name: "pending-" + write.requestId, lease: lease)
        }
        try await vault.storeMetadata(JSONEncoder().encode([groupWrite.requestId, routineWrite.requestId]), name: "pending-index")
        guard try await workspace.pendingWrites().isEmpty, try await workspace.pendingWrites().isEmpty else { throw NativeFailure.invalidRecord }
        // What the new-session sheet chooses by itself is something this Host accepts from this phone.
        let live = try await workspace.snapshot()
        let choice = PhoneStart.defaults(live["catalog"])
        guard PhoneStart.blocker(live["catalog"], choice: choice) == nil else { throw NativeFailure.invalidRecord }
        let started = try await workspace.submit(NativePendingWrite(method: .post, path: "/link/api/tasks", fields: PhoneStart.fields(live["catalog"], choice: choice, prompt: "Started from the phone")))
        guard let startedId = started["sessionId"].string else { throw NativeFailure.invalidRecord }
        for _ in 0..<100 {
            if try await workspace.detail(startedId)["summary"]["status"].string == "idle" { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        _ = try await workspace.submit(NativePendingWrite(method: .delete, path: "/link/api/tasks/" + startedId, fields: [:]))
        let queuedWrite = try NativePendingWrite(method: .post, path: "/link/api/tasks/" + taskId + "/prompt", fields: ["prompt": .string("Queued Swift follow-up"), "queue": .bool(true)])
        _ = try await workspace.submit(queuedWrite)
        var queuedSettled = false
        for _ in 0..<100 {
            let value = try await workspace.detail(taskId)
            if value["summary"]["status"].string == "idle" {
                guard value["messages"].array.filter({ $0["requestId"].string == queuedWrite.requestId }).count == 1 else { throw NativeFailure.identityMismatch }
                queuedSettled = true; break
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        guard queuedSettled, try await workspace.submit(queuedWrite)["accepted"].bool else { throw NativeFailure.invalidRecord }
        let cancelPath = "/link/api/tasks/" + taskId + "/cancel"
        let controlFields: [String: NativeJSON] = ["requestId": .string(UUID().uuidString)]
        _ = try await workspace.freeAction(path: cancelPath, fields: controlFields)
        guard try await workspace.pendingControl() == nil else { throw NativeFailure.invalidRecord }
        // A dropped acknowledgement can leave this exact encrypted control intent even after the Host settled it.
        try await vault.storeMetadata(NativeJSON.object(["path": .string(cancelPath), "fields": .object(controlFields)]).encoded(), name: "control-pending")
        guard let pendingControl = try await workspace.pendingControl() else { throw NativeFailure.storageUnavailable }
        var changedControlRefused = false
        do { _ = try await workspace.freeAction(path: cancelPath, fields: ["requestId": .string(UUID().uuidString)]) }
        catch { changedControlRefused = (error as? NativeFailure) == .resultUnknown }
        guard changedControlRefused, try await workspace.pendingControl() == pendingControl,
              let controlPath = pendingControl["path"].string else { throw NativeFailure.identityMismatch }
        _ = try await workspace.freeAction(path: controlPath, fields: pendingControl["fields"].object)
        guard try await workspace.pendingControl() == nil else { throw NativeFailure.invalidRecord }
        // User-confirmed abandon clears a stuck control-pending record without sending another request.
        try await vault.storeMetadata(NativeJSON.object(["path": .string(cancelPath), "fields": .object(controlFields)]).encoded(), name: "control-pending")
        guard try await workspace.pendingControl() != nil else { throw NativeFailure.storageUnavailable }
        try await workspace.settlePendingControl()
        guard try await workspace.pendingControl() == nil else { throw NativeFailure.invalidRecord }
        var strictControl = false
        do { _ = try await workspace.freeAction(path: cancelPath, fields: ["requestId": .string(UUID().uuidString), "prompt": .string("forbidden input")]) }
        catch { strictControl = (error as? NativeFailure) == .invalidRecord }
        guard strictControl else { throw NativeFailure.identityMismatch }
        _ = try await workspace.submit(NativePendingWrite(method: .delete, path: "/link/api/tasks/" + taskId, fields: [:]))
        guard try await workspace.pendingWrites().isEmpty else { throw NativeFailure.storageUnavailable }
        await workspace.closeOpening(); await vault.lock()
        return ["windowRequired": true, "sameRequest": true, "cachedList": true, "pendingCleared": true, "controlRecovery": true, "strictControl": true, "phoneWorkspace": true, "assistantWrite": true]
    } catch {
        await workspace.closeOpening(); await vault.lock(); throw error
    }
}

private func exercisesProjectProgress(_ view: NativeJSON) throws -> Bool {
    let head = "\"pj-" + String(repeating: "a", count: 32) + "-"
    var current = view.object
    current["readTag"] = .string(head + String(repeating: "b", count: 32) + "\"")
    let rows = view["messages"].array
    func tail(_ words: String) -> NativeJSON {
        .object(["id": .string("reply"), "role": .string("assistant"), "streaming": .bool(true), "text": .string(words)])
    }
    current["messages"] = .array(rows + [tail("一")])
    let previous = NativeJSON.object(current)
    var patch = current
    patch["progress"] = .bool(true)
    patch["readTag"] = .string(head + String(repeating: "c", count: 32) + "\"")
    patch["messages"] = .array([tail("一二")])
    let resolved = try PhoneProject.resolved(.object(patch), previous: previous)
    guard resolved["messages"].array == rows + [tail("一二")], resolved["memories"] == view["memories"] else { return false }
    func rejected(_ key: String, _ value: NativeJSON) -> Bool {
        var changed = patch
        changed[key] = value
        return (try? PhoneProject.resolved(.object(changed), previous: previous)) == nil
    }
    var lead = patch["coordinator"]!.object
    var active = lead
    active["status"] = .string("running")
    active["runId"] = .string("original-run")
    guard PhoneProject.StopTarget(.object(lead)) == nil, let stop = PhoneProject.StopTarget(.object(active)),
          stop.run == "original-run", stop.session == active["sessionId"]?.string else { return false }
    active["runId"] = .string("newer-run")
    guard PhoneProject.StopTarget(.object(active)) != stop else { return false }
    active.removeValue(forKey: "runId")
    guard PhoneProject.StopTarget(.object(active)) == nil else { return false }
    lead["runId"] = .string("another-run")
    return rejected("projectId", .string("other")) && rejected("milestone", .null)
        && rejected("coordinator", .object(lead)) && rejected("messages", .array([tail("一"), tail("二")]))
}

@MainActor private func exerciseProjectProposal(_ workspace: NativeWorkspace, _ current: PhoneProject, _ first: NativeJSON,
                                               _ access: NativeFileAccess) async throws -> Bool {
    func visible(_ snapshot: NativeJSON) -> PhoneWorkProposalSummary? {
        let board = PhoneBoardSnapshot(snapshot: snapshot, privateAllowed: true, windowOpen: true)
        let cards = current.cards(board, tasks: snapshot["tasks"].array)
        return cards.compactMap { if case let .proposal(row) = $0 { return row }; return nil }.first
    }
    guard let pending = visible(first), pending.entries.map(\.index) == [1, 2], pending.entries.allSatisfy({ $0.prompt == nil }) else {
        return false
    }
    let raw = try await workspace.readWork(.proposal(pending.id), on: access.transport)
    let full = try PhoneWorkProposalDetail(raw, proposalId: pending.id, privateAllowed: true)
    guard let review = full.proposal.scoped(to: current.id), let entry = review.entries.first, entry.prompt == "核对手机重试" else { return false }
    let edits: [NativeJSON] = [.object(["index": .number(Double(entry.index)), "projectId": .string(current.id),
                                       "title": .string(entry.title), "prompt": .string("核对手机重试")])]
    let change = PhoneWorkChange.acceptProposal(proposal: pending.id, revision: pending.revision, entries: edits, project: current.id)
    let write = try change.request()
    guard PhoneWorkChange(write) == change,
          (try? PhoneWorkChange.acceptProposal(proposal: pending.id, revision: pending.revision, entries: edits, project: "another").request()) == nil,
          (try? PhoneWorkChange.dismissProposal(proposal: pending.id, revision: pending.revision, entries: nil, project: current.id).request()) == nil,
          !change.confirmed(by: raw, requestId: write.requestId) else { return false }
    let answer = try await workspace.submit(write)
    let again = try await workspace.submit(write)
    guard answer["proposal"] == again["proposal"], change.confirmed(by: answer, requestId: write.requestId),
          let remaining = visible(try await workspace.snapshot()), remaining.entries.map(\.index) == [2] else { return false }
    let ignore = PhoneWorkChange.dismissProposal(proposal: remaining.id, revision: remaining.revision, entries: [2], project: current.id)
    let dismissal = try ignore.request()
    guard PhoneWorkChange(dismissal) == ignore else { return false }
    let result = try await workspace.submit(dismissal)
    let replay = try await workspace.submit(dismissal)
    let after = try await workspace.snapshot()
    let states = after["workProposals"].array.first?["entries"].array.compactMap { $0["state"].string }
    return ignore.confirmed(by: result, requestId: dismissal.requestId) && result["proposal"] == replay["proposal"]
        && visible(after) == nil && states == ["pending", "accepted", "dismissed"]
}

@MainActor private func exerciseSessionFollow(_ workspace: NativeWorkspace, _ id: String, _ agent: String) async throws -> Bool {
    let initial = try await workspace.snapshot()
    let start = PhoneStart.Destination(workspaceId: id).choice(initial["catalog"])
    let fields = PhoneStart.fields(initial["catalog"], choice: start, prompt: "只读检查工作区")
    let started = try await workspace.submit(NativePendingWrite(method: .post, path: "/link/api/tasks", fields: fields))
    guard let session = started["sessionId"].string else { throw FixtureStage(name: "follow-session") }
    var current = try await workspace.snapshot()
    for _ in 0..<100 {
        if let task = current["tasks"].array.first(where: { $0["id"].string == session }),
           task["status"].string != "running", task["runId"].string != nil { break }
        try await Task.sleep(for: .milliseconds(50))
        current = try await workspace.snapshot()
    }
    guard let source = PhoneSessionFollows.list(current, owner: agent)?.available.first(where: { $0.id == session }),
          source.row.reference.project == id else { throw FixtureStage(name: "follow-source") }
    let follow = try PhoneSessionFollows.start(source, owner: agent, events: "both", duration: "manual", snapshot: current)
    guard try await !workspace.followRecorded(follow) else { throw FixtureStage(name: "follow-before") }
    do {
        _ = try await workspace.submit(follow)
        throw FixtureStage(name: "follow-missing-fault")
    } catch NativeFailure.resultUnknown {}
    let retained = try await workspace.pendingWrites()
    guard let pending = retained.first(where: { $0.requestId == follow.requestId }), pending.body == follow.body,
          try await workspace.followRecorded(pending) else { throw FixtureStage(name: "follow-unknown") }
    let replay = try await workspace.submit(pending, mustBePending: true)
    let after = try await workspace.snapshot()
    guard replay["recorded"].bool, try await workspace.pendingWrites().isEmpty,
          let watching = PhoneSessionFollows.list(after, owner: agent), let row = watching.follows.first,
          watching.follows.count == 1, row.sessions.map({ $0.id }) == [session], row.notices.isEmpty,
          !watching.available.contains(where: { $0.id == session }), PhoneAgents.withoutPrivate(after)["sessionFollows"] == .null,
          (try? PhoneSessionFollows.start(source, owner: agent, events: "result", duration: "once", snapshot: after)) == nil
    else { throw FixtureStage(name: "follow-recorded") }
    var narrowed = after.object, device = after["device"].object
    device["dataScope"] = .string("files")
    narrowed["device"] = .object(device)
    guard PhoneSessionFollows.list(.object(narrowed), owner: agent) == nil,
          (try? PhoneSessionFollows.change(row, snapshot: .object(narrowed))) == nil else { throw FixtureStage(name: "follow-privacy") }
    let stop = try PhoneSessionFollows.change(row, snapshot: after)
    let receipt = try await workspace.submit(stop)
    let fresh = try await workspace.snapshot()
    return PhoneSessionFollows.confirms(stop, with: receipt) && !PhoneSessionFollows.confirms(follow, with: receipt)
        && PhoneSessionFollows.list(fresh, owner: agent)?.follows.isEmpty == true
}

@MainActor private func exerciseProject(_ workspace: NativeWorkspace, _ id: String, _ agent: String,
                                        _ access: NativeFileAccess) async throws -> [String: Any] {
    func current(_ snapshot: NativeJSON) throws -> PhoneProject {
        guard PhoneProject.offered(snapshot), let row = PhoneProject.all(snapshot).first(where: { $0.id == id }) else {
            throw FixtureStage(name: "project-missing")
        }
        return row
    }
    let first = try await workspace.snapshot()
    let original = try current(first)
    let start = PhoneStart.Destination(workspaceId: id).choice(first["catalog"])
    var inaccessible = first.object, offlineCatalog = first["catalog"].object
    offlineCatalog["workspaces"] = .array([.object(["id": .string(id), "unavailable": .string("找不到项目文件夹")])])
    inaccessible["catalog"] = .object(offlineCatalog)
    guard original.available, start.workspaceId == id, start.harnessId != nil, PhoneStart.blocker(first["catalog"], choice: start) == nil,
          (try current(.object(inaccessible))).available == false,
          PhoneStart.blocker(.object(offlineCatalog), choice: start) != nil,
          PhoneStart.blocker(.null, choice: start) != nil else { throw FixtureStage(name: "project-start") }
    let list = PhoneProject.Directory(first)
    let pins = try await workspace.pinProject(id, enabled: true, transport: access.transport)
    let againPinned = try await workspace.pinProject(id, enabled: true, transport: access.transport)
    let savedPins = try await workspace.projectPins()
    let other = PhoneProject.Pins(["default", "other", id, id, "../invalid"])
    let long = PhoneProject.Pins((0..<200).map { "w" + String($0) })
    guard long.ids.count == 128, long.setting("w190", enabled: true).ids == ["w190"] + long.ids.dropLast(),
          long.setting("w18", enabled: true).ids == ["w18"] + long.ids.filter({ $0 != "w18" }) else {
        throw FixtureStage(name: "project-pin-order")
    }
    guard pins == againPinned, pins == savedPins, pins.ids == [id] else { throw FixtureStage(name: "project-pin-storage") }
    guard list[id] == original, other.ids == ["other", id],
          other.available(in: list).contains(original),
          list.remaining(shelves: [], query: " " + original.name + " ").contains(original),
          (try? await workspace.pinProject("default", enabled: true, transport: access.transport)) == nil,
          try await workspace.pinProject(id, enabled: false, transport: access.transport).ids.isEmpty
    else { throw FixtureStage(name: "project-pins") }
    let reviewedPlan = try await exerciseProjectProposal(workspace, original, first, access)
    let followVerified = try await exerciseSessionFollow(workspace, id, agent)
    let empty = try await workspace.projectDetail(original, access: access)
    let preview = try await workspace.projectRole(original, agent: agent, access: access)
    let bind = try original.write(.bind(agent, personal: false, mode: "smart", publication: .release(preview)), detail: empty, snapshot: first)
    _ = try await workspace.submit(bind)
    let automatic = try await workspace.snapshot()
    let beforeChange = try await workspace.projectDetail(current(automatic), access: access)
    inaccessible["projectCoordinators"] = automatic["projectCoordinators"]
    inaccessible["customAgents"] = .array([])
    let offline = try current(.object(inaccessible))
    let tighten = try offline.write(.requireConfirmation, detail: beforeChange, snapshot: .object(inaccessible))
    let narrow = try NativeJSON.decode(tighten.body)
    let change = try await workspace.submit(tighten)
    var stale = change.object
    stale["revision"] = beforeChange["revision"]
    var missing = change.object
    missing["auditMissing"] = .bool(false)
    guard Set(narrow.object.keys) == ["dispatchMode", "requestId", "baseRevision"], narrow["dispatchMode"].string == "always",
          !PhoneProject.confirms(tighten, with: .object(stale), in: automatic),
          !PhoneProject.confirms(tighten, with: .object(missing), in: automatic),
          (try? offline.write(.bind(agent, personal: false, mode: "defaults"), detail: beforeChange, snapshot: .object(inaccessible))) == nil
    else { throw FixtureStage(name: "project-confirmation") }
    let bound = try await workspace.snapshot()
    let project = try current(bound)
    let titles = ["ses_here": "Here", "itm_review": "Todo", "ses_done": "Done"]
    let mentionText = "Check #ses_here, #ses_here, #ses_here_more and #itm_review. #ses_hidden"
    let mention = PhoneProject.references(.object(["role": .string("assistant"), "text": .string(mentionText)]), visible: titles)
    let outside: NativeJSON = .object(["role": .string("user"), "text": .string(mentionText), "outside": .bool(true),
                                       "returnedSessionId": .string("ses_done")])
    guard mention.ids == ["ses_here", "itm_review"], mention.text == "Check #1, #1, #ses_here_more and #2. #ses_hidden",
          PhoneProject.references(outside, visible: titles).ids == ["ses_done"],
          PhoneProject.references(outside, visible: ["ses_here": "Here"]).ids.isEmpty,
          PhoneProject.references(outside, visible: titles).text == mentionText else { throw FixtureStage(name: "project-reference") }
    let role = try await workspace.projectDetail(project, access: access)
    var pending = role.object, coordinator = role["coordinator"].object
    coordinator["startPending"] = .bool(true)
    pending["coordinator"] = .object(coordinator)
    let abandoned = try project.write(.abandonStart, detail: .object(pending), snapshot: bound)
    var limited = bound.object, device = bound["device"].object
    device["dataScope"] = .string("files")
    limited["device"] = .object(device)
    let recovered = try NativeJSON.decode(abandoned.body)
    let confirmed = NativeJSON.object(["requestId": .string(abandoned.requestId), "revision": role["revision"]])
    guard role["coordinator"]["dispatchMode"].string == "always", role["milestone"] == beforeChange["milestone"],
          PhoneProject.confirms(abandoned, with: confirmed, in: bound),
          (try? offline.write(.requireConfirmation, detail: beforeChange, snapshot: .object(limited))) == nil,
          abandoned.path == project.path + "/retire", recovered["abandonStart"] == .bool(true),
          (try? project.write(.retire, detail: .object(pending), snapshot: bound)) == nil,
          (try? project.write(.message("blocked"), detail: .object(pending), snapshot: bound)) == nil,
          (try? project.write(.abandonStart, detail: .object(pending), snapshot: .object(limited))) == nil,
          (try? project.write(.abandonStart, detail: role, snapshot: bound)) == nil else { throw FixtureStage(name: "project-abandon") }
    let malformed = try NativePendingWrite(method: .put, path: project.path, fields: [
        "baseRevision": role["revision"], "goal": .string("new"), "agentId": .string(agent),
    ])
    var rejected = false
    do { _ = try await workspace.submit(malformed) } catch { rejected = (error as? NativeFailure) == .forbidden }
    let note = try project.write(.remember("仅本项目使用"), detail: role, snapshot: bound)
    _ = try await workspace.submit(note)
    let saved = try await workspace.snapshot()
    let updated = try current(saved)
    let detail = try await workspace.projectDetail(updated, access: access)
    let message = try updated.write(.message("iOS 项目统筹验证"), detail: detail, snapshot: saved)
    let receipt = try await workspace.submit(message)
    let replay = try await workspace.submit(message)
    let result = try await workspace.snapshot()
    let final = try current(result)
    var mismatch = receipt.object
    mismatch["sessionId"] = .string("other")
    guard PhoneProject.confirms(message, with: receipt, in: result),
          !PhoneProject.confirms(message, with: .object(mismatch), in: result) else { throw FixtureStage(name: "project-receipt") }
    var view = try await workspace.projectDetail(final, access: access)
    for _ in 0..<100 {
        guard view["coordinator"]["status"].string == "running" else { break }
        try await Task.sleep(for: .milliseconds(50))
        view = try await workspace.projectDetail(final, access: access)
    }
    guard view["coordinator"]["status"].string == "idle" else { throw FixtureStage(name: "project-settlement") }
    let retire = try final.write(.retire, detail: view, snapshot: result)
    _ = try await workspace.submit(retire)
    let renewed = try current(try await workspace.snapshot())
    let next = try await workspace.projectDetail(renewed, access: access)
    guard let prior = PhoneProject.Page.history(next, full: true).first else { throw FixtureStage(name: "project-history") }
    let past = try await workspace.projectDetail(renewed, page: prior, access: access)
    var pinned = past.object
    pinned["hasOlder"] = .bool(true)
    pinned["messages"] = .array(Array(past["messages"].array.suffix(1)))
    guard let before = PhoneProject.Page.older(.object(pinned)) else { throw FixtureStage(name: "project-older") }
    let previous = try await workspace.projectDetail(renewed, page: before, access: access)
    let plain = PhoneAgents.withoutPrivate(result)
    var changed = view.object
    var privateRole = view["coordinator"].object
    privateRole["sharePersonalMemory"] = .bool(true)
    changed["coordinator"] = .object(privateRole)
    let roots = try await workspace.fileDirectory(project: id, harness: "standard", folder: PhoneFileFolder(), access: access)
    guard let root = roots.roots.first else { throw FixtureStage(name: "project-file-root") }
    let folder = PhoneFileFolder(root: root.id)
    let files = try await workspace.fileDirectory(project: id, harness: "standard", folder: folder, access: access)
    guard files.entries.contains(where: { $0.name == "项目记录.md" }) else { throw FixtureStage(name: "project-file-list") }
    let reference = try await workspace.projectFile(id, harness: "standard", folder: folder, name: "项目记录.md", access: access)
    guard let file = reference["files"].array.first?["file"], let handle = file["handle"].string,
          let etag = file["etag"].string, let size = file["size"].integer else { throw FixtureStage(name: "project-file-reference") }
    let text = try await workspace.fileBytes(handle: handle, etag: etag, offset: 0, count: Int(size), access: access)
    await workspace.invalidateContentWindow(access.lease)
    let closed = (try? await workspace.projectDetail(renewed, access: access)) == nil
    let closedPage = (try? await workspace.projectDetail(renewed, page: prior, access: access)) == nil
    let closedRole = (try? await workspace.projectRole(renewed, agent: agent, access: access)) == nil
    return [
        "text": String(decoding: text, as: UTF8.self), "windowClosed": closed && closedPage && closedRole,
        "released": preview.content == "先列出需要核对的结论" && role["coordinator"]["sharedRole"].string == "current",
        "archived": previous["messages"].array.first?["text"].string == "iOS 项目统筹验证"
            && past["memories"].array.isEmpty && next["messages"].array.isEmpty && !prior.accepts(next, full: true),
        "sameReceipt": receipt == replay && receipt["sessionId"] == view["coordinator"]["sessionId"],
        "progress": try exercisesProjectProgress(view), "reviewedPlan": reviewedPlan, "followVerified": followVerified,
        "remembered": view["memories"].array.first?["text"].string == "仅本项目使用",
        "requestRejected": rejected,
        "staleRefused": !final.accepts(empty, full: true),
        "protected": !final.accepts(.object(changed), full: false),
        "noLeak": plain["projectCoordinators"] == .null && !plain["tasks"].array.contains(where: { $0["id"] == receipt["sessionId"] }),
    ]
}
