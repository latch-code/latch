import CryptoKit
import Foundation
import LocalAuthentication
import Security
import UserNotifications

/**
 * Unseals end-to-end encrypted session titles and latest reply excerpts for non-private APNs alerts on-device using
 * the per-route App Group Keychain key. Private sessions never carry `alertSession` and always stay generic; failures
 * or pre-first-unlock deliveries fall back cleanly to the Host's closed-vocabulary alert.
 */
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    private struct AlertDetails: Decodable {
        let title: String
        let project: String?
        let excerpt: String?
    }

    private let lock = NSLock()
    private var pendingHandler: ((UNNotificationContent) -> Void)?
    private var fallbackContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        guard let best = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        lock.lock()
        pendingHandler = contentHandler
        fallbackContent = best
        lock.unlock()

        let info = request.content.userInfo
        if let route = info["route"] as? String,
           let ticket = info["ticket"] as? String,
           let sealed = info["alertSession"] as? String,
           let details = Self.openAlert(sealed, route: route, ticket: ticket) {
            best.title = details.title
            best.subtitle = ""
            if let excerpt = details.excerpt, !excerpt.isEmpty {
                best.body = excerpt
            }
        }
        deliver(best)
    }

    override func serviceExtensionTimeWillExpire() {
        lock.lock()
        let content = fallbackContent
        lock.unlock()
        if let content {
            deliver(content)
        }
    }

    private func deliver(_ content: UNNotificationContent) {
        lock.lock()
        let handler = pendingHandler
        pendingHandler = nil
        fallbackContent = nil
        lock.unlock()
        handler?(content)
    }

    private static func openAlert(_ sealed: String, route: String, ticket: String) -> AlertDetails? {
        guard UUID(uuidString: route) != nil,
              ticket.count == 32,
              ticket.allSatisfy({ "0123456789abcdef".contains($0) }),
              sealed.utf8.count <= 2_048,
              let bytes = Data(base64Encoded: sealed),
              let box = try? AES.GCM.SealedBox(combined: bytes),
              let key = readKey(route: route) else { return nil }
        let aad = Data("latch-ios-alert-session:v1\n\(route)\n\(ticket)".utf8)
        guard let plaintext = try? AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad),
              let details = try? JSONDecoder().decode(AlertDetails.self, from: plaintext),
              safe(details.title, limit: 96) else { return nil }
        let project = details.project.flatMap { safe($0, limit: 60) ? $0 : nil }
        let excerpt = details.excerpt.flatMap { safe($0, limit: 160) ? $0 : nil }
        return AlertDetails(title: details.title, project: project, excerpt: excerpt)
    }

    private static func readKey(route: String) -> Data? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "LatchAppGroup") as? String,
              group.hasPrefix("group.") else { return nil }
        let context = LAContext()
        context.interactionNotAllowed = true
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "codes.latch.approval-preview.v1",
            kSecAttrAccount: route,
            kSecAttrAccessGroup: group,
            kSecAttrSynchronizable: false,
            kSecUseAuthenticationContext: context,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        guard status == errSecSuccess, let data = value as? Data, data.count == 32 else { return nil }
        return data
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
