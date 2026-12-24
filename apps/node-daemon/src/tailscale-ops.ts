import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./paths.js";

/**
 * Manages the embedded Tailscale node (tsnet-helper) that exposes the LAN server over the
 * user's own tailnet. One helper process at a time; state dir and node identity persist in
 * ~/.aether/tsnet so the node keeps its hostname and keys across restarts.
 */

export type TailscaleStatus = {
	running: boolean;
	hostname?: string;
	ip?: string;
	url?: string;
	authUrl?: string;
	error?: string;
};

let child: ChildProcessWithoutNullStreams | undefined;
let pending: { resolve: (value: TailscaleStatus) => void } | undefined;
let lastKnown: TailscaleStatus = { running: false };

const HELPER_CANDIDATES = [
	process.env.AETHER_TSNET_HELPER,
	join(dataDir, "tools", "tsnet-helper", "tsnet-helper"),
	join(dataDir, "..", "tools", "tsnet-helper", "tsnet-helper"),
	join(process.env.HOME ?? "", "tools", "tsnet-helper", "tsnet-helper"),
];

function helperPath(): string | null {
	for (const candidate of HELPER_CANDIDATES) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return null;
}

export function tailscaleAvailable(): boolean {
	return Boolean(process.env.AETHER_TSNET_HELPER) || helperPath() !== null;
}

function sendHelper(child: ChildProcessWithoutNullStreams, request: unknown, timeoutMs = 30_000): Promise<TailscaleStatus> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			pending = undefined;
			resolve({ ...lastKnown, error: `tsnet-helper 响应超时 (${Math.round(timeoutMs / 1000)}s)` });
		}, timeoutMs);
		const cleanup = () => clearTimeout(timer);
		pending = { resolve };
		child.stdin.write(`${JSON.stringify(request)}\n`);
		child.once("error", (error) => { cleanup(); pending = undefined; reject(error); });
		child.once("exit", () => { cleanup(); pending = undefined; reject(new Error("tsnet-helper 已退出")); });
	});
}

function onLine(line: string): void {
	let parsed: unknown;
	try { parsed = JSON.parse(line); } catch { return; }
	if (!parsed || typeof parsed !== "object") return;
	const value = parsed as Record<string, unknown>;
	const status: TailscaleStatus = {
		running: value.running === true,
		hostname: typeof value.hostname === "string" ? value.hostname : undefined,
		ip: typeof value.ip === "string" ? value.ip : undefined,
		url: typeof value.url === "string" ? value.url : undefined,
		authUrl: typeof value.authUrl === "string" ? value.authUrl : undefined,
		error: typeof value.error === "string" ? value.error : undefined,
	};
	lastKnown = status;
	if (pending) {
		const { resolve } = pending;
		pending = undefined;
		resolve(status);
	}
}

export async function tailscaleStatus(): Promise<TailscaleStatus> {
	if (!child) return { ...lastKnown, running: false };
	try {
		return await sendHelper(child, { op: "status" });
	} catch (error) {
		return { ...lastKnown, error: error instanceof Error ? error.message : String(error) };
	}
}

export async function tailscaleStart(hostname = "aetheros", port = 8765): Promise<TailscaleStatus> {
	if (!tailscaleAvailable()) throw new Error("tsnet-helper 未安装");
	if (child) return await tailscaleStatus();
	const stateDir = join(dataDir, "tsnet");
	const proc = spawn(helperPath()!, [], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, AETHER_TSNET_DIR: stateDir },
	});
	child = proc;
	proc.stdout.setEncoding("utf8");
	proc.stdout.on("data", (chunk) => {
		for (const line of chunk.toString().split("\n")) onLine(line);
	});
	proc.stderr.setEncoding("utf8");
	proc.stderr.on("data", (chunk) => {
		const match = /https:\/\/login\.tailscale\.com\/[^\s]+/.exec(chunk);
		if (match) lastKnown = { ...lastKnown, authUrl: match[0], running: true, hostname };
	});
	proc.once("exit", (code) => {
		child = undefined;
		lastKnown = { ...lastKnown, running: false, error: code ? `tsnet-helper 已退出 (code ${code})` : undefined };
	});
	// The helper's start op blocks until the login URL appears or the node is ready.
	const status = await sendHelper(proc, { op: "start", hostname, port, dataDir: stateDir }, 45_000);
	return status;
}

export async function tailscaleStop(): Promise<void> {
	if (!child) return;
	try {
		await sendHelper(child, { op: "stop" });
	} catch { /* child exit cleans up */ }
	child?.kill();
	child = undefined;
	lastKnown = { ...lastKnown, running: false };
}
