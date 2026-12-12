import Foundation

/// Start / stop / restart the Node daemon kernel, mirroring `apps/desktop/electron/daemon-supervisor.ts`
/// + `startDaemon` (simplified P0): reuse a reachable socket, spawn `node <kernel>/dist/index.js`,
/// health-poll, hot-update protocol check + rollback, stop via `shutdown`.
final class DaemonSupervisor: @unchecked Sendable {
    static let shared = DaemonSupervisor()

    private var child: Process?
    private var failedHotReleaseIds = Set<String>()
    private let lock = NSLock()
    private var inFlightStart: Task<Bool, Never>?

    var socketPath: String { resolveDaemonSocketPath() }
    var sharedUserDataDir: String { NSHomeDirectory() + "/Library/Application Support/@aether/desktop" }
    var dataDir: String { ProcessInfo.processInfo.environment["AETHER_DIR"] ?? NSHomeDirectory() + "/.aether" }

    // MARK: - Public

    /// Single-flight start: concurrent callers share one attempt, so a reconnect storm
    /// spawns at most one daemon process.
    func ensureRunning() async -> Bool {
        lock.lock()
        if let existing = inFlightStart { lock.unlock(); return await existing.value }
        let task = Task { await self.start() }
        inFlightStart = task
        lock.unlock()
        let result = await task.value
        lock.lock(); inFlightStart = nil; lock.unlock()
        return result
    }

    func start(allowHotRollback: Bool = true) async -> Bool {
        // Reuse an already-reachable daemon.
        if await healthCheck(timeoutMs: 1_000) { return true }

        // Ensure socket dir exists; remove stale endpoint.
        let fm = FileManager.default
        let sockDir = URL(fileURLWithPath: socketPath).deletingLastPathComponent()
        try? fm.createDirectory(at: sockDir, withIntermediateDirectories: true)
        // If nothing answered above, unlink stale socket if present.
        if fm.fileExists(atPath: socketPath) { try? fm.removeItem(atPath: socketPath) }

        let kernel = KernelRuntime.resolve()
        let entryPath = kernel.entryPath
        guard fm.fileExists(atPath: entryPath) else { return false }

        // Snapshot release id; skip known-failed hot releases.
        var killSwitchReleaseId: String? = kernel.releaseId
        if kernel.source == .hotUpdate, let rid = kernel.releaseId {
            lock.lock(); let failed = failedHotReleaseIds.contains(rid); lock.unlock()
            if failed { killSwitchReleaseId = nil }   // `resolve` re-reads symlink; rollback handles repoint
            if failed { return await start(allowHotRollback: false) }
        }

        let proc = Process()
        let env = ProcessInfo.processInfo.environment
        let nodeBinary = env["NODE_BINARY"] ?? shellWhich("node") ?? "node"
        proc.executableURL = URL(fileURLWithPath: nodeBinary == "node" ? (shellWhich("node") ?? "/usr/local/bin/node") : nodeBinary)
        proc.arguments = [entryPath]
        var childEnv = env
        childEnv["AETHER_DIR"] = dataDir
        childEnv["AETHER_SOCKET_PATH"] = socketPath
        childEnv["AETHER_RUNTIME_SOURCE"] = kernel.source.rawValue
        childEnv["AETHER_RUNTIME_DIR"] = kernel.runtimeDir
        proc.environment = childEnv
        // stdio inherit
        proc.standardInput = FileHandle.standardInput
        proc.standardOutput = FileHandle.standardOutput
        proc.standardError = FileHandle.standardError
        do { try proc.run() } catch { return false }
        lock.lock(); child = proc; lock.unlock()

        let started = Date()
        let startupBudgetSecs: TimeInterval = 30
        var protocolMismatch = false
        while Date().timeIntervalSince(started) < startupBudgetSecs {
            if !proc.isRunning {
                break
            }
            if await healthCheck(timeoutMs: 500) {
                // Hot-update live protocol check.
                if kernel.source == .hotUpdate {
                    let health = await healthInfo(timeoutMs: 1_000)
                    let liveVersion = (health?["protocolVersion"]?.numberValue).map { Int($0) }
                    if let liveVersion, liveVersion != KERNEL_PROTOCOL_VERSION { protocolMismatch = true; break }
                    if liveVersion == nil { protocolMismatch = true; break }
                }
                return true
            }
            try? await Task.sleep(nanoseconds: 100_000_000)   // 100ms
        }

        await killChild(proc)

        // Automatic hot-update rollback.
        if allowHotRollback, kernel.source == .hotUpdate {
            if let rid = killSwitchReleaseId { lock.lock(); failedHotReleaseIds.insert(rid); lock.unlock() }
            _ = KernelRuntime.rollbackHotKernel(toBuiltIn: false)
            return await start(allowHotRollback: false)
        }
        _ = protocolMismatch
        return false
    }

    func stop() async -> Bool {
        // Graceful shutdown; matching `stopDaemon` first attempting `shutdown`.
        _ = try? await requestDaemonOnce("shutdown", timeoutMs: 5_000)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if !(await healthCheck(timeoutMs: 300)) { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        lock.lock(); let proc = child; child = nil; lock.unlock()
        if let proc, proc.isRunning {
            proc.terminate()
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if proc.isRunning { proc.terminate() }
        }
        ConversationStreams.shared.stopAll()
        return true
    }

    func restart() async -> Bool {
        _ = await stop()
        return await start()
    }

    // MARK: - Health

    func healthCheck(timeoutMs: Int = 1_000) async -> Bool { await healthInfo(timeoutMs: timeoutMs)?["ok"]?.boolValue == true }

    func healthInfo(timeoutMs: Int = 1_000) async -> [String: JSONValue]? {
        guard let response = try? await requestDaemonOnce("health", timeoutMs: timeoutMs) else { return nil }
        return response.objectValue
    }

    // MARK: - Helpers

    private func killChild(_ proc: Process) async {
        guard proc.isRunning else { return }
        proc.terminate()   // SIGTERM
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, proc.isRunning { try? await Task.sleep(nanoseconds: 50_000_000) }
        if proc.isRunning { kill(proc.processIdentifier, SIGKILL) }
    }

    func shellWhich(_ name: String) -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", "command -v \"$1\"", "_", name]
        let pipe = Pipe(); proc.standardOutput = pipe; proc.standardError = Pipe()
        try? proc.run(); proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return nil }
        return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }
}
