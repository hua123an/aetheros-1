import AppKit
import SwiftUI
import WebKit



@main
struct SwiftShellApp: App {
    init() {
        Notifications.shared.requestAuthorization()
    }

    var body: some Scene {
        MenuBarExtra {
            Button("显示主窗口") { focusMainWindow() }
            Button(PetCompanion.shared.isVisible ? "隐藏桌宠" : "显示桌宠") { PetCompanion.shared.toggle() }
            Divider()
            Button("退出 AetherOS") { NSApp.terminate(nil) }
        } label: {
            if let tray = Self.trayImage {
                Image(nsImage: tray)
            } else {
                Image(systemName: "circle.hexagongrid")
            }
        }
        WindowGroup("AetherOS") {
            ShellView()
                .frame(minWidth: 900, minHeight: 640)
                .background(WindowConfigurator())
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1440, height: 960)
        .commands {
            // The web UI owns navigation; drop the stock New Window command.
            CommandGroup(replacing: .newItem) {}
        }
    }
}

/// Applies the Electron window chrome: hidden inset titlebar with full-size content,
/// transparent titlebar, and the themed background color instead of a white flash.
struct WindowConfigurator: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async { configure(view.window) }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async { configure(nsView.window) }
    }

    private func configure(_ window: NSWindow?) {
        guard let window else { return }
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.styleMask.insert(.fullSizeContentView)
        window.isMovableByWindowBackground = false
        let dark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        window.backgroundColor = dark
            ? NSColor(srgbRed: 0x0d / 255, green: 0x0f / 255, blue: 0x12 / 255, alpha: 1)
            : .white
    }
}

/// Menu bar template icon shipped in Contents/Resources (trayTemplate.png + @2x).
extension SwiftShellApp {
    static var trayImage: NSImage? {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("trayTemplate.png") else { return nil }
        let image = NSImage(contentsOf: url)
        image?.isTemplate = true
        return image
    }
}

func focusMainWindow() {
    DispatchQueue.main.async {
        NSApp.activate(ignoringOtherApps: true)
        (NSApp.windows.first(where: { $0.isVisible && !($0 is NSPanel) }) ?? NSApp.windows.first)?.makeKeyAndOrderFront(nil)
    }
}

struct ShellView: View {
    var body: some View {
        WebShellView()
            .ignoresSafeArea()
    }
}

final class ShellController: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let webView: WKWebView
    let router: BridgeRouter
    let query: String
    private var webServer: LocalWebServer?

    /// `startWebServer`, retained for app lifetime.
    func startWebServer(root: URL) -> LocalWebServer? {
        let server = LocalWebServer(root: root)
        do { _ = try server.start(); webServer = server; return server } catch { return nil }
    }

    init(query: String = "", transparent: Bool = false) {
        let userContent = WKUserContentController()
        let config = WKWebViewConfiguration()
        let script = WKUserScript(source: bridgeJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        userContent.addUserScript(script)
        config.userContentController = userContent
        let webView = WKWebView(frame: .zero, configuration: config)
        if transparent {
            // The pet floats over the wallpaper: an opaque webview paints a white box.
            webView.setValue(false, forKey: "drawsBackground")
            webView.underPageBackgroundColor = .clear
        }
        self.webView = webView
        self.router = BridgeRouter.shared
        self.query = query
        super.init()
        userContent.add(self, name: "aetherInvoke")
        userContent.add(self, name: "aetherEmit")
        userContent.add(self, name: "aetherListen")
        userContent.add(self, name: "aetherWindowDrag")
        webView.navigationDelegate = self
    }

    func load() {
        if query.isEmpty, ProcessInfo.processInfo.environment["SWIFTSHELL_DEV"] == "1" {
            webView.load(URLRequest(url: URL(string: "http://127.0.0.1:5180/")!))
        } else if query.isEmpty, let urlString = ProcessInfo.processInfo.environment["SWIFTSHELL_URL"], let url = URL(string: urlString) {
            webView.load(URLRequest(url: url))
        } else if let index = ShellPaths.webIndex() {
            // WKWebView blocks ES modules on file://; serve the bundle over loopback HTTP.
            let webRoot = index.deletingLastPathComponent()
            if let server = startWebServer(root: webRoot) {
                let base = "http://127.0.0.1:\(server.port)/"
                let target = query.isEmpty ? base : base + query   // e.g. `?window=pet`
                webView.load(URLRequest(url: URL(string: target)!))
            } else {
                webView.loadFileURL(index, allowingReadAccessTo: webRoot)   // fallback
            }
        } else if let url = URL(string: "http://127.0.0.1:5180/") {
            webView.load(URLRequest(url: url))
        }
        if query.isEmpty { router.attach(webView: webView) }
        if query.isEmpty { Task { await router.boot() } }
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "aetherWindowDrag" {
            guard let body = message.body as? [String: Any] else { return }
            let dx = (body["dx"] as? NSNumber)?.doubleValue ?? 0
            let dy = (body["dy"] as? NSNumber)?.doubleValue ?? 0
            let isPetWindow = query.contains("window=pet")
            DispatchQueue.main.async {
                let target: NSWindow? = isPetWindow
                    ? PetCompanion.shared.petWindow
                    : NSApp.windows.first(where: { $0.isVisible && !($0 is NSPanel) })
                guard let window = target else { return }
                let origin = window.frame.origin
                window.setFrameOrigin(NSPoint(x: origin.x + dx, y: origin.y - dy))
            }
            return
        }
        if message.name == "aetherListen" {
            guard let body = message.body as? [String: Any], let channel = body["channel"] as? String else { return }
            let router = self.router
            switch channel {
            case "aether:daemon-status":
                let connected = FileManager.default.fileExists(atPath: resolveDaemonSocketPath())
                router.publishDaemonStatus(connected ? "connected" : "disconnected")
            case "aether:theme-sync":
                DispatchQueue.main.async {
                    let dark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                    router.push(channel: "aether:theme-sync", payload: .string(dark ? "dark" : "light"))
                }
            default: break
            }
            return
        }
        if message.name == "aetherEmit" {
            if let body = message.body as? [String: Any], let channel = body["channel"] as? String {
                let payload = JSONValue.convert(body["payload"] ?? [:])
                router.emit(channel: channel, payload: payload)
            }
            return
        }
        guard message.name == "aetherInvoke" else { return }
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let channel = body["channel"] as? String else { return }
        let args = JSONValue.convert(body["args"] ?? [:]).objectValue ?? [:]
        Task {
            do {
                let result = try await router.invoke(channel: channel, args: args)
                reply(id: id, ok: true, payload: result ?? .null)
            } catch {
                reply(id: id, ok: false, payload: .object(["message": .string(error.localizedDescription)]))
            }
        }
    }

    private func reply(id: String, ok: Bool, payload: JSONValue) {
        let idJS = JSONValue.string(id).serialized()
        let payloadJS = payload.serialized()
        let script = "window.__aetherResolve(\(idJS), \(ok ? "true" : "false"), \(payloadJS));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(script)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {}
}

struct WebShellView: NSViewRepresentable {
    func makeNSView(context: Context) -> WKWebView {
        context.coordinator.controller.load()
        return context.coordinator.controller.webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        let controller = ShellController()
    }
}

enum ShellPaths {
    /// Find the built web frontend (apps/desktop/dist) walking up from cwd or executable.
    static func webIndex() -> URL? {
        let fm = FileManager.default
        var candidates: [URL] = []
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("web/index.html"), fm.fileExists(atPath: bundled.path) { return bundled }
        let cwd = URL(fileURLWithPath: fm.currentDirectoryPath)
        candidates.append(cwd.appendingPathComponent("apps/desktop/dist/index.html"))
        candidates.append(cwd.appendingPathComponent("dist/index.html"))
        candidates.append(cwd.appendingPathComponent("../dist/index.html"))
        candidates.append(cwd.appendingPathComponent("../../apps/desktop/dist/index.html"))
        candidates.append(cwd.appendingPathComponent("../../../apps/desktop/dist/index.html"))
        for c in candidates where fm.fileExists(atPath: c.path) { return c }
        return nil
    }

    static var repoRoot: URL? {
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        for _ in 0..<6 {
            if FileManager.default.fileExists(atPath: dir.appendingPathComponent("apps/node-daemon").path) { return dir }
            dir.deleteLastPathComponent()
        }
        return nil
    }
}
