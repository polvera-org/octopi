/**
 * pi event → `octopi/1` frame mapper (architecture §3.5).
 *
 * A pure reducer: `mapEvent(state, input, env) → { state, frames }`. The clock
 * and message ids are injected, and everything the gate learned about a call
 * (deny reasons, `write` previous content, normalised `edit`/`write` inputs)
 * arrives through read-only maps the runtime shares with the gate. State is
 * never mutated; every input returns a new state.
 *
 * Inputs are pi's session events plus the gate's events (`gate_start` becomes
 * the `tool start` frame, G11) and three runtime signals: the session id once
 * opened, a limit that stopped the run, and the settle timeout after an abort.
 *
 * Invariant: exactly one `result` frame, and nothing after it.
 */
import { isAbsolute, relative } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { summarizeTool } from "../policy/classify.ts";
import type { GateEvent } from "../policy/gate.ts";
import { isWithin, resolveToolPath } from "../policy/paths.ts";
import type { HarnessDiff, HarnessEvent, StepKind, StopReason, ToolOutput } from "../protocol/types.ts";

/** `tool update` frames carry at most this many trailing UTF-8 bytes of output. */
export const UPDATE_TAIL_BYTES = 8 * 1024;

export type MapperInput =
	| AgentSessionEvent
	| GateEvent
	/** The session is open (or forked): its pi session id. */
	| { type: "session_opened"; id: string }
	/** `limits.ts` aborted the run; the result reports this reason. */
	| { type: "limit_reached"; stopReason: "max_turns" | "budget" }
	/** pi did not settle within the kill grace after an abort: finish the run now. */
	| { type: "settle_timeout" };

export interface MapperEnv {
	runId: string;
	cwd: string;
	/** `ModelSpec.contextWindow`: the `context` frame's limit. */
	modelContextWindow: number;
	/** Names registered by the Polvo bridge. */
	appToolNames: ReadonlySet<string>;
	/** Pack tool name → declared step kind. */
	packStepKinds: ReadonlyMap<string, StepKind>;
	/** `<runDir>/skills`: reads under it are `stepKind:"skill"`. */
	skillsDir?: string;
	/** Gate: `toolCallId → reason` for denied or cancelled calls. */
	blockedReasons: ReadonlyMap<string, string>;
	/** Gate: `toolCallId → previous content` of allowed `write` calls (`undefined`: new or too large). */
	writeOldTexts: ReadonlyMap<string, string | undefined>;
	/** Gate: `toolCallId → input` of `edit`/`write` calls, in pi's normalised form (P5). */
	editInputs: ReadonlyMap<string, unknown>;
	/** Milliseconds; injected so the reducer is deterministic. */
	now(): number;
	/** Defaults to `<runId>:<turn>:<n>`. */
	messageId?(turn: number, n: number): string;
}

export interface MapperState {
	readonly done: boolean;
	readonly startedAt: number;
	/** Turns of this run so far (1-based once the first turn starts). */
	readonly turn: number;
	/** Assistant messages started in the current turn. */
	readonly messagesInTurn: number;
	readonly messageId: string | undefined;
	readonly conversationSent: boolean;
	/** Calls that already have a `tool start` frame. */
	readonly startedCalls: ReadonlySet<string>;
	/** Raw args from pi's `tool_execution_start`, only to describe a synthetic start. */
	readonly callArgs: ReadonlyMap<string, { name: string; args: unknown }>;
	/** Text of the last assistant message. */
	readonly lastText: string;
	/** pi stop reason of the last assistant message. */
	readonly lastStopReason: string | undefined;
	/** Error of the last assistant message, held until pi decides whether to retry. */
	readonly pendingError: string | undefined;
	readonly errored: boolean;
	readonly limit: "max_turns" | "budget" | undefined;
}

export interface MapResult {
	state: MapperState;
	frames: HarnessEvent[];
}

export function initialMapperState(env: Pick<MapperEnv, "now">): MapperState {
	return {
		done: false,
		startedAt: env.now(),
		turn: 0,
		messagesInTurn: 0,
		messageId: undefined,
		conversationSent: false,
		startedCalls: new Set(),
		callArgs: new Map(),
		lastText: "",
		lastStopReason: undefined,
		pendingError: undefined,
		errored: false,
		limit: undefined,
	};
}

export function mapEvent(state: MapperState, input: MapperInput, env: MapperEnv): MapResult {
	if (state.done) return { state, frames: [] };
	const none: MapResult = { state, frames: [] };

	switch (input.type) {
		case "session_opened":
			if (state.conversationSent) return none;
			return { state: { ...state, conversationSent: true }, frames: [{ type: "conversation", id: input.id }] };

		case "limit_reached":
			return state.limit ? none : { state: { ...state, limit: input.stopReason }, frames: [] };

		case "settle_timeout":
			return finish(state, true, env);

		case "agent_settled":
			return finish(state, input.aborted, env);

		case "gate_start": {
			if (state.startedCalls.has(input.toolCallId)) return none;
			return {
				state: { ...state, startedCalls: withItem(state.startedCalls, input.toolCallId) },
				frames: [
					{
						type: "tool",
						phase: "start",
						callId: input.toolCallId,
						name: input.toolName,
						origin: input.origin,
						stepKind: input.stepKind,
						summary: input.summary,
						...(input.input === undefined ? {} : { input: input.input }),
					},
				],
			};
		}

		case "gate_verdict":
			// Its data reaches the mapper through `blockedReasons` / `writeOldTexts`.
			return none;

		case "turn_start": {
			// A limit already stopped the run: pi may still open the next turn before its abort lands,
			// but that turn never reaches the model and does not count.
			if (state.limit) return none;
			const turn = state.turn + 1;
			return { state: { ...state, turn, messagesInTurn: 0, messageId: undefined }, frames: [{ type: "turn", n: turn }] };
		}

		case "message_start": {
			if (!isAssistant(input.message)) return none;
			const n = state.messagesInTurn + 1;
			return { state: { ...state, messagesInTurn: n, messageId: messageIdOf(env, state.turn, n) }, frames: [] };
		}

		case "message_update": {
			const ev = input.assistantMessageEvent;
			if (!isAssistant(input.message) || ev.type !== "text_delta" || ev.delta === "") return none;
			let next = state;
			if (next.messageId === undefined) {
				const n = next.messagesInTurn + 1;
				next = { ...next, messagesInTurn: n, messageId: messageIdOf(env, next.turn, n) };
			}
			return { state: next, frames: [{ type: "text", messageId: next.messageId!, text: ev.delta, delta: true }] };
		}

		case "message_end": {
			const msg = input.message;
			if (!isAssistant(msg)) return none;
			const frames: HarnessEvent[] = [];
			const u = msg.usage;
			if (u && u.input + u.output + u.cacheRead + u.cacheWrite > 0) {
				frames.push(
					{
						type: "usage",
						mode: "delta",
						inputTokens: u.input + u.cacheRead + u.cacheWrite,
						outputTokens: u.output,
						cacheReadTokens: u.cacheRead,
						cacheWriteTokens: u.cacheWrite,
					},
					{ type: "cost", mode: "delta", microusd: Math.round((u.cost?.total ?? 0) * 1e6), estimated: true },
				);
				if (u.totalTokens > 0) frames.push({ type: "context", usedTokens: u.totalTokens, limitTokens: env.modelContextWindow });
			}
			return {
				state: {
					...state,
					messageId: undefined,
					lastText: textOfMessage(msg),
					lastStopReason: msg.stopReason,
					pendingError: msg.stopReason === "error" ? msg.errorMessage || "the model request failed" : undefined,
				},
				frames,
			};
		}

		case "agent_end": {
			if (state.pendingError === undefined) return none;
			if (input.willRetry) return { state: { ...state, pendingError: undefined }, frames: [] };
			return {
				state: { ...state, pendingError: undefined, errored: true },
				frames: [{ type: "error", message: state.pendingError, fatal: true }],
			};
		}

		case "tool_execution_start":
			// G11: the gate already emitted (or will emit) the start; keep the args only for a synthetic start.
			return { state: { ...state, callArgs: withEntry(state.callArgs, input.toolCallId, { name: input.toolName, args: input.args }) }, frames: [] };

		case "tool_execution_update": {
			const text = tailBytes(textOfResult(input.partialResult), UPDATE_TAIL_BYTES);
			if (text === "") return none;
			const started = ensureStarted(state, input.toolCallId, input.toolName, input.args, env);
			return { state: started.state, frames: [...started.frames, { type: "tool", phase: "update", callId: input.toolCallId, output: { text } }] };
		}

		case "tool_execution_end": {
			const { toolCallId: callId, toolName: name } = input;
			const started = ensureStarted(state, callId, name, undefined, env);
			const reason = env.blockedReasons.get(callId);
			const ok = !input.isError && reason === undefined;
			const output: ToolOutput = { text: textOfResult(input.result) || (reason ?? "") };
			const exitCode = exitCodeOf(name, input.result);
			if (exitCode !== undefined && reason === undefined) output.exitCode = exitCode;
			const diff = ok ? diffOf(name, callId, env) : undefined;
			const frame: HarnessEvent = {
				type: "tool",
				phase: "end",
				callId,
				ok,
				output,
				...(diff && diff.length > 0 ? { diff } : {}),
				...(reason === undefined ? {} : { blocked: { reason } }),
			};
			return {
				state: { ...started.state, startedCalls: without(started.state.startedCalls, callId), callArgs: withoutKey(started.state.callArgs, callId) },
				frames: [...started.frames, frame],
			};
		}

		case "compaction_end": {
			if (input.aborted || input.result === undefined) return none;
			return {
				state,
				frames: [
					{
						type: "compacted",
						trigger: input.reason === "manual" ? "manual" : "auto",
						...(typeof input.result.tokensBefore === "number" ? { preTokens: input.result.tokensBefore } : {}),
					},
				],
			};
		}

		default:
			return none;
	}
}

/** Step kind of a call (§3.5), used when the mapper has to describe a call itself. */
export function stepKindOf(
	name: string,
	input: unknown,
	opts: { cwd: string; appToolNames: ReadonlySet<string>; packStepKinds: ReadonlyMap<string, StepKind>; skillsDir?: string },
): StepKind {
	switch (name) {
		case "read": {
			const path = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
			const abs = path === undefined ? null : resolveToolPath(path, opts.cwd);
			if (abs !== null && opts.skillsDir !== undefined && isWithin(opts.skillsDir, abs)) return "skill";
			return "read";
		}
		case "grep":
		case "find":
		case "ls":
			return "search";
		case "bash":
		case "powershell":
			return "terminal";
		case "edit":
		case "write":
			return "edit";
	}
	if (opts.appToolNames.has(name)) return "app";
	return opts.packStepKinds.get(name) ?? "other";
}

// ---------------------------------------------------------------------------

function finish(state: MapperState, aborted: boolean, env: MapperEnv): MapResult {
	const stopReason = stopReasonOf(state, aborted);
	return {
		state: { ...state, done: true },
		frames: [
			{
				type: "result",
				ok: stopReason === "end_turn",
				text: state.lastText,
				stopReason,
				numTurns: state.turn,
				durationMs: Math.max(0, env.now() - state.startedAt),
			},
		],
	};
}

function stopReasonOf(state: MapperState, aborted: boolean): StopReason {
	if (state.limit) return state.limit;
	if (state.errored || state.pendingError !== undefined || state.lastStopReason === "error") return "error";
	if (aborted || state.lastStopReason === "aborted") return "cancelled";
	switch (state.lastStopReason) {
		case "stop":
		case "toolUse":
			return "end_turn";
		case "length":
			return "max_tokens";
		default:
			// No assistant message, or a stop reason a single-shot run cannot finish on.
			return "error";
	}
}

/** Emits a synthetic `tool start` when a call reaches pi's execution events without one from the gate. */
function ensureStarted(state: MapperState, callId: string, name: string, args: unknown, env: MapperEnv): MapResult {
	if (state.startedCalls.has(callId)) return { state, frames: [] };
	const input = args ?? state.callArgs.get(callId)?.args ?? env.editInputs.get(callId);
	return {
		state: { ...state, startedCalls: withItem(state.startedCalls, callId) },
		frames: [
			{
				type: "tool",
				phase: "start",
				callId,
				name,
				origin: env.appToolNames.has(name) ? "app" : "harness",
				stepKind: stepKindOf(name, input, env),
				summary: summarizeTool(name, input),
				...(input === undefined ? {} : { input }),
			},
		],
	};
}

function diffOf(name: string, callId: string, env: MapperEnv): HarnessDiff[] | undefined {
	const input = env.editInputs.get(callId);
	if (!isRecord(input) || typeof input.path !== "string") return undefined;
	const path = displayPath(input.path, env.cwd);
	if (name === "write") {
		if (typeof input.content !== "string") return undefined;
		const oldText = env.writeOldTexts.get(callId);
		return [{ path, ...(oldText === undefined ? {} : { oldText }), newText: input.content }];
	}
	if (name !== "edit") return undefined;
	const edits = Array.isArray(input.edits) ? input.edits : [input];
	return edits.flatMap((e): HarnessDiff[] =>
		isRecord(e) && typeof e.oldText === "string" && typeof e.newText === "string" ? [{ path, oldText: e.oldText, newText: e.newText }] : [],
	);
}

/** Workspace-relative when inside `cwd`, else absolute; as given when it does not resolve (malformed `file://`). */
function displayPath(path: string, cwd: string): string {
	const abs = resolveToolPath(path, cwd);
	if (abs === null) return path;
	if (!isWithin(cwd, abs) || abs === cwd) return abs;
	const rel = relative(cwd, abs);
	return isAbsolute(rel) ? abs : rel;
}

/** P9: bash reports its exit status in `result.structuredContent.exit_code`. */
function exitCodeOf(name: string, result: unknown): number | undefined {
	if (name !== "bash" && name !== "powershell") return undefined;
	const sc = isRecord(result) ? result.structuredContent : undefined;
	const code = isRecord(sc) ? sc.exit_code : undefined;
	return typeof code === "number" && Number.isInteger(code) ? code : undefined;
}

function textOfResult(result: unknown): string {
	const content = isRecord(result) ? result.content : undefined;
	if (!Array.isArray(content)) return "";
	return content.map((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

interface AssistantLike {
	role: "assistant";
	content: unknown[];
	stopReason: string;
	errorMessage?: string;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost?: { total: number } };
}

function isAssistant(message: unknown): message is AssistantLike {
	return isRecord(message) && message.role === "assistant" && Array.isArray(message.content);
}

function textOfMessage(msg: AssistantLike): string {
	return msg.content.map((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

function messageIdOf(env: MapperEnv, turn: number, n: number): string {
	return env.messageId ? env.messageId(turn, n) : `${env.runId}:${turn}:${n}`;
}

/** The last `maxBytes` UTF-8 bytes of `text`, never starting inside a character. */
export function tailBytes(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
	return buf.subarray(start).toString("utf8");
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function withItem<T>(set: ReadonlySet<T>, item: T): ReadonlySet<T> {
	return new Set([...set, item]);
}

function without<T>(set: ReadonlySet<T>, item: T): ReadonlySet<T> {
	const next = new Set(set);
	next.delete(item);
	return next;
}

function withEntry<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
	return new Map([...map, [key, value]]);
}

function withoutKey<K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
	const next = new Map(map);
	next.delete(key);
	return next;
}
