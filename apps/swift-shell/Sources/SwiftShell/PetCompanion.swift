import AppKit
import WebKit

/// Pet companion window + proactive state, porting `apps/desktop/electron/main.ts`
/// pet-companion controls (simplified P0: in-memory preferences, no preference
/// learner, no ambient capture watcher; proactive evaluation uses daemon
/// `proactive_evaluate`, native open_url / activate_app supported).
final class PetCompanion: NSObject, @unchecked Sendable {
    static let shared = PetCompanion()

    var petWindow: NSPanel?
    var petController: ShellController?
    private var petServerRoot: URL?

    var expanded = false
    var proactiveEnabled = true
    var proactiveSnoozeUntil: Double = 0   // epoch millis
    var visualPerceptionEnabled = false
    var screenPermissionGranted: Bool { CGPreflightScreenCaptureAccess() }
    var proactiveNudge: JSONValue? = nil
    var ambientRadar: JSONValue = .null
    var ambientContext: JSONValue = .null
    var lastExternalApp: (appName: String, bundleId: String)?

    private let lock = NSLock()

    // MARK: - Window

    // Same geometry as Electron's pet window (main.ts PET_COMPACT_* / PET_EXPANDED_*).
    static let compactSize = NSSize(width: 210, height: 264)
    static let expandedSize = NSSize(width: 468, height: 548)

    func createPetWindow() {
        DispatchQueue.main.async { [weak self] in self?._createPetWindowOnMain() }
    }

    private func _createPetWindowOnMain() {
        if let w = petWindow, w.isVisible || true { /* existing */ }
        guard petWindow == nil else { petWindow?.orderFrontRegardless(); return }

        let controller = ShellController(query: "?window=pet", transparent: true)
        petController = controller

        let panel = NSPanel(
            contentRect: NSRect(origin: .zero, size: Self.compactSize),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered, defer: false
        )
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hasShadow = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.acceptsMouseMovedEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        // Electron starts the pet click-through and lets the renderer toggle it.
        panel.ignoresMouseEvents = true
        panel.contentView = controller.webView

        // Bottom-right anchor with Electron's 20/18 margins.
        if let screen = NSScreen.main {
            let f = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(x: f.maxX - Self.compactSize.width - 20, y: f.minY + 18))
        }
        petWindow = panel
        panel.orderFrontRegardless()

        BridgeRouter.shared.attachPet(webView: controller.webView)
        controller.load()   // `ShellController.load()` not `MainActor`; called on main here
    }

    func show() {
        captureLastExternal()
        DispatchQueue.main.async { [weak self] in
            self?._createPetWindowOnMain()
            self?.petWindow?.orderFrontRegardless()
            self?.emitState()
        }
    }

    func hide() {
        DispatchQueue.main.async { [weak self] in
            self?.petWindow?.orderOut(nil)
            self?.emitState()
        }
    }

    func toggle() { if isVisible { hide() } else { show() } }
    var isVisible: Bool { petWindow?.isVisible ?? false }

    func shutdown() { DispatchQueue.main.async { [weak self] in self?.petWindow?.close(); self?.petWindow = nil } }

    // MARK: - Geometry / expansion

    func setExpanded(_ newExpanded: Bool, preserveAmbient: Bool = false) -> Bool {
        expanded = newExpanded
        if !preserveAmbient { /* would re-capture ambient */ }
        syncGeometry()
        emitState(extra: ["expanded": .bool(expanded)])
        return expanded
    }

    func syncGeometry() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let w = self.petWindow else { return }
            let size = self.expanded ? Self.expandedSize : Self.compactSize
            // Keep the bottom-right anchor pinned so the pet never shifts when resizing.
            let anchorRight = w.frame.maxX
            let anchorBottom = w.frame.minY
            var next = NSRect(x: anchorRight - size.width, y: anchorBottom, width: size.width, height: size.height)
            if let screen = w.screen ?? NSScreen.main {
                let wa = screen.visibleFrame
                next.origin.x = max(wa.minX + 12, min(wa.maxX - size.width - 12, next.origin.x))
                next.origin.y = max(wa.minY + 12, min(wa.maxY - size.height - 12, next.origin.y))
            }
            w.setFrame(next, display: true, animate: false)
            if self.expanded { w.makeKeyAndOrderFront(nil) } else { w.orderFrontRegardless() }
        }
    }

    func moveBy(dx: Int, dy: Int) {
        DispatchQueue.main.async { [weak self] in
            guard let w = self?.petWindow else { return }
            let p = w.frame.origin
            w.setFrameOrigin(NSPoint(x: p.x + CGFloat(dx), y: p.y + CGFloat(dy)))
        }
    }

    func setMousePassthrough(_ ignore: Bool) {
        DispatchQueue.main.async { [weak self] in self?.petWindow?.ignoresMouseEvents = ignore }
    }

    func showContextMenu() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let w = self.petWindow else { return }
            let menu = NSMenu()
            let toggleItem = NSMenuItem(title: self.expanded ? "收起桌面伴侣" : "唤醒桌面伴侣对话", action: #selector(menuToggleExpanded), keyEquivalent: "")
            toggleItem.target = self; menu.addItem(toggleItem)
            let scanItem = NSMenuItem(title: "⚡ 立即主动洞察当前桌面", action: #selector(menuScan), keyEquivalent: "")
            scanItem.target = self; menu.addItem(scanItem)
            menu.addItem(.separator())
            let proactiveItem = NSMenuItem(title: "主动式 AI 感知", action: #selector(menuToggleProactive), keyEquivalent: "")
            proactiveItem.target = self; proactiveItem.state = self.proactiveEnabled ? .on : .off; menu.addItem(proactiveItem)
            let hideItem = NSMenuItem(title: "隐藏桌宠", action: #selector(menuHide), keyEquivalent: "")
            hideItem.target = self; menu.addItem(hideItem)
            let pt = NSEvent.mouseLocation
            menu.popUp(positioning: nil, at: NSPoint(x: w.frame.minX + 10, y: w.frame.minY + 10), in: nil)
            _ = pt
        }
    }

    @objc func menuToggleExpanded() { _ = setExpanded(!expanded) }
    @objc func menuScan() { Task { _ = await triggerProactiveNow() } }
    @objc func menuToggleProactive() { _ = setProactiveEnabled(!proactiveEnabled) }
    @objc func menuHide() { hide() }

    // MARK: - Proactive state

    func emitState(extra: [String: JSONValue] = [:]) {
        var payload: [String: JSONValue] = [
            "expanded": .bool(expanded),
            "proactiveNudge": proactiveNudge ?? .null,
            "proactiveEnabled": .bool(proactiveEnabled),
            "proactiveSnoozeUntil": .number(proactiveSnoozeUntil),
            "visualPerceptionEnabled": .bool(visualPerceptionEnabled),
            "screenPermissionGranted": .bool(screenPermissionGranted),
            "ambientRadar": ambientRadar,
        ]
        for (k, v) in extra { payload[k] = v }
        BridgeRouter.shared.push(channel: "aether:pet-state", payload: .object(payload))
    }

    func petRendererReady() -> Bool {
        emitState()
        return true
    }

    func getPetCompanionContext() -> JSONValue {
        .object([
            "expanded": .bool(expanded),
            "activeSessionId": .null,
            "ambientContext": ambientContext,
            "proactiveEnabled": .bool(proactiveEnabled),
            "proactiveSnoozeUntil": .number(proactiveSnoozeUntil),
            "visualPerceptionEnabled": .bool(visualPerceptionEnabled),
            "screenPermissionGranted": .bool(screenPermissionGranted),
            "proactiveNudge": proactiveNudge ?? .null,
            "ambientRadar": ambientRadar,
        ])
    }

    func getProactiveStatus() -> JSONValue {
        .object([
            "enabled": .bool(proactiveEnabled),
            "snoozeUntil": .number(proactiveSnoozeUntil),
            "visualPerceptionEnabled": .bool(visualPerceptionEnabled),
            "screenPermissionGranted": .bool(screenPermissionGranted),
            "currentNudge": proactiveNudge ?? .null,
            "ambientRadar": ambientRadar,
        ])
    }

    func setProactiveEnabled(_ enabled: Bool) -> JSONValue {
        proactiveEnabled = enabled
        if enabled { proactiveSnoozeUntil = 0 } else { clearNudge(silent: true); proactiveSnoozeUntil = 0 }
        emitState()
        return .object(["enabled": .bool(enabled), "snoozeUntil": .number(proactiveSnoozeUntil)])
    }

    func setVisualPerceptionEnabled(_ enabled: Bool) -> JSONValue {
        visualPerceptionEnabled = enabled
        emitState()
        return .object(["visualPerceptionEnabled": .bool(enabled), "screenPermissionGranted": .bool(screenPermissionGranted)])
    }

    func snoozeProactive(minutes: Double = 30) -> JSONValue {
        let now = Date().timeIntervalSince1970 * 1000
        proactiveSnoozeUntil = now + max(0, minutes) * 60_000
        if minutes > 0 { clearNudge(silent: true) } else { emitState() }
        return .object(["snoozeUntil": .number(proactiveSnoozeUntil)])
    }

    @discardableResult
    func clearNudge(id: String? = nil, accepted: Bool = false, autoExpired: Bool = false, silent: Bool = false) -> Bool {
        if let id, let current = proactiveNudge, current["id"]?.stringValue != id { return false }
        let had = proactiveNudge != nil
        proactiveNudge = nil
        if had, accepted || !autoExpired {
            // preference learning omitted in P0
        }
        if !silent { emitState(extra: ["proactiveNudge": .null]) }
        return had
    }

    func recordProactiveFeedback(triggerKind: String?, outcome: String, urlIntent: String? = nil, url: String? = nil) -> Bool {
        _ = (triggerKind, outcome, urlIntent, url)   // preference persistence omitted in P0
        return true
    }

    // MARK: - Trigger

    func triggerProactiveNow(forceRetryPermissions: Bool = false) async -> JSONValue {
        _ = forceRetryPermissions
        // Gather minimal ambient context.
        let active = SystemTools.activeApp().objectValue ?? [:]
        let pasteboardText: String = await MainActor.run { NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(120).description ?? "" }
        let clipboardHasImage = await MainActor.run { NSPasteboard.general.canReadObject(forClasses: [NSImage.self], options: nil) }
        let appName = active["name"]?.stringValue ?? "Finder"
        let windowTitle = active["title"]?.stringValue ?? ""
        let context: JSONValue = .object([
            "capturedAt": .number(Date().timeIntervalSince1970 * 1000),
            "appName": .string(appName),
            "windowTitle": .string(windowTitle),
            "isBrowser": .bool(["Safari", "Google Chrome", "Microsoft Edge", "Arc", "Firefox", "Chromium"].contains(appName)),
            "isSelf": .bool(appName.contains("AetherOS") || appName.contains("SwiftShell")),
            "clipboardText": pasteboardText.isEmpty ? .null : .string(pasteboardText),
            "clipboardHasImage": .bool(clipboardHasImage),
        ])
        ambientContext = context
        let ms = Int(Date().timeIntervalSince1970 * 1000)
        let candidate: [String: JSONValue] = [
            "triggerKind": .string("manual_scan"),
            "manual": .bool(true),
            "fingerprint": .string("manual:\(ms)"),
            "priority": .string("high"),
            "recentTrail": .array([]),
            "context": context,
        ]
        // `appOp` merges input; pass explicit fields. Use DaemonClient.appOp with no extras; input arg unused.
        let result = (try? await DaemonClient.shared.appOp("proactive_evaluate", candidate, timeoutMs: 9_500)) ?? .object(["shouldNudge": .bool(false), "reason": .string("ipc_error")])
        let shouldNudge = result["shouldNudge"]?.boolValue == true
        if shouldNudge, let nudge = result["nudge"]?.objectValue {
            let payload = JSONValue.object(nudge)
            proactiveNudge = payload
            emitState(extra: ["proactiveNudge": payload])
            return .object(["shouldNudge": .bool(true), "nudge": payload])
        }
        return .object(["shouldNudge": .bool(false), "reason": result["reason"] ?? .string("none")])
    }

    // MARK: - Native proactive actions

    func executeProactiveNativeAction(kind: String, url: String?, appName: String?, bundleId: String?, triggerKind: String? = nil, nudgeId: String? = nil) async -> JSONValue {
        switch kind {
        case "open_url":
            let raw = (url ?? "").trimmingCharacters(in: .whitespaces)
            guard let cleanUrl = extractClipboardUrl(raw), let u = URL(string: cleanUrl), u.scheme == "https" || u.scheme == "http" else {
                return .object(["ok": .bool(false), "error": .string("无效的链接地址")])
            }
            let ok = await MainActor.run { NSWorkspace.shared.open(u) }
            _ = recordProactiveFeedback(triggerKind: triggerKind, outcome: "accepted", urlIntent: "open_url", url: cleanUrl)
            collapseAfterNativeAction(id: nudgeId)
            return .object(["ok": .bool(ok), "kind": .string("open_url"), "url": .string(cleanUrl)])
        case "activate_app":
            let name = (appName ?? "").trimmingCharacters(in: .whitespaces)
            let bid = (bundleId ?? "").trimmingCharacters(in: .whitespaces)
            let ok = await activateExternalMacApp(appName: name, bundleId: bid)
            _ = recordProactiveFeedback(triggerKind: triggerKind, outcome: "accepted")
            collapseAfterNativeAction(id: nudgeId)
            return .object(["ok": .bool(ok), "kind": .string("activate_app"), "appName": .string(name), "bundleId": .string(bid)])
        default:
            return .object(["ok": .bool(false), "error": .string("unsupported_native_action")])
        }
    }

    private func collapseAfterNativeAction(id: String?) {
        if expanded {
            expanded = false; syncGeometry(); emitState(extra: ["expanded": .bool(false), "proactiveNudge": .null])
        } else { clearNudge(id: id, accepted: true, silent: true); emitState(extra: ["proactiveNudge": .null]) }
    }

    func extractClipboardUrl(_ s: String) -> String? {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") { return trimmed }
        // find first URL inside text
        let regex = try? NSRegularExpression(pattern: "https?://[^\\s<>()]+", options: [.caseInsensitive])
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        if let m = regex?.firstMatch(in: trimmed, range: range), let r = Range(m.range, in: trimmed) { return String(trimmed[r]) }
        return nil
    }

    func activateExternalMacApp(appName: String, bundleId: String) async -> Bool {
        await MainActor.run { () -> Bool in
            if !bundleId.isEmpty, let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first { return running.activate() }
            if !appName.isEmpty {
                // AppleScript activation by name.
                let escaped = appName.replacingOccurrences(of: "\"", with: "\\\"")
                let proc = Process(); proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
                proc.arguments = ["-e", "tell application \"\(escaped)\" to activate"]
                try? proc.run(); proc.waitUntilExit(); return proc.terminationStatus == 0
            }
            return false
        }
    }

    func releaseKeyboardFocus() -> Bool {
        let mainFocused = DispatchQueue.main.sync { NSApp.isActive && NSApp.keyWindow != nil }
        if !expanded, !mainFocused {
            if let ext = lastExternalApp {
                Task { _ = await activateExternalMacApp(appName: ext.appName, bundleId: ext.bundleId) }
                return true
            }
        }
        return false
    }

    func restoreExternalFocus() -> Bool {
        DispatchQueue.main.async { [weak self] in
            if !(self?.expanded ?? true), !NSApp.isActive, let ext = self?.lastExternalApp {
                Task { _ = await self?.activateExternalMacApp(appName: ext.appName, bundleId: ext.bundleId) }
            }
        }
        return true
    }

    private func captureLastExternal() {
        // Best-effort remember which external app was frontmost before showing pet.
        let selfNames = ["AetherOS", "SwiftShell", "AetherOS-Swift"]
        let result = SystemTools.runCapture("/usr/bin/osascript", ["-e", "tell application \"System Events\" to get name of first application process whose frontmost is true"], timeoutSecs: 3)
        let name = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, !selfNames.contains(where: { name.contains($0) }) { lastExternalApp = (appName: name, bundleId: "") }
    }

    // MARK: - Ambient context

    func getPetAmbientContext(refresh: Bool) async -> JSONValue {
        if refresh || ambientContext.isNull { await refreshAmbient() }
        return ambientContext
    }

    func refreshAmbient() async {
        let active = SystemTools.activeApp().objectValue ?? [:]
        let appName = active["name"]?.stringValue ?? "Finder"
        let title = active["title"]?.stringValue ?? ""
        let clipboardText: String = await MainActor.run { (NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { String($0.prefix(120)) } ?? "" }
        let clipboardHasImage = await MainActor.run { NSPasteboard.general.canReadObject(forClasses: [NSImage.self], options: nil) }
        ambientContext = .object([
            "capturedAt": .number(Date().timeIntervalSince1970 * 1000),
            "appName": .string(appName),
            "windowTitle": .string(title),
            "isBrowser": .bool(["Safari", "Google Chrome", "Microsoft Edge", "Arc", "Firefox", "Chromium"].contains(appName)),
            "isSelf": .bool(appName.contains("AetherOS") || appName.contains("SwiftShell")),
            "clipboardText": clipboardText.isEmpty ? .null : .string(clipboardText),
            "clipboardHasImage": .bool(clipboardHasImage),
        ])
    }
}
