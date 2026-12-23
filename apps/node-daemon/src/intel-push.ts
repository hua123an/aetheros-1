import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appendAgentMessage } from "./journal.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import { createSession, listSessions, touchSession } from "./sessions.js";
import { getTechFeed, type TechFeedItem } from "./tech-feed-ops.js";

const STATE_KEY = "intel:push:state";
const SESSION_NAME = "情报推送";
const MAX_SENT_IDS = 500;

type IntelPushState = {
	lastDigestDate?: string;
	lastPushAt?: string;
	sentIds: string[];
	breaking?: { date: string; count: number };
};

export type IntelPushResult = {
	sessionId: string;
	kind: "digest" | "hourly" | "breaking";
	items: Array<{ id: string; title: string; url: string; relevance: number }>;
	message: string;
};

function readState(): IntelPushState {
	try {
		const db = new DatabaseSync(databasePath, { readOnly: true });
		try {
			const row = db.prepare("SELECT value FROM key_values WHERE key=?").get(STATE_KEY) as { value?: string } | undefined;
			const parsed = row?.value ? JSON.parse(row.value) as Partial<IntelPushState> : {};
			return {
				lastDigestDate: typeof parsed.lastDigestDate === "string" ? parsed.lastDigestDate : undefined,
				lastPushAt: typeof parsed.lastPushAt === "string" ? parsed.lastPushAt : undefined,
				sentIds: Array.isArray(parsed.sentIds) ? parsed.sentIds.filter((id): id is string => typeof id === "string") : [],
				breaking: parsed.breaking && typeof parsed.breaking === "object" ? parsed.breaking as { date: string; count: number } : undefined,
			};
		} finally {
			db.close();
		}
	} catch {
		return { sentIds: [] };
	}
}

function writeState(state: IntelPushState): void {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	try {
		const now = new Date().toISOString();
		db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
			.run(STATE_KEY, JSON.stringify({ ...state, sentIds: state.sentIds.slice(-MAX_SENT_IDS) }), now);
	} finally {
		db.close();
	}
}

function localDate(now = new Date()): string {
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function localTime(now = new Date()): string {
	return now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function relativeTime(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "";
	const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000));
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.round(hours / 24)} 天前`;
}

function greeting(now: Date): string {
	const hour = now.getHours();
	if (hour < 6) return "夜深了";
	if (hour < 12) return "早上好";
	if (hour < 18) return "下午好";
	return "晚上好";
}

function renderItem(item: TechFeedItem, index: number): string {
	const meta = [
		item.company ?? item.source,
		relativeTime(item.publishedAt),
		item.stars !== undefined ? `★ ${item.stars}` : undefined,
		item.matchReasons?.length ? `关注：${item.matchReasons.slice(0, 2).join(" / ")}` : undefined,
	].filter(Boolean).join(" · ");
	const summary = item.summary ? `\n   ${item.summary.replace(/\s+/g, " ").slice(0, 180)}` : "";
	return `${index + 1}. **[${item.title}](${item.url})**\n   ${meta}${summary}`;
}

function renderMessage(kind: "digest" | "hourly" | "breaking", items: TechFeedItem[], now = new Date()): string {
	if (kind === "breaking" && items.length === 1) {
		const item = items[0]!;
		return `${renderItem(item, 0)}\n\n_这条和你最近在做的事情相关，先推给你。_`;
	}
	const dateLabel = now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
	const relevant = items.some((item) => (item.relevance ?? 0) > 0);
	const intro = kind === "hourly"
		? `过去这一小时有 ${items.length} 条和你相关的新动态`
		: relevant
			? "我挑了这些和你最近在做的方向相关的资讯"
			: "我挑了这些今天值得看的 AI 资讯";
	return `${greeting(now)}，${dateLabel}，${intro}：\n\n${items.map(renderItem).join("\n\n")}\n\n_来自「今日情报」· 提炼自你的记忆与项目_`;
}

async function ensurePushSession(): Promise<string> {
	const existing = (await listSessions()).find((session) => session.name === SESSION_NAME && !session.ephemeral);
	if (existing) return existing.sessionId;
	const workspace = join(dataDir, "workspace");
	await mkdir(workspace, { recursive: true, mode: 0o700 });
	const created = await createSession({ cwd: workspace, mode: "chat", name: SESSION_NAME });
	return created.sessionId;
}

async function appendPushMessage(sessionId: string, text: string): Promise<void> {
	// A complete assistant message, not a display-only stub: the user can open the push
	// conversation and reply, and the next Pi turn replays this history.
	const message = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "aether",
		model: "intel-push",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		stopReason: "stop",
		timestamp: Date.now(),
	} as unknown as AgentMessage;
	await appendAgentMessage(sessionId, message);
	await touchSession(sessionId);
}

/**
 * Push a digest or one high-signal item into the dedicated "情报推送" conversation.
 *
 * This is the assistant acting as an assistant: it writes a message into a conversation that
 * already exists in the sidebar, instead of waiting for the user to open a feed page. Sent item
 * ids are persisted so a daemon restart cannot spam the same links.
 */
export async function pushIntel(options: { force?: boolean; kind?: "digest" | "hourly" | "breaking"; now?: Date } = {}): Promise<IntelPushResult | null> {
	const now = options.now ?? new Date();
	const kind = options.kind ?? "hourly";
	const state = readState();
	const today = localDate(now);
	if (!options.force && kind === "digest" && state.lastDigestDate === today) return null;
	if (!options.force && kind === "hourly") {
		const sinceLastPush = state.lastPushAt ? now.getTime() - Date.parse(state.lastPushAt) : Infinity;
		if (sinceLastPush < 55 * 60_000) return null;
	}
	if (!options.force && kind === "breaking") {
		const count = state.breaking?.date === today ? state.breaking.count : 0;
		const hour = now.getHours();
		const sinceLastPush = state.lastPushAt ? now.getTime() - Date.parse(state.lastPushAt) : Infinity;
		if (count >= 2 || hour >= 23 || hour < 8 || sinceLastPush < 3 * 60 * 60_000) return null;
	}

	const feed = await getTechFeed({ limit: 100 });
	const sent = new Set(state.sentIds);
	const candidates = feed.items.filter((item) => !sent.has(item.id));
	const ranked = [...candidates].sort((a, b) =>
		((b.relevance ?? 0) - (a.relevance ?? 0))
		|| (new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()));
	const relevant = ranked.filter((item) => (item.relevance ?? 0) > 0);
	const breakingCandidates = ranked.filter((item) => (item.relevance ?? 0) >= 15);
	const picked = kind === "breaking"
		? (breakingCandidates.length ? breakingCandidates : (options.force ? relevant : [])).slice(0, 1)
		: kind === "hourly"
			? relevant.slice(0, 4)
			: (relevant.length ? relevant : ranked).slice(0, 5);
	if (!picked.length) return null;

	const sessionId = await ensurePushSession();
	const message = renderMessage(kind, picked, now);
	await appendPushMessage(sessionId, message);

	writeState({
		lastDigestDate: kind === "digest" ? today : state.lastDigestDate,
		lastPushAt: now.toISOString(),
		sentIds: [...state.sentIds, ...picked.map((item) => item.id)],
		breaking: kind === "breaking" ? { date: today, count: (state.breaking?.date === today ? state.breaking.count : 0) + 1 } : state.breaking,
	});

	return {
		sessionId,
		kind,
		items: picked.map((item) => ({ id: item.id, title: item.title, url: item.url, relevance: item.relevance ?? 0 })),
		message,
	};
}

/**
 * Called by the daemon scheduler. The assistant updates the push conversation about once an
 * hour while the user is awake; quiet hours keep it from becoming a 3 a.m. alarm clock.
 */
export async function runIntelPushCycle(now = new Date()): Promise<IntelPushResult | null> {
	const hour = now.getHours();
	if (hour >= 23 || hour < 8) return null;
	const state = readState();
	const sinceLastPush = state.lastPushAt ? now.getTime() - Date.parse(state.lastPushAt) : Infinity;
	if (sinceLastPush < 55 * 60_000) return null;
	return pushIntel({ kind: "hourly", now });
}
