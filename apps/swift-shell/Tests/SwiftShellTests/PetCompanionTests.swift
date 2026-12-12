
import XCTest
@testable import SwiftShell

final class PetCompanionTests: XCTestCase {
    func testPetChannels() async throws {
        let router = BridgeRouter.shared

        let status = try await router.invoke(channel: "get_proactive_status", args: [:])?.objectValue
        XCTAssertNotNil(status)
        XCTAssertEqual(status?["enabled"], .bool(true))

        let enabled = try await router.invoke(channel: "set_proactive_enabled", args: ["enabled": .bool(false)])?.objectValue
        XCTAssertEqual(enabled?["enabled"], .bool(false))

        let snooze = try await router.invoke(channel: "snooze_proactive", args: ["minutes": .number(30)])?.objectValue
        XCTAssertGreaterThan(snooze?["snoozeUntil"]?.numberValue ?? 0, Date().timeIntervalSince1970 * 1000)

        let dismissed = try await router.invoke(channel: "dismiss_proactive_nudge", args: [:])
        XCTAssertEqual(dismissed, .bool(false))

        _ = try await router.invoke(channel: "set_proactive_enabled", args: ["enabled": .bool(true)])

        let visual = try await router.invoke(channel: "set_visual_perception_enabled", args: ["enabled": .bool(true)])?.objectValue
        XCTAssertEqual(visual?["visualPerceptionEnabled"], .bool(true))

        let shown = try await router.invoke(channel: "show_pet_window", args: [:])
        XCTAssertEqual(shown, .bool(true))
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        let visible = try await router.invoke(channel: "get_pet_window_state", args: [:])
        XCTAssertEqual(visible, .bool(true))

        let expanded = try await router.invoke(channel: "set_pet_expanded", args: ["expanded": .bool(true)])
        XCTAssertEqual(expanded, .bool(true))

        let ctx = try await router.invoke(channel: "get_pet_companion_context", args: [:])?.objectValue
        XCTAssertEqual(ctx?["expanded"], .bool(true))

        _ = try await router.invoke(channel: "set_pet_expanded", args: ["expanded": .bool(false)])
        _ = try await router.invoke(channel: "hide_pet_window", args: [:])
    }
}
