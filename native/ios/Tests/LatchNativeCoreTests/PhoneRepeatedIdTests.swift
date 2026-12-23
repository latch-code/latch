import XCTest
@testable import LatchNativeCore

/** A Host that repeats an ID must cost one row, not the App. */
final class PhoneRepeatedIdTests: XCTestCase {
    private let agent = "agt_00000000-0000-0000-0000-000000000001"

    private func snapshot() throws -> NativeJSON {
        try JSONDecoder().decode(NativeJSON.self, from: Data("""
        {
          "catalog": { "features": { "customAgents": true, "singleAgentChat": true }, "workspaces": [], "harnesses": [] },
          "device": { "dataScope": "all" },
          "customAgents": [
            { "id": "\(agent)", "name": "First", "available": true },
            { "id": "\(agent)", "name": "Second", "available": true }
          ],
          "tasks": [
            { "id": "s1", "title": "First", "status": "waiting-approval", "agent": { "customAgentId": "\(agent)" }, "updatedAt": "2026-12-23T10:00:00Z" },
            { "id": "s1", "title": "Second", "status": "waiting-approval", "agent": { "customAgentId": "\(agent)" }, "updatedAt": "2026-12-23T09:00:00Z" }
          ],
          "approvals": [{ "id": "a1", "sessionId": "s1" }]
        }
        """.utf8))
    }

    func testTabDotsCountARepeatedSessionOnce() throws {
        XCTAssertEqual(PhoneTabs.waitingCount(try snapshot()), 1)
        XCTAssertEqual(PhoneTabs.waitingCount(try snapshot(), space: .code) + PhoneTabs.waitingCount(try snapshot(), space: .agents), 1)
    }

    func testDashboardListsARepeatedAgentOnce() throws {
        let dashboard = PhoneAgentsDashboard.build(try snapshot(), windowOpen: true, connected: true)
        XCTAssertEqual(dashboard.rows.map(\.id), [agent])
        XCTAssertEqual(dashboard.rows.first?.entry.name, "First")
        XCTAssertEqual(dashboard.workbenches[agent]?.entry.name, "First")
        XCTAssertEqual(Set(dashboard.workbenches[agent]?.attentionTopics.map(\.id) ?? []), ["s1"])
        XCTAssertEqual(PhoneAgentsDashboard.unifiedChats(rows: dashboard.rows, rooms: [], connected: true).feed.map(\.rawId), [agent])
    }
}
