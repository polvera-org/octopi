/**
 * `octopi/1` frame types (architecture §3.0, §3.4, §3.5).
 *
 * This module is the frozen seam with `@polvo/plugin-octopi`: it has no `pi`
 * imports, and `HarnessEvent` members mirror `polvo-bot`'s union byte for byte
 * (fields marked ★ are octopi additions the plugin may drop).
 */

/** UI category of a tool step. */
export type StepKind = "read" | "search" | "terminal" | "edit" | "skill" | "app" | "web" | "other";

/** `harness` for octopi's own tools, `app` for Polvo bridge tools (the host renders those itself). */
export type ToolOrigin = "harness" | "app";

/** One file change made by `edit`/`write`. `path` is workspace-relative when inside `cwd`. */
export interface HarnessDiff {
	path: string;
	/** Previous text; `undefined` for a new file or when the previous content was too large to capture. */
	oldText?: string;
	newText: string;
}

export interface ToolOutput {
	text: string;
	exitCode?: number;
}

export type StopReason = "end_turn" | "max_tokens" | "cancelled" | "error" | "max_turns" | "budget";

export type HarnessEvent =
	| { type: "conversation"; id: string }
	| { type: "text"; messageId: string; text: string; delta: boolean }
	| {
			type: "tool";
			phase: "start";
			callId: string;
			name: string;
			origin: ToolOrigin;
			stepKind: StepKind;
			summary: string;
			input?: unknown;
	  }
	| { type: "tool"; phase: "update"; callId: string; output: ToolOutput }
	| {
			type: "tool";
			phase: "end";
			callId: string;
			ok: boolean;
			output: ToolOutput;
			diff?: HarnessDiff[];
			/** ★ Set when the gate denied or cancelled the call (it never ran). */
			blocked?: { reason: string };
	  }
	| { type: "turn"; n: number }
	| {
			type: "usage";
			mode: "delta";
			inputTokens: number;
			outputTokens: number;
			/** ★ */
			cacheReadTokens?: number;
			/** ★ */
			cacheWriteTokens?: number;
	  }
	| { type: "cost"; mode: "delta"; microusd: number; estimated: boolean }
	| { type: "context"; usedTokens: number; limitTokens: number }
	| { type: "compacted"; trigger: "auto" | "manual"; preTokens?: number }
	| { type: "result"; ok: boolean; text: string; stopReason: StopReason; numTurns: number; durationMs: number }
	| { type: "error"; message: string; fatal: boolean };

export type HarnessEventType = HarnessEvent["type"];

/** Host → octopi. */
export type InboundFrame =
	| { type: "init"; v: 1; secrets: { modelToken: string | null; mcpToken: string | null } }
	| { type: "permission_response"; id: string; decision: "allow" | "deny" | "cancel"; note?: string }
	| { type: "abort"; reason?: string };

/** octopi → host. */
export type OutboundFrame =
	| { type: "ready"; v: 1; protocol: 1; octopi: string; pi: string }
	| HarnessEvent
	| { type: "permission_request"; id: string; toolCallId: string; tool: string; summary: string; input?: unknown; reason: string }
	| { type: "log"; level: "info" | "warn"; message: string; code?: string };

export type ModelApi = "openai-completions" | "anthropic-messages" | "google-generative-ai";

export type ModelAuth = { kind: "run-token" } | { kind: "env"; name: string } | { kind: "none" };

/** A fully resolved model route (§3.4). octopi never chooses routing itself. */
export interface ModelSpec {
	/** pi provider name registered for this run, e.g. "polvo". */
	provider: string;
	/** Model id sent upstream. */
	id: string;
	api: ModelApi;
	baseUrl: string;
	auth: ModelAuth;
	/** Extra request headers; only the literal `${token}` placeholder is substituted. */
	headers?: Record<string, string>;
	contextWindow: number;
	maxTokens: number;
	/** USD per million tokens; zeros mean cost 0. */
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	input: ("text" | "image")[];
	reasoning: boolean;
	thinking?: "off" | "low" | "medium" | "high";
	/** pi compat flags passthrough. */
	compat?: Record<string, unknown>;
}
