import CryptoKit
import Foundation
import LocalAuthentication
import Security

/** Non-migrating App Group keys protecting public approval and local companion session previews rendered by the widget. */
enum ApprovalSessionPreview {
    struct Details: Codable {
        let title: String
        let fileName: String?
    }

    struct AlertDetails: Codable {
        let title: String
        let project: String?
        let excerpt: String?
    }

    private static let companionAccount = "local-companion"
    private static let companionContext = Data("latch-ios-companion-session:v1".utf8)

    private static func query(route: String, service: String = "codes.latch.approval-preview.v1") -> [CFString: Any]? {
        guard (service != "codes.latch.approval-preview.v1" || UUID(uuidString: route) != nil),
              let group = Bundle.main.object(forInfoDictionaryKey: "LatchAppGroup") as? String,
              group.hasPrefix("group.") else { return nil }
        return [kSecClass: kSecClassGenericPassword, kSecAttrService: service,
                kSecAttrAccount: route, kSecAttrAccessGroup: group, kSecAttrSynchronizable: false]
    }

    static func key(route: String, create: Bool = false) -> Data? {
        guard let query = query(route: route) else { return nil }
        return readOrCreate(query: query, create: create)
    }

    private static func companionKey(create: Bool = false) -> Data? {
        guard let query = query(route: companionAccount, service: "codes.latch.companion-preview.v1") else { return nil }
        return readOrCreate(query: query, create: create)
    }

    private static func readOrCreate(query: [CFString: Any], create: Bool) -> Data? {
        let (status, data) = read(query)
        if status == errSecSuccess { return data }
        guard status == errSecItemNotFound, create else { return nil }

        let generated = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        switch store(generated, query: query) {
        case errSecSuccess: return generated
        case errSecDuplicateItem: return read(query).1
        default: return nil
        }
    }

    private static func read(_ query: [CFString: Any]) -> (OSStatus, Data?) {
        var read = query
        let context = LAContext()
        context.interactionNotAllowed = true
        read[kSecUseAuthenticationContext] = context
        read[kSecReturnData] = true
        read[kSecMatchLimit] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &value)
        guard status == errSecSuccess, let data = value as? Data, data.count == 32 else { return (status, nil) }
        return (status, data)
    }

    private static func store(_ data: Data, query: [CFString: Any]) -> OSStatus {
        var item = query
        // WidgetKit can first render a push while the screen is locked, after the owner has unlocked once.
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        item[kSecValueData] = data
        return SecItemAdd(item as CFDictionary, nil)
    }

    static func remove(route: String) {
        guard let query = query(route: route) else { return }
        _ = SecItemDelete(query as CFDictionary)
    }

    static func removeCompanionKey() {
        guard let query = query(route: companionAccount, service: "codes.latch.companion-preview.v1") else { return }
        _ = SecItemDelete(query as CFDictionary)
    }

    static func open(_ sealed: String?, attributes: LatchQuestionAttributes) -> Details? {
        guard attributes.approval == true, let route = attributes.route,
              let ticket = attributes.ticket, ticket.count == 32,
              ticket.allSatisfy({ "0123456789abcdef".contains($0) }),
              let sealed, sealed.utf8.count <= 2_048, let bytes = Data(base64Encoded: sealed),
              let box = try? AES.GCM.SealedBox(combined: bytes), let key = key(route: route) else { return nil }
        let context = Data("latch-ios-approval-session:v1\n\(route)\n\(ticket)".utf8)
        return decrypt(box, key: key, context: context)
    }

    /** Opens an encrypted non-private alert title + optional excerpt payload bound to one route and ticket. */
    static func openAlert(_ sealed: String?, route: String, ticket: String) -> AlertDetails? {
        guard UUID(uuidString: route) != nil, ticket.count == 32,
              ticket.allSatisfy({ "0123456789abcdef".contains($0) }),
              let sealed, sealed.utf8.count <= 2_048, let bytes = Data(base64Encoded: sealed),
              let box = try? AES.GCM.SealedBox(combined: bytes), let key = key(route: route) else { return nil }
        let context = Data("latch-ios-alert-session:v1\n\(route)\n\(ticket)".utf8)
        guard let plaintext = try? AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: context),
              let details = try? JSONDecoder().decode(AlertDetails.self, from: plaintext),
              safe(details.title, limit: 96) else { return nil }
        let project = details.project.flatMap { safe($0, limit: 60) ? $0 : nil }
        let excerpt = details.excerpt.flatMap { safe($0, limit: 160) ? $0 : nil }
        return AlertDetails(title: details.title, project: project, excerpt: excerpt)
    }

    /** Seals a non-private single-session title for the local companion Live Activity; never leaves the device in plaintext. */
    static func sealCompanionTitle(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard safe(trimmed, limit: 96), let key = companionKey(create: true),
              let payload = try? JSONEncoder().encode(Details(title: trimmed, fileName: nil)),
              let sealed = try? AES.GCM.seal(payload, using: SymmetricKey(data: key), authenticating: companionContext),
              let combined = sealed.combined else { return nil }
        return combined.base64EncodedString()
    }

    static func openCompanionTitle(_ sealed: String?, attributes: LatchQuestionAttributes) -> String? {
        guard attributes.route == nil, let sealed, sealed.utf8.count <= 2_048,
              let bytes = Data(base64Encoded: sealed),
              let box = try? AES.GCM.SealedBox(combined: bytes),
              let key = companionKey(create: false) else { return nil }
        return decrypt(box, key: key, context: companionContext)?.title
    }

    #if LATCH_SCREENS && targetEnvironment(simulator)
    static func installFixtureKey(_ data: Data, route: String) -> (write: OSStatus, read: OSStatus) {
        guard data.count == 32, let query = query(route: route) else { return (errSecParam, errSecParam) }
        let saved = store(data, query: query)
        let (loaded, existing) = read(query)
        return (saved == errSecDuplicateItem && existing == data ? errSecSuccess : saved, loaded)
    }
    #endif

    private static func decrypt(_ box: AES.GCM.SealedBox, key: Data, context: Data) -> Details? {
        guard let plaintext = try? AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: context),
              let details = try? JSONDecoder().decode(Details.self, from: plaintext),
              safe(details.title, limit: 96) else { return nil }
        let name = details.fileName.flatMap { name in
            safe(name, limit: 128) && !name.contains("/") && !name.contains("\\") && name != "." && name != ".." ? name : nil
        }
        return Details(title: details.title, fileName: name)
    }

    private static func safe(_ value: String, limit: Int) -> Bool {
        !value.isEmpty && value.unicodeScalars.count <= limit && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
            && value.unicodeScalars.allSatisfy { scalar in
                switch scalar.properties.generalCategory {
                case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .unassigned: false
                default: true
                }
            }
    }
}
