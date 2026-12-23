import { useEffect, useMemo, useRef, useState } from "react";
import {
	Activity,
	ArrowRight,
	ArrowUp,
	Check,
	Circle,
	Clock3,
	Folder,
	GitBranch,
	MessageSquare,
	Plus,
	RefreshCw,
	Sparkles,
	Target,
	Zap,
} from "../../icons.tsx";
import type { GitStatusResult } from "../../../types.ts";
import type { PersonalGoalRecord, TodayBriefing, View } from "../../../lib/app-types.ts";
import type { HomeDigest } from "../../../types.ts";
import {
	desktopApi,
	type TechFeedItem,
} from "../../../api.ts";
import { useAgentOS } from "../../../lib/agent-os.ts";
import { draftStore } from "../../../lib/draft-store";
import { activeTools, goalPercent, projectGoals, workspaceFacts } from "./now-model";
import { WorldStateCard } from "./world-state-card.tsx";
import { HomeDigestCard } from "./home-digest-card.tsx";
import "./now-workbench.css";

// Separate from per-chat drafts, including when navigation unmounts Today mid-send.
const TODAY_DRAFT_KEY = "__today_draft__";

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;

type IntelTab = "all" | "for-you" | "company" | "repo" | "paper" | "community";

const INTEL_TABS: Array<{ id: IntelTab; label: string }> = [
	{ id: "all", label: "全部" },
	{ id: "for-you", label: "为你推荐" },
	{ id: "company", label: "公司动态" },
	{ id: "repo", label: "Agent 项目" },
	{ id: "paper", label: "论文" },
	{ id: "community", label: "社区热榜" },
];

const INTEL_KIND_LABELS: Record<TechFeedItem["kind"], string> = {
	news: "动态",
	paper: "论文",
	repo: "项目",
};

interface NowSurfaceProps {
	workspace?: string;
	instanceId?: string;
	gitStatus?: GitStatusResult | null;
	gitLoading?: boolean;
	userProfile?: { nickname?: string; avatarEmoji?: string; avatarUrl?: string };
	onNavigate: (view: View) => void;
	onSendPrompt: (prompt: string) => Promise<void>;
	sending?: boolean;
	onRefreshGit?: () => void;
	onOpenSettings: () => void;
}

interface ProjectSummary {
	cwd: string;
	name: string;
	sessions: number;
	online: number;
	lastSeenAt: string;
	goal?: PersonalGoalRecord;
}

function basename(path?: string): string {
	if (!path) return "";
	return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

function formatDateEyebrow(date: Date): string {
	return `${date.getMonth() + 1}月${date.getDate()}日 · ${WEEKDAYS[date.getDay()]}`;
}

function openUrl(url: string) {
	void desktopApi
		.openExternal(url)
		.catch(() => window.open(url, "_blank", "noopener,noreferrer"));
}

export function NowSurface({
	workspace,
	instanceId,
	gitStatus,
	gitLoading,
	userProfile,
	onNavigate,
	onSendPrompt,
	sending = false,
	onRefreshGit,
}: NowSurfaceProps) {
	const [briefing, setBriefing] = useState<TodayBriefing | null>(null);
	const {
		goals,
		openCards,
		activity,
		workspaceWorldState,
		workspaceWorldLoading,
		workspaceWorldError,
		runtimeSnapshot,
		liveSession,
		loading,
		reload,
		executeCard,
		dismissCard,
	} = useAgentOS({ workspace });

	const activeLiveSession =
		instanceId && liveSession.instanceId === instanceId ? liveSession : undefined;
	const isStreaming = Boolean(activeLiveSession?.isStreaming);

	// The proactive engine can emit many cards with the same title (for example
	// repeated self-repair findings). Group them so the page shows distinct
	// decisions instead of a wall of near-identical rows.
	const groupedCards = (() => {
		const groups = new Map<string, { key: string; title: string; summary: string; cards: typeof openCards }>();
		for (const card of openCards) {
			const key = card.title.trim().toLowerCase() || card.id;
			const existing = groups.get(key);
			if (existing) existing.cards.push(card);
			else groups.set(key, { key, title: card.title, summary: card.summary ?? "", cards: [card] });
		}
		return [...groups.values()];
	})();

	useEffect(() => {
		let current = true;
		const refreshBriefing = async (refreshState: boolean) => {
			try {
				const next = await desktopApi.getTodayBriefing();
				if (!current || !next) return;
				setBriefing(next);
				if (refreshState) await reload();
			} catch {
				// Local greeting and live state remain available if briefing RPC is unavailable.
			}
		};
		void refreshBriefing(true);
		const handler = () => {
			void refreshBriefing(false);
			// Proactive scans and card decisions change the action-card snapshot too;
			// without this the Today surface kept stale "open" cards until a manual reload.
			void reload();
		};
		if (typeof window !== "undefined") window.addEventListener("aether:proactive", handler);
		return () => {
			current = false;
			if (typeof window !== "undefined") window.removeEventListener("aether:proactive", handler);
		};
	}, [workspace, reload]);

	const [draft, setDraft] = useState(
		() => draftStore.getDraft(TODAY_DRAFT_KEY)?.text ?? "",
	);
	const draftRef = useRef(draft);
	const submittingRef = useRef(false);
	const [submitting, setSubmitting] = useState(false);
	const [sendError, setSendError] = useState<string>();
	const [now, setNow] = useState(() => new Date());
	const [busyCardId, setBusyCardId] = useState<string>();
	const [notice, setNotice] = useState<string>();
	const [intelTab, setIntelTab] = useState<IntelTab>("all");
	const [feedItems, setFeedItems] = useState<TechFeedItem[]>([]);
	const [feedLoading, setFeedLoading] = useState(false);
	const [feedError, setFeedError] = useState<string>();
	const [feedUpdatedAt, setFeedUpdatedAt] = useState<string>();
	const [feedUnavailable, setFeedUnavailable] = useState<string[]>([]);
	const [feedInterests, setFeedInterests] = useState<Array<{ id: string; label: string; weight: number }>>([]);
	const inputRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		scrollRef.current?.scrollTo({ top: 0 });
	}, []);

	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), 30_000);
		return () => clearInterval(timer);
	}, []);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(undefined), 4200);
		return () => clearTimeout(timer);
	}, [notice]);

	const loadTechFeed = async (forceRefresh = false) => {
		setFeedLoading(true);
		setFeedError(undefined);
		try {
			const res = await desktopApi.getTechFeed({ topic: "all", forceRefresh, limit: 80 });
			setFeedItems(Array.isArray(res?.items) ? res.items : []);
			setFeedUpdatedAt(res?.fetchedAt);
			setFeedUnavailable(Array.isArray(res?.unavailable) ? res.unavailable : []);
			setFeedInterests(Array.isArray(res?.interests) ? res.interests : []);
		} catch (error) {
			setFeedError(error instanceof Error ? error.message : String(error));
		} finally {
			setFeedLoading(false);
		}
	};

	useEffect(() => {
		void loadTechFeed(false);
	}, []);
	const [digest, setDigest] = useState<HomeDigest | null>(null);
	const [digestLoading, setDigestLoading] = useState(false);
	const [digestError, setDigestError] = useState<string>();
	const loadDigest = async (forceRefresh = false) => {
		setDigestLoading(true);
		setDigestError(undefined);
		try {
			setDigest(await desktopApi.getHomeDigest({ forceRefresh }));
		} catch (error) {
			setDigestError(error instanceof Error ? error.message : String(error));
		} finally {
			setDigestLoading(false);
		}
	};
	// The daemon watches the same perception loop as the world model: it pushes a fresh
	// digest whenever a world observation lands and the snapshot went stale.
	useEffect(() => {
		void loadDigest(false).finally(() => void desktopApi.watchHomeDigest().catch(() => undefined));
		// Push events are best-effort; a slow poll keeps the card honest if one is dropped.
		const poll = setInterval(() => void loadDigest(false), 60_000);
		const unlisten = desktopApi.onConversationEvent(({ event }) => {
			if (!event || typeof event !== "object") return;
			const payload = event as { type?: string; digest?: HomeDigest };
			if (payload.type === "home_digest" && payload.digest) {
				setDigest(payload.digest);
				setDigestError(undefined);
			}
		});
		return () => {
			clearInterval(poll);
			unlisten();
			void desktopApi.unwatchHomeDigest().catch(() => undefined);
		};
	}, []);


	const userName = userProfile?.nickname?.trim() || "用户";
	const hour = now.getHours();
	const fallbackGreeting =
		hour < 6
			? `夜深了，${userName}`
			: hour < 12
				? `上午好，${userName}`
				: hour < 18
					? `下午好，${userName}`
					: `晚上好，${userName}`;
	const greeting = briefing?.greeting?.trim() || fallbackGreeting;

	const liveRuns = useMemo(
		() =>
			runtimeSnapshot.runs.filter(
				(run) => run.status === "running" || run.status === "queued",
			),
		[runtimeSnapshot.runs],
	);
	const liveTools = activeTools(activeLiveSession?.runningTools ?? []);
	const isWorking =
		Boolean(activeLiveSession?.isStreaming) ||
		liveTools.length > 0 ||
		liveRuns.some((run) => run.status === "running");

	const subtitle = isWorking
		? "Aether 正在处理手头的任务，你可以随时补充说明。"
		: openCards.length
			? `有 ${openCards.length} 项建议等你确认${groupedCards.length < openCards.length ? `，已合并为 ${groupedCards.length} 类` : ""}。`
			: "直接输入想推进的事，交给 Aether 拆解并执行。";

	const projects = useMemo<ProjectSummary[]>(() => {
		const byCwd = new Map<string, ProjectSummary>();
		for (const instance of runtimeSnapshot.instances) {
			if (!instance.cwd) continue;
			const current = byCwd.get(instance.cwd) ?? {
				cwd: instance.cwd,
				name: basename(instance.cwd),
				sessions: 0,
				online: 0,
				lastSeenAt: "",
			};
			current.sessions += 1;
			if (instance.status === "online" || instance.status === "starting") current.online += 1;
			const seen = instance.lastSeenAt ?? instance.createdAt ?? "";
			if (seen > current.lastSeenAt) current.lastSeenAt = seen;
			byCwd.set(instance.cwd, current);
		}
		return [...byCwd.values()]
			.map((project) => ({
				...project,
				goal: projectGoals(goals, runtimeSnapshot.instances, project.cwd)[0],
			}))
			.sort((a, b) => (b.lastSeenAt > a.lastSeenAt ? 1 : -1))
			.slice(0, 3);
	}, [goals, runtimeSnapshot.instances]);

	const changedFiles = gitStatus?.isRepo ? gitStatus.files.length : 0;
	const knownWorkspaceFacts = workspaceFacts(workspaceWorldState);
	const inProgressCount = liveRuns.length + goals.length;

	const updateDraft = (text: string) => {
		draftRef.current = text;
		setDraft(text);
		draftStore.setDraft(TODAY_DRAFT_KEY, { text });
	};

	const fillPrompt = (prompt: string) => {
		updateDraft(prompt);
		inputRef.current?.focus();
	};

	const submitDraft = async (): Promise<void> => {
		const submitted = draftRef.current;
		const text = submitted.trim();
		if (!text || sending || submittingRef.current) return;
		submittingRef.current = true;
		setSubmitting(true);
		setSendError(undefined);
		draftStore.setDraft(TODAY_DRAFT_KEY, { text: submitted });
		try {
			await onSendPrompt(text);
			if (draftStore.getDraft(TODAY_DRAFT_KEY)?.text === submitted) {
				draftStore.clearDraft(TODAY_DRAFT_KEY);
				if (draftRef.current === submitted) {
					draftRef.current = "";
					setDraft("");
				}
			}
		} catch (caught) {
			setSendError(
				`发送失败，草稿已保留：${caught instanceof Error ? caught.message : String(caught)}`,
			);
		} finally {
			submittingRef.current = false;
			setSubmitting(false);
		}
	};

	const handleExecuteCard = async (cardId: string) => {
		const card = openCards.find((item) => item.id === cardId);
		if (!card) return;
		setBusyCardId(cardId);
		try {
			const result = await executeCard(card);
			setNotice(
				result.success
					? `已通过统一网关执行：${result.message || card.title}`
					: `执行失败：${result.message || "未返回具体原因"}`,
			);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleExecuteCards = async (groupKey: string, cards: typeof openCards) => {
		setBusyCardId(groupKey);
		let succeeded = 0;
		try {
			for (const card of cards) {
				const result = await executeCard(card);
				if (result.success) succeeded += 1;
			}
			setNotice(succeeded === cards.length ? `已处理 ${succeeded} 项同类建议` : `已处理 ${succeeded}/${cards.length} 项建议`);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleDismissCards = async (groupKey: string, cards: typeof openCards) => {
		setBusyCardId(groupKey);
		try {
			for (const card of cards) await dismissCard(card);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleDismissCard = async (cardId: string) => {
		const card = openCards.find((item) => item.id === cardId);
		if (!card) return;
		setBusyCardId(cardId);
		try {
			const success = await dismissCard(card);
			setNotice(success ? `已忽略：${card.title}` : `忽略失败：${card.title}`);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const elapsed = (iso?: string): string => {
		if (!iso) return "";
		const started = new Date(iso).getTime();
		if (Number.isNaN(started)) return "";
		const seconds = Math.max(0, Math.round((now.getTime() - started) / 1000));
		if (seconds < 60) return `${seconds} 秒`;
		if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
		if (seconds < 86_400) return `${Math.round(seconds / 3600)} 小时`;
		return `${Math.round(seconds / 86_400)} 天`;
	};

	const rankIntel = (items: TechFeedItem[]): TechFeedItem[] => [...items].sort((a, b) =>
		((b.relevance ?? 0) - (a.relevance ?? 0))
		|| (new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()));
	const companyNews = rankIntel(feedItems.filter((item) => item.kind === "news" && Boolean(item.company)));
	const labNews = companyNews.filter((item) => item.company !== "TechCrunch");
	const industryNews = companyNews.filter((item) => item.company === "TechCrunch");
	const communityNews = rankIntel(feedItems.filter((item) => item.kind === "news" && !item.company));
	const repoNews = rankIntel(feedItems.filter((item) => item.kind === "repo"));
	const paperNews = rankIntel(feedItems.filter((item) => item.kind === "paper"));
	const forYouNews = rankIntel(feedItems.filter((item) => (item.relevance ?? 0) > 0));
	const forYouTop = forYouNews.slice(0, 4);
	const forYouTopIds = new Set(forYouTop.map((item) => item.id));
	const withoutForYou = (items: TechFeedItem[]): TechFeedItem[] => items.filter((item) => !forYouTopIds.has(item.id));
	const intelItemsForTab = (tab: IntelTab): TechFeedItem[] => tab === "for-you" ? forYouNews
		: tab === "company" ? companyNews
			: tab === "repo" ? repoNews
				: tab === "paper" ? paperNews
					: tab === "community" ? communityNews
						: rankIntel(feedItems);
	const formatStars = (stars?: number): string => stars === undefined ? ""
		: stars >= 10_000 ? `${(stars / 1000).toFixed(1)}k` : String(stars);
	const renderIntelItem = (item: TechFeedItem) => (
		<li className="now-intel-item" key={item.id}>
			<div className="now-intel-meta">
				<span className={`now-intel-kind is-${item.kind}`}>{INTEL_KIND_LABELS[item.kind] ?? "资讯"}</span>
				<span className="now-intel-source">{item.company ?? item.source}</span>
				{item.publishedAt && <span>· {elapsed(item.publishedAt)}前</span>}
				{item.kind === "repo" && item.stars !== undefined && <span>· ★ {formatStars(item.stars)}</span>}
				{item.kind === "repo" && item.language && <span>· {item.language}</span>}
				{item.kind === "news" && !item.company && item.score !== undefined && <span>· {item.score} 热度</span>}
				{item.matchReasons?.[0] && <span className="now-intel-interest">关注 · {item.matchReasons[0]}</span>}
			</div>
			<button type="button" className="now-intel-title" onClick={() => openUrl(item.url)} title={item.url}>
				{item.title}
			</button>
			{item.summary && <p className="now-intel-summary">{item.summary}</p>}
			<div className="now-intel-actions">
				<button
					type="button"
					className="now-link"
					onClick={() => fillPrompt(`帮我快速解读这条资讯，重点说清它是什么、为什么重要、和我有什么关系：${item.title} (${item.url})`)}
				>
					问助理
				</button>
				<button type="button" className="now-link" onClick={() => openUrl(item.url)}>
					打开原文
				</button>
			</div>
		</li>
	);
	const renderIntelSection = (key: string, title: string, items: TechFeedItem[], tab: IntelTab, limit: number) => {
		if (!items.length) return null;
		return (
			<section className="now-intel-group" key={key}>
				<div className="now-intel-group-head">
					<h3>{title}</h3>
					<span className="now-intel-group-count">{items.length}</span>
					{items.length > limit && (
						<button type="button" className="now-link" onClick={() => setIntelTab(tab)}>
							查看全部 <ArrowRight size={12} />
						</button>
					)}
				</div>
				<ul className="now-intel-list">{items.slice(0, limit).map(renderIntelItem)}</ul>
			</section>
		);
	};

	return (
		<div className="now-workbench">
			<div className="now-scroll" ref={scrollRef}>
				<div className="now-content" role="region" aria-label="个人助理首页">
					{/* Editorial Masthead */}
					<header className="now-masthead">
						<div className="now-masthead-top">
							<span className="now-date-eyebrow">{formatDateEyebrow(now)}</span>
							<div className="now-masthead-meta">
								{workspace && (
									<span className="now-workspace-chip" title={workspace}>
										工作区：{basename(workspace)}
										{gitStatus?.isRepo && (
											<>
												<GitBranch size={11} />
												{gitStatus.branch}
												{changedFiles > 0 ? ` · ${changedFiles} 变更` : ""}
											</>
										)}
										{onRefreshGit && (
											<button
												type="button"
												className="now-inline-icon"
												onClick={onRefreshGit}
												aria-label="刷新工作区状态"
												disabled={gitLoading}
											>
												<RefreshCw size={11} />
											</button>
										)}
									</span>
								)}
								<button
									type="button"
									className="now-refresh-btn"
									onClick={() => void reload()}
									title="刷新今日状态"
									aria-label="刷新今日状态"
									disabled={loading}
								>
									<RefreshCw size={13} />
								</button>
							</div>
						</div>

						<div className="now-masthead-title">
							<h1>{greeting}</h1>
							<p className="now-hero-sub">
								{isWorking && <span className="now-status-dot is-working" />}
								{subtitle}
								{briefing?.dailyFocus && (
									<span className="now-hero-focus"> · {briefing.dailyFocus}</span>
								)}
							</p>
						</div>
					</header>

					{/* Command Card */}
					<section className="now-command-card" aria-label="快速指令">
						<div className="now-search-pill">
							<input
								ref={inputRef}
								type="text"
								aria-label="交代今天要推进的事"
								aria-describedby={sendError ? "now-send-error" : undefined}
								value={draft}
								onChange={(event) => updateDraft(event.target.value)}
								onKeyDown={(event) => {
									if (
										event.key === "Enter" &&
										!event.nativeEvent.isComposing &&
										event.keyCode !== 229
									)
										void submitDraft();
								}}
								placeholder="输入指令、问题或今天要推进的目标…"
							/>
							{!draft.trim() && <kbd className="now-kbd">⌘K</kbd>}
							<button
								className={`now-send${draft.trim() ? " is-ready" : ""}`}
								type="button"
								onClick={submitDraft}
								disabled={!draft.trim() || sending || submitting}
								aria-busy={sending || submitting}
								aria-label={sendError ? "重试发送" : "发送指令"}
								title="交给对话面板执行"
							>
								<ArrowUp size={15} />
							</button>
						</div>

						<nav className="now-command-footer" aria-label="今日快捷导航">
							<button
								type="button"
								className="now-action-chip"
								onClick={() =>
									fillPrompt(
										workspace
											? `请结合我的当前目标和工作区 ${workspace} 的状态，帮我梳理下一步。先给建议，不执行改动。`
											: "帮我梳理今天最重要的一件事。先问清目标，不执行改动。",
									)
								}
							>
								<Sparkles size={13} />
								<span>执行任务</span>
							</button>
							<button
								type="button"
								className="now-action-chip"
								onClick={() => onNavigate("chat")}
							>
								<MessageSquare size={13} />
								<span>开始会话</span>
							</button>
							<button
								type="button"
								className="now-action-chip"
								onClick={() => onNavigate("goals")}
							>
								<Target size={13} />
								<span>目标管理</span>
							</button>
							<button
								type="button"
								className="now-action-chip"
								onClick={() => onNavigate("projects")}
							>
								<Plus size={13} />
								<span>新建项目</span>
							</button>
						</nav>
					</section>

					{(sendError || notice) && (
						<div className="now-hero-messages">
							{sendError && (
								<div role="alert" id="now-send-error" className="now-error">
									<span>{sendError}</span>
									<button
										className="now-link"
										type="button"
										disabled={sending || submitting}
										onClick={submitDraft}
									>
										重试发送
									</button>
								</div>
							)}
							{notice && (
								<div className="now-notice" role="status">
									<Check size={13} />
									<span>{notice}</span>
									<button
										className="now-link"
										type="button"
										onClick={() => onNavigate("activity")}
									>
										查看回执
									</button>
								</div>
							)}
						</div>
					)}

					<section className="now-card now-intel-section" aria-labelledby="now-intel-title">
						<div className="now-card-head now-intel-head">
							<h2 id="now-intel-title">
								<Sparkles size={14} />
								今日情报
							</h2>
							<div className="now-intel-controls">
								<div className="now-intel-tabs" role="tablist" aria-label="情报分类">
									{INTEL_TABS.map((tab) => (
										<button
											key={tab.id}
											type="button"
											role="tab"
											aria-selected={intelTab === tab.id}
											className={`now-intel-tab${intelTab === tab.id ? " is-active" : ""}`}
											onClick={() => setIntelTab(tab.id)}
										>
											{tab.label}
										</button>
									))}
								</div>
								{feedUpdatedAt && (
									<span className="now-intel-updated">
										{new Date(feedUpdatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 更新
									</span>
								)}
								<button
									type="button"
									className="now-inline-icon"
									aria-label="刷新情报"
									title="刷新情报"
									disabled={feedLoading}
									onClick={() => void loadTechFeed(true)}
								>
									<RefreshCw size={11} className={feedLoading ? "spin" : undefined} />
								</button>
							</div>
						</div>

						{feedInterests.length > 0 && (
							<div className="now-intel-interests" aria-label="根据你的记忆推断的关注方向">
								<span>根据你的记忆：</span>
								{feedInterests.slice(0, 5).map((interest) => (
									<span className="now-intel-interest-chip" key={interest.id}>{interest.label}</span>
								))}
							</div>
						)}
						{feedError && !feedItems.length ? (
							<div className="now-empty-state">
								<p className="now-empty">情报暂不可用：{feedError}</p>
								<button type="button" className="now-link" onClick={() => void loadTechFeed(true)}>
									重试
								</button>
							</div>
						) : feedItems.length > 0 ? (
							intelTab === "all" ? (
								<div className="now-intel-groups">
									{renderIntelSection("for-you", "与你相关", forYouTop, "for-you", 4)}
									{renderIntelSection("company", "头部 AI 公司", withoutForYou(labNews), "company", 5)}
									{renderIntelSection("repo", "Agent 项目", withoutForYou(repoNews), "repo", 4)}
									{renderIntelSection("paper", "AI 论文", withoutForYou(paperNews), "paper", 4)}
									{renderIntelSection("industry", "行业动态", withoutForYou(industryNews), "company", 4)}
									{renderIntelSection("community", "社区热榜", withoutForYou(communityNews), "community", 4)}
								</div>
							) : (
								<ul className="now-intel-list now-intel-list-full">
									{intelItemsForTab(intelTab).map(renderIntelItem)}
								</ul>
							)
						) : (
							<p className="now-empty now-feed-empty">
								{feedLoading ? "正在拉取 AI 新闻、Agent 项目与论文…" : "暂无相关资讯。"}
							</p>
						)}
						{feedUnavailable.length > 0 && (
							<p className="now-intel-footnote">本次未返回：{feedUnavailable.join("、")}</p>
						)}
					</section>

					{/* Conditional Full-Width Approvals Banner (keeps Bento rows aligned) */}
					{openCards.length > 0 && (
						<section className="now-card now-proposals-card" aria-labelledby="now-focus-title">
							<div className="now-card-head">
								<h2 id="now-focus-title">
									<Target size={14} />
									待你拍板
									<span className="now-count is-accent">{openCards.length}</span>
								</h2>
								<button
									type="button"
									className="now-link"
									onClick={() => onNavigate("activity")}
								>
									全部动态 <ArrowRight size={12} />
								</button>
							</div>
							<ul className="now-checklist">
								{groupedCards.slice(0, 4).map((group) => (
									<li key={group.key} title={group.summary}>
										<span className="now-check-label">
											<span className="now-check-title">
												{group.title}
												{group.cards.length > 1 && <span className="now-check-count">×{group.cards.length}</span>}
											</span>
											{group.summary && (
												<span className="now-check-meta">{group.summary}</span>
											)}
										</span>
										<div className="now-check-actions">
											<button
												type="button"
												className="now-approve"
												disabled={Boolean(busyCardId)}
												onClick={() => void handleExecuteCards(group.key, group.cards)}
											>
												{busyCardId === group.key ? <Circle size={12} /> : <Check size={12} />}
												<span>
													{busyCardId === group.key
														? "处理中…"
														: group.cards.length > 1
															? `批准执行 ×${group.cards.length}`
															: "批准执行"}
												</span>
											</button>
											<button
												type="button"
												className="now-dismiss-text"
												disabled={Boolean(busyCardId)}
												onClick={() => void handleDismissCards(group.key, group.cards)}
											>
												忽略
											</button>
										</div>
									</li>
								))}
							</ul>
						</section>
					)}

					{/* Locked Equal-Height 2-Column Row */}
					<div className="now-grid">
						<section className="now-card now-equal-card" aria-labelledby="now-progress-title">
							<div className="now-card-head">
								<h2 id="now-progress-title">
									<Activity size={14} />
									正在进行
									{inProgressCount > 0 && (
										<span className="now-count">{inProgressCount}</span>
									)}
								</h2>
								<button
									type="button"
									className="now-link"
									onClick={() => onNavigate("goals")}
								>
									全部目标 <ArrowRight size={12} />
								</button>
							</div>

							<div className="now-card-body">
								{liveTools.length > 0 && (
									<div className="now-tool-list">
										{liveTools.map((tool) => (
											<span key={tool.toolCallId}>
												<Zap size={11} />
												{tool.toolName} · {tool.status === "updating" ? "更新中" : "执行中"}
											</span>
										))}
									</div>
								)}

								{liveRuns.slice(0, 3).map((run) => (
									<div key={run.id} className="now-row">
										<span className="now-row-dot is-live" aria-hidden="true" />
										<div className="now-row-text">
											<strong>任务 {run.taskId}</strong>
											<span>
												{run.status === "queued"
													? "排队中 · 尚未开始"
													: `执行中 · 已运行 ${elapsed(run.startedAt) || "—"}`}
												{" · "}
												{run.trigger === "scheduled" ? "定时触发" : "手动触发"}
											</span>
										</div>
									</div>
								))}

								{goals.slice(0, 5).map((goal) => {
									const percent = goalPercent(goal.progress);
									return (
										<button
											key={goal.id}
											type="button"
											className="now-row is-button"
											onClick={() => onNavigate("goals")}
										>
											<span className="now-row-dot" aria-hidden="true" />
											<span className="now-row-text">
												<strong>{goal.title}</strong>
												<span>{goal.successCriteria?.[0] ?? "进行中的目标"}</span>
											</span>
											<span className="now-row-progress">
												<span
													className="now-meter"
													role="progressbar"
													aria-label={goal.title}
													aria-valuenow={percent ?? 0}
													aria-valuemin={0}
													aria-valuemax={100}
												>
													<span style={{ width: `${percent ?? 0}%` }} />
												</span>
												<em>{percent === undefined ? "—" : `${percent}%`}</em>
											</span>
										</button>
									);
								})}

								{isStreaming && !liveTools.length && !liveRuns.length && (
									<p className="now-empty">正在组织回复…</p>
								)}
								{!liveRuns.length && !goals.length && !isStreaming && (
									<div className="now-empty-centered is-compact">
										<span className="now-empty-icon"><Target size={18} /></span>
										<p className="now-empty">
											{loading ? "正在读取…" : "今天还没有进行中的目标。"}
										</p>
										{!loading && (
											<div className="now-empty-actions">
												<button type="button" className="now-link" onClick={() => onNavigate("goals")}>
													添加目标 <ArrowRight size={12} />
												</button>
												<button type="button" className="now-link" onClick={() => onNavigate("chat")}>
													开始会话 <ArrowRight size={12} />
												</button>
											</div>
										)}
									</div>
								)}
							</div>
						</section>

						<section className="now-card now-equal-card now-context-card" aria-labelledby="now-workspace-title">
							<div className="now-card-head">
								<h2 id="now-workspace-title">
									<Folder size={14} />
									项目与动态
								</h2>
								<button
									type="button"
									className="now-link"
									onClick={() => onNavigate("projects")}
								>
									全部项目 <ArrowRight size={12} />
								</button>
							</div>

							<div className="now-card-body now-rail-body">
								{workspace && knownWorkspaceFacts.length > 0 && (
									<div className="now-rail-block" aria-label="我知道的工作区状态">
										<div className="now-rail-label">我知道</div>
										<div className="now-facts-inline">
											{knownWorkspaceFacts.map((fact) => (
												<span key={fact.label} className="now-fact-pill">
													<em>{fact.label}</em>
													{fact.value}
												</span>
											))}
										</div>
									</div>
								)}
								{workspace && !knownWorkspaceFacts.length && workspaceWorldLoading && !workspaceWorldState && (
									<p className="now-empty">正在读取工作区状态…</p>
								)}
								{workspace && workspaceWorldError && (
									<p className="now-empty">工作区状态暂不可用</p>
								)}

								{projects.length > 0 && (
									<div className="now-rail-block">
										<div className="now-rail-label">近期项目</div>
										<div className="now-rail-list">
											{projects.map((project) => (
												<button
													key={project.cwd}
													type="button"
													className="now-rail-row"
													onClick={() => onNavigate("projects")}
													title={project.cwd}
												>
													<Folder size={12} className="now-row-icon-muted" />
													<strong className="now-rail-name">{project.name}</strong>
													<span className="now-rail-meta">
														{project.sessions} 会话
													</span>
												</button>
											))}
										</div>
									</div>
								)}

								{activity.length > 0 && (
									<div className="now-rail-block">
										<div className="now-rail-label-row">
											<span className="now-rail-label">近期动态</span>
											<button
												type="button"
												className="now-link"
												onClick={() => onNavigate("activity")}
											>
												全部
											</button>
										</div>
										<ul className="now-timeline">
											{activity.slice(0, 3).map((item) => (
												<li key={item.id} title={item.detail}>
													<Clock3 size={11} />
													<span className="now-timeline-label">{item.label}</span>
													<time>{item.time || "—"}</time>
												</li>
											))}
										</ul>
									</div>
								)}

								{!projects.length && !activity.length && !knownWorkspaceFacts.length && (
									<div className="now-empty-centered">
										<p className="now-empty">
											{loading ? "正在读取…" : "最近还没有项目或活动记录。"}
										</p>
									</div>
								)}
							</div>
						</section>
					</div>

					{/* Full-Width Live World Model State Strip */}
					<WorldStateCard onFillPrompt={fillPrompt} />

					{/* Full-Width 2-Column Editorial Tech Feed Row */}
					<HomeDigestCard
						digest={digest}
						loading={digestLoading}
						error={digestError}
						onRefresh={() => void loadDigest(true)}
						onOpenUrl={openUrl}
						onComposePrompt={fillPrompt}
					/>

				</div>
			</div>
		</div>
	);
}
