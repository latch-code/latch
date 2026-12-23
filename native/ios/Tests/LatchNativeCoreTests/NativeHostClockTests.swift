import Foundation
import XCTest
@testable import LatchNativeCore

final class NativeHostClockTests: XCTestCase {
    private let wall = Date(timeIntervalSince1970: 1_800_000_000)
    private let start = ContinuousClock.now

    /** An answer read `at` seconds in, from a Host `ahead` of this device, that was `late` seconds old by then. */
    private func observe(_ clock: inout NativeHostClock, at: Double, ahead: Double, late: Double = 0) {
        let received = wall.addingTimeInterval(at)
        clock.observe(hostTime: received.addingTimeInterval(ahead - late), receivedAt: received, now: start.advanced(by: .seconds(at)))
    }

    func testLateSampleDoesNotMoveTheEstimateBack() {
        var clock = NativeHostClock()
        observe(&clock, at: 0, ahead: 2)
        observe(&clock, at: 1, ahead: 2, late: 6)
        XCTAssertEqual(clock.offset, 2, accuracy: 0.001)
        observe(&clock, at: 11, ahead: 2, late: 0.2)
        XCTAssertEqual(clock.offset, 2, accuracy: 0.001)
    }

    func testLargerSampleIsAdoptedAtOnce() {
        var clock = NativeHostClock()
        observe(&clock, at: 0, ahead: -3, late: 5)
        XCTAssertEqual(clock.offset, -8, accuracy: 0.001)
        observe(&clock, at: 0.1, ahead: -3, late: 0.05)
        XCTAssertEqual(clock.offset, -3.05, accuracy: 0.001)
    }

    func testSustainedLowerReadingIsAdoptedAfterTheBound() {
        var clock = NativeHostClock()
        observe(&clock, at: 0, ahead: 10)
        // The Host's clock was set back; every answer since says so, one of them late.
        observe(&clock, at: 5, ahead: 4, late: 0.1)
        observe(&clock, at: 34, ahead: 4, late: 0.1)
        XCTAssertEqual(clock.offset, 10, accuracy: 0.001)
        observe(&clock, at: 35, ahead: 4, late: 7)
        XCTAssertEqual(clock.offset, 3.9, accuracy: 0.001)
    }

    /** After a quiet spell the first answer can be a body held for minutes: it waits for others to agree. */
    func testOneOldSampleAfterAQuietSpellIsNotAdopted() {
        var clock = NativeHostClock()
        observe(&clock, at: 0, ahead: 2)
        observe(&clock, at: 600, ahead: 2, late: 300)
        XCTAssertEqual(clock.offset, 2, accuracy: 0.001)
        observe(&clock, at: 635, ahead: 2, late: 0.2)
        XCTAssertEqual(clock.offset, 1.8, accuracy: 0.001)
    }

    func testResetForgetsTheOtherComputer() {
        var clock = NativeHostClock()
        observe(&clock, at: 0, ahead: 90)
        observe(&clock, at: 1, ahead: 0)
        clock.reset()
        XCTAssertEqual(clock, NativeHostClock())
        XCTAssertEqual(clock.offset, 0)
        observe(&clock, at: 2, ahead: -1)
        XCTAssertEqual(clock.offset, -1, accuracy: 0.001)
    }
}
