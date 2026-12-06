import { AgentContextSection } from "@fraym/ui";
import type { EngineContextCostItem, EngineContextCostReport } from "@fraym/driver";
import type { ContextDoor } from "../page/types";

const TOOLS = ["read", "edit", "write", "bash", "grep", "glob", "lsp", "task", "todo", "web_search", "loop", "models", "browser", "palace", "image_generate", "watch", "present", "artifacts", "board", "locker", "code_health", "plugins", "mcp", "ast_edit", "debug", "team", "worktree", "link_review", "calendar", "gmail", "slack", "discord", "youtube"];
const DEVICES = ["unreal", "unreal_playtest_run", "hn_search", "hn_item", "hn_user", "hn_front", "hn_domain", "hn_thread_since", "bluesky_search_posts", "bluesky_get_posts", "bluesky_thread", "bluesky_quotes", "bluesky_profile", "bluesky_author_feed", "bluesky_find_feeds", "bluesky_trends", "bluesky_publish", "newsletter_provider", "newsletter_list_issues", "newsletter_issue_stats", "newsletter_audience", "newsletter_issue_draft", "reddit_search", "reddit_read_post", "reddit_my_profile", "x_me", "x_search", "x_get_post", "x_read_thread", "x_user_lookup", "x_usage", "x_post", "x_thread", "discord_list_channels", "discord_read_messages", "discord_search_messages", "slack_list_channels", "slack_read_messages", "google_calendar_list_events", "gmail_list_messages", "gmail_read_message", "control_list_sessions"];
const SKILLS = ["unreal-mcp", "unreal-ai", "create-toolset", "character-studio-qa", "metahuman-conform", "execution-cinematic", "code-health", "browser", "image", "video", "watch", "youtube", "last30days", "taste", "impeccable", "calendar", "gmail", "slack", "discord", "reddit", "x", "fallow", "react-doctor", "skill-creator", "engram-memory", "locker", "model-intel", "openrouter", "signup", "pricing", "schema"];
const RULES = ["ban-comments", "ban-comments-python", "code-health-context", "code-health-tool", "engram-context", "go-add-cleanup", "go-bench-loop", "go-exp-promoted", "go-ioutil", "go-join-hostport", "go-new-expr", "go-rand-v2", "go-range-int", "locker-context", "locker-tool", "machinist-workshop-context", "model-intel-context", "model-intel-tool", "rs-box-leak", "rs-clone-on-copy", "rs-collapsible-if", "rs-explicit-iter", "rs-needless-return", "rs-redundant-clone", "ts-no-tiny-functions", "ts-set-map", "ts-no-any", "ts-prefer-const", "ts-no-enum", "ts-no-namespace", "unreal-safety", "unreal-build", "unreal-assets", "unreal-blueprints", "unreal-playtest", "unreal-sequencer", "unreal-niagara", "unreal-gas", "unreal-umg", "unreal-materials", "unreal-landscape", "unreal-worldpartition"];

function spread(index: number, scale: number): number {
	return Math.round(((index * 7919) % 97) * scale) + scale;
}

function usageOf(index: number, tracked: boolean): EngineContextCostItem["usage"] {
	return { calls: index % 5 === 0 || index % 7 === 0 ? 0 : spread(index, 3), errors: 0, windowDays: 30, tracked };
}

function items(): readonly EngineContextCostItem[] {
	const owner = { type: "builtin" } as const;
	return [
		...TOOLS.map((name, index): EngineContextCostItem => ({ kind: "tool", name, owner, enabled: true, loadMode: index < 22 ? "eager" : "deferred", resident: index < 22 ? spread(index, 24) + 120 : 0, onUse: spread(index, 40) + 200, usage: usageOf(index, true) })),
		...DEVICES.map((name, index): EngineContextCostItem => ({ kind: "tool", name, owner, enabled: true, loadMode: "mounted", resident: 38 + (index % 6) * 11, onUse: spread(index, 60) + 400, usage: usageOf(index + 3, true) })),
		...SKILLS.map((name, index): EngineContextCostItem => ({ kind: "skill", name, owner, enabled: true, loadMode: "deferred", resident: 20 + (index % 5) * 6, onUse: spread(index, 220) + 900, usage: usageOf(index + 1, true) })),
		...RULES.map((name, index): EngineContextCostItem => ({ kind: "rule", name, owner, enabled: true, loadMode: index < 7 ? "eager" : "stream", resident: index < 7 ? 180 + index * 60 : 0, onUse: index < 7 ? 0 : spread(index, 20) + 80, usage: index < 7 ? { calls: 0, errors: 0, windowDays: 30, tracked: false } : usageOf(index + 2, true) })),
	];
}

export type ContextFixtureState = "ready" | "over" | "plain" | "indexing" | "error" | "measuring";

export const CONTEXT_FIXTURE_STATES: readonly ContextFixtureState[] = ["ready", "over", "plain", "indexing", "error", "measuring"];

function reportFor(state: ContextFixtureState, agent: string, measured: EngineContextCostReport | null): EngineContextCostReport {
	const all = measured?.items ?? items();
	const base: EngineContextCostReport = measured ?? {
		computedAt: new Date().toISOString(),
		stale: false,
		fingerprint: "harness",
		conditions: { model: "anthropic/claude-sonnet-4.5", tokenizer: "o200k_base", cwd: "~/code/storefront", mcpFromCache: [], mcpUnknown: [], dynamicKinds: ["hook"] },
		totals: { resident: 32_739, onDemand: 119_922, base: 6_412, byKind: {} },
		items: all,
		plugins: {},
		mcpServers: {},
		suggestions: [],
	};
	const withBudget = state === "ready" ? { budget: { startTokens: 33_000, measuredTokens: 28_544 } } : state === "over" ? { budget: { startTokens: 24_000, measuredTokens: 28_544 } } : {};
	const { budget: _drop, ...unbudgeted } = base;
	return {
		...unbudgeted,
		...withBudget,
		conditions: { ...base.conditions, agent, space: "code" },
		items: state === "indexing" ? all.map(({ usage: _usage, ...item }) => item) : all,
	};
}

export function contextDoor(state: ContextFixtureState, measured: EngineContextCostReport | null): ContextDoor {
	const controller = {
		available: true,
		report: (agent?: { readonly name: string }): Promise<EngineContextCostReport> => {
			if (state === "measuring") return Promise.withResolvers<EngineContextCostReport>().promise;
			if (state === "error") return Promise.reject(new Error("The engine did not answer in time."));
			return Promise.resolve(reportFor(state, agent?.name ?? "coding", measured));
		},
	};
	return {
		Section: ({ agent }) => <AgentContextSection controller={controller} agent={{ name: agent, space: "code" }} />,
	};
}
