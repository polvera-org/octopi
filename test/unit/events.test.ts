import { describe, expect, it } from "vitest";
import type { HarnessEvent, StepKind } from "../../src/protocol/types.ts";
import { initialMapperState, type MapperEnv, type MapperInput, type MapperState, mapEvent, stepKindOf, tailBytes, UPDATE_TAIL_BYTES } from "../../src/runtime/events.ts";

const CWD = "/work/repo";
const SKILLS = "/run/skills";

interface Refs {
	blocked?: Record<string, string>;
	oldTexts?: Record<string, string | undefined>;
	inputs?: Record<string, unknown>;
}

function makeEnv(refs: Refs = {}, clock = { t: 1_000 }): MapperEnv {
	return {
		runId: "run1",
		cwd: CWD,
		modelContextWindow: 200_000,
		appToolNames: new Set(["delegate", "search_web"]),
		packStepKinds: new Map<string, StepKind>([["browse", "web"]]),
		skillsDir: SKILLS,
		blockedReasons: new Map(Object.entries(refs.blocked ?? {})),
		writeOldTexts: new Map(Object.entries(refs.oldTexts ?? {})),
		editInputs: new Map(Object.entries(refs.inputs ?? {})),
		now: () => clock.t,
	};
}

/** Folds inputs through the reducer; returns every frame and the final state. */
function run(inputs: unknown[], env: MapperEnv = makeEnv()): { frames: HarnessEvent[]; state: MapperState } {
	let state = initialMapperState(env);
	const frames: HarnessEvent[] = [];
	for (const input of inputs) {
		const r = mapEvent(state, input as MapperInput, env);
		state = r.state;
		frames.push(...r.frames);
	}
	return { frames, state };
}

// --- pi event factories (shapes as observed in S0 probes) -------------------

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0, total = 0) {
	return { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } };
}

function assistant(text: string, stopReason = "stop", u: unknown = ZERO, extra: Record<string, unknown> = {}) {
	return {
		role: "assistant",
		content: text === "" ? [] : [{ type: "text", text }],
		api: "openai-completions",
		provider: "polvo",
		model: "fake-model",
		usage: u,
		stopReason,
		timestamp: 0,
		...extra,
	};
}

const user = { role: "user", content: "hi", timestamp: 0 };
const system = { role: "system", content: "You are octopi." };
const turnStart = { type: "turn_start" };
const msgStart = (m: unknown) => ({ type: "message_start", message: m });
const msgEnd = (m: unknown) => ({ type: "message_end", message: m });
const delta = (d: string, m: unknown = assistant("")) => ({ type: "message_update", message: m, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: d, partial: m } });
const settled = (aborted = false) => ({ type: "agent_settled", aborted });
const agentEnd = (willRetry = false) => ({ type: "agent_end", messages: [], willRetry });
const gateStart = (id: string, name: string, input: unknown, stepKind: StepKind = "terminal", origin = "harness") => ({
	type: "gate_start",
	toolCallId: id,
	toolName: name,
	origin,
	stepKind,
	summary: `${name} summary`,
	input,
});
const execStart = (id: string, name: string, args: unknown) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
const execUpdate = (id: string, name: string, text: string | null) => ({
	type: "tool_execution_update",
	toolCallId: id,
	toolName: name,
	args: {},
	partialResult: { content: text === null ? [] : [{ type: "text", text }] },
});
const execEnd = (id: string, name: string, text: string, isError = false, extra: Record<string, unknown> = {}) => ({
	type: "tool_execution_end",
	toolCallId: id,
	toolName: name,
	result: { content: [{ type: "text", text }], details: {}, ...extra },
	isError,
	...(isError ? {} : { durationMs: 12 }),
});

/** One assistant reply streamed as deltas and closed with `usage`. */
function reply(text: string, stopReason = "stop", u: unknown = ZERO): unknown[] {
	const final = assistant(text, stopReason, u);
	return [msgStart(assistant("")), ...[...text].map((c) => delta(c)), msgEnd(final)];
}

// ---------------------------------------------------------------------------

describe("prompt → settle (golden)", () => {
	it("emits conversation, turn, text deltas, usage/cost/context and a final result", () => {
		const clock = { t: 1_000 };
		const env = makeEnv({}, clock);
		let state = initialMapperState(env);
		const frames: HarnessEvent[] = [];
		const feed = (inputs: unknown[]) => {
			for (const i of inputs) {
				const r = mapEvent(state, i as MapperInput, env);
				state = r.state;
				frames.push(...r.frames);
			}
		};
		feed([
			{ type: "session_opened", id: "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee" },
			{ type: "agent_start" },
			turnStart,
			msgStart(user),
			msgEnd(user),
			msgStart(assistant("")),
			delta("Hel"),
			delta("lo"),
			msgEnd(assistant("Hello", "stop", usage(120, 8, 0, 0, 0.000_442_4))),
			{ type: "turn_end", message: assistant("Hello"), toolResults: [] },
			agentEnd(),
		]);
		clock.t = 1_750;
		feed([settled()]);

		expect(frames).toEqual([
			{ type: "conversation", id: "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee" },
			{ type: "turn", n: 1 },
			{ type: "text", messageId: "run1:1:1", text: "Hel", delta: true },
			{ type: "text", messageId: "run1:1:1", text: "lo", delta: true },
			{ type: "usage", mode: "delta", inputTokens: 120, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
			{ type: "cost", mode: "delta", microusd: 442, estimated: true },
			{ type: "context", usedTokens: 128, limitTokens: 200_000 },
			{ type: "result", ok: true, text: "Hello", stopReason: "end_turn", numTurns: 1, durationMs: 750 },
		]);
		expect(state.done).toBe(true);
	});

	it("announces the conversation only once", () => {
		const { frames } = run([
			{ type: "session_opened", id: "a" },
			{ type: "session_opened", id: "b" },
		]);
		expect(frames).toEqual([{ type: "conversation", id: "a" }]);
	});
});

describe("messages and turns", () => {
	it("skips system messages and user/tool-result messages", () => {
		const { frames } = run([msgStart(system), delta("x", system), msgEnd(system), msgStart(user), msgEnd(user)]);
		expect(frames).toEqual([]);
	});

	it("does not re-emit the full text at message_end and ignores thinking/toolcall deltas and empty deltas", () => {
		const m = assistant("");
		const { frames } = run([
			turnStart,
			msgStart(m),
			{ type: "message_update", message: m, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: m } },
			{ type: "message_update", message: m, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{", partial: m } },
			delta(""),
			msgEnd(assistant("Hi")),
		]);
		expect(frames).toEqual([{ type: "turn", n: 1 }]);
	});

	it("counts turns from 1 across the run and numbers messages per turn", () => {
		const { frames } = run([turnStart, ...reply("a"), msgStart(assistant("")), delta("b"), turnStart, ...reply("c"), settled()]);
		expect(frames.filter((f) => f.type === "turn")).toEqual([
			{ type: "turn", n: 1 },
			{ type: "turn", n: 2 },
		]);
		expect(frames.filter((f) => f.type === "text").map((f) => (f as { messageId: string }).messageId)).toEqual(["run1:1:1", "run1:1:2", "run1:2:1"]);
		expect(frames.at(-1)).toMatchObject({ type: "result", numTurns: 2, text: "c" });
	});

	it("allocates a message id for a delta that arrives without message_start", () => {
		const { frames } = run([turnStart, delta("x")]);
		expect(frames[1]).toEqual({ type: "text", messageId: "run1:1:1", text: "x", delta: true });
	});

	it("uses an injected message id source", () => {
		const env = { ...makeEnv(), messageId: (t: number, n: number) => `m-${t}-${n}` };
		const { frames } = run([turnStart, ...reply("x")], env);
		expect(frames[1]).toMatchObject({ messageId: "m-1-1" });
	});
});

describe("usage, cost and context", () => {
	it("counts cache tokens as input and reports the split", () => {
		const { frames } = run([turnStart, ...reply("ok", "toolUse", usage(50, 7, 1_000, 200, 0.0123456))]);
		expect(frames.slice(-3)).toEqual([
			{ type: "usage", mode: "delta", inputTokens: 1_250, outputTokens: 7, cacheReadTokens: 1_000, cacheWriteTokens: 200 },
			{ type: "cost", mode: "delta", microusd: 12_346, estimated: true },
			{ type: "context", usedTokens: 1_257, limitTokens: 200_000 },
		]);
	});

	it("emits one set per assistant message, reading only message_end (never message_update)", () => {
		const withUsage = assistant("", "stop", usage(5, 5));
		const { frames } = run([turnStart, msgStart(withUsage), delta("a", withUsage), msgEnd(assistant("a", "toolUse", usage(10, 2))), ...reply("b", "stop", usage(20, 3))]);
		expect(frames.filter((f) => f.type === "usage").map((f) => (f as { inputTokens: number }).inputTokens)).toEqual([10, 20]);
		expect(frames.filter((f) => f.type === "context").map((f) => (f as { usedTokens: number }).usedTokens)).toEqual([12, 23]);
	});

	it("emits nothing for a zero-usage aborted message (G8) and settles as cancelled with the partial text", () => {
		const { frames } = run([turnStart, msgStart(assistant("")), delta("partial "), msgEnd(assistant("partial ", "aborted", ZERO, { errorMessage: "Request was aborted" })), agentEnd(), settled(true)]);
		expect(frames.map((f) => f.type)).toEqual(["turn", "text", "result"]);
		expect(frames.at(-1)).toEqual({ type: "result", ok: false, text: "partial ", stopReason: "cancelled", numTurns: 1, durationMs: 0 });
	});

	it("treats a missing cost total as 0 and skips context when totalTokens is 0", () => {
		const u = { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
		const { frames } = run([turnStart, ...reply("x", "stop", u)]);
		expect(frames.filter((f) => f.type === "cost")).toEqual([{ type: "cost", mode: "delta", microusd: 0, estimated: true }]);
		expect(frames.filter((f) => f.type === "context")).toEqual([]);
	});
});

describe("tools", () => {
	it("maps a bash call: gate start, pi start ignored, bounded updates, end with exitCode (P9)", () => {
		const { frames } = run([
			turnStart,
			gateStart("b1", "bash", { command: "echo out" }),
			execStart("b1", "bash", { command: "echo out" }),
			execUpdate("b1", "bash", null),
			execUpdate("b1", "bash", "out\n"),
			execEnd("b1", "bash", "out\nerr\n", false, { structuredContent: { output: "out\nerr\n", truncated: false, exit_code: 0, wall_time_seconds: 0.01 } }),
		]);
		expect(frames.slice(1)).toEqual([
			{ type: "tool", phase: "start", callId: "b1", name: "bash", origin: "harness", stepKind: "terminal", summary: "bash summary", input: { command: "echo out" } },
			{ type: "tool", phase: "update", callId: "b1", output: { text: "out\n" } },
			{ type: "tool", phase: "end", callId: "b1", ok: true, output: { text: "out\nerr\n", exitCode: 0 } },
		]);
	});

	it("reports a failing bash with ok:false and its exit code", () => {
		const { frames } = run([
			gateStart("b2", "bash", { command: "exit 1" }),
			execEnd("b2", "bash", "failing\n\n\nCommand exited with code 1", true, { structuredContent: { output: "failing\n", truncated: false, exit_code: 1 } }),
		]);
		expect(frames.at(-1)).toEqual({ type: "tool", phase: "end", callId: "b2", ok: false, output: { text: "failing\n\n\nCommand exited with code 1", exitCode: 1 } });
	});

	it("ignores exit codes on other tools and non-integer codes", () => {
		const { frames } = run([
			gateStart("r1", "read", { path: "a" }, "read"),
			execEnd("r1", "read", "x", false, { structuredContent: { exit_code: 0 } }),
			gateStart("b3", "bash", {}),
			execEnd("b3", "bash", "x", false, { structuredContent: { exit_code: "0" } }),
		]);
		for (const f of frames.filter((f) => f.type === "tool" && f.phase === "end")) expect((f as { output: object }).output).not.toHaveProperty("exitCode");
	});

	it("keeps only the last 8 KB of an update, without splitting characters", () => {
		const long = `${"a".repeat(UPDATE_TAIL_BYTES)}${"é".repeat(10)}TAIL`;
		const { frames } = run([gateStart("b1", "bash", {}), execUpdate("b1", "bash", long)]);
		const text = (frames[1] as { output: { text: string } }).output.text;
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(UPDATE_TAIL_BYTES);
		expect(text.endsWith("éTAIL")).toBe(true);
		expect(tailBytes("ééé", 3)).toBe("é");
		expect(tailBytes("short", 10)).toBe("short");
	});

	it("emits blocked:{reason} and no diff or exit code for a call the gate denied", () => {
		const env = makeEnv({ blocked: { w1: "read-only run: write is not allowed" }, inputs: { w1: { path: "a.txt", content: "x" } } });
		const { frames } = run(
			[gateStart("w1", "write", { path: "a.txt", content: "x" }, "edit"), execStart("w1", "write", {}), execEnd("w1", "write", "read-only run: write is not allowed", true)],
			env,
		);
		expect(frames).toEqual([
			{ type: "tool", phase: "start", callId: "w1", name: "write", origin: "harness", stepKind: "edit", summary: "write summary", input: { path: "a.txt", content: "x" } },
			{ type: "tool", phase: "end", callId: "w1", ok: false, output: { text: "read-only run: write is not allowed" }, blocked: { reason: "read-only run: write is not allowed" } },
		]);
	});

	it("falls back to the deny reason when pi's result has no text, and is never ok when blocked", () => {
		const env = makeEnv({ blocked: { b1: "bash was cancelled" } });
		const { frames } = run([gateStart("b1", "bash", {}), { ...execEnd("b1", "bash", ""), result: { content: [] }, isError: false }], env);
		expect(frames.at(-1)).toEqual({ type: "tool", phase: "end", callId: "b1", ok: false, output: { text: "bash was cancelled" }, blocked: { reason: "bash was cancelled" } });
	});

	it("emits a synthetic start (from pi's args) when a call ends without a gate start", () => {
		const { frames } = run([execStart("x1", "delegate", { agent: "vero", task: "review" }), execEnd("x1", "delegate", "done")]);
		expect(frames).toEqual([
			{
				type: "tool",
				phase: "start",
				callId: "x1",
				name: "delegate",
				origin: "app",
				stepKind: "app",
				summary: 'delegate {"agent":"vero","task":"review"}',
				input: { agent: "vero", task: "review" },
			},
			{ type: "tool", phase: "end", callId: "x1", ok: true, output: { text: "done" } },
		]);
	});

	it("emits a synthetic start before an update of an unannounced call, once", () => {
		const { frames } = run([execUpdate("u1", "bash", "a"), execUpdate("u1", "bash", "b"), execEnd("u1", "bash", "ab")]);
		expect(frames.map((f) => (f.type === "tool" ? f.phase : f.type))).toEqual(["start", "update", "update", "end"]);
		expect(frames[0]).toMatchObject({ name: "bash", origin: "harness", stepKind: "terminal", summary: "bash" });
	});

	it("never emits start twice for one call", () => {
		const { frames } = run([gateStart("c", "bash", {}), gateStart("c", "bash", {}), execEnd("c", "bash", "")]);
		expect(frames.filter((f) => f.type === "tool" && f.phase === "start")).toHaveLength(1);
	});

	it("forgets per-call state after the end", () => {
		const { state } = run([gateStart("c", "bash", {}), execStart("c", "bash", {}), execEnd("c", "bash", "")]);
		expect(state.startedCalls.size).toBe(0);
		expect(state.callArgs.size).toBe(0);
	});
});

describe("HarnessDiff extraction (P5)", () => {
	const editRun = (input: unknown, ok = true, id = "e1") =>
		run([gateStart(id, "edit", input, "edit"), execEnd(id, "edit", ok ? "Successfully replaced 2 block(s)" : "Could not find edits[1]", !ok)], makeEnv({ inputs: { [id]: input } }));

	it("emits one diff per normalised edit, workspace-relative", () => {
		const input = { path: "f.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "gamma", newText: "GAMMA" }] };
		expect(editRun(input).frames.at(-1)).toMatchObject({
			ok: true,
			diff: [
				{ path: "f.txt", oldText: "alpha", newText: "ALPHA" },
				{ path: "f.txt", oldText: "gamma", newText: "GAMMA" },
			],
		});
	});

	it("accepts the legacy single-edit form and absolute paths inside cwd", () => {
		expect(editRun({ path: `${CWD}/src/a.ts`, oldText: "x", newText: "y" }).frames.at(-1)).toMatchObject({ diff: [{ path: "src/a.ts", oldText: "x", newText: "y" }] });
	});

	it("keeps absolute paths outside cwd", () => {
		expect(editRun({ path: "/elsewhere/b.ts", edits: [{ oldText: "x", newText: "y" }] }).frames.at(-1)).toMatchObject({ diff: [{ path: "/elsewhere/b.ts" }] });
		expect(editRun({ path: "../sibling/c.ts", edits: [{ oldText: "x", newText: "y" }] }).frames.at(-1)).toMatchObject({ diff: [{ path: "/work/sibling/c.ts" }] });
	});

	it("does not throw on a malformed file:// path: the diff keeps the path as given", () => {
		for (const path of ["file://remote-host/etc/passwd", "file://[bad", "file:///tmp/a%2Fb"]) {
			expect(editRun({ path, edits: [{ oldText: "x", newText: "y" }] }).frames.at(-1)).toMatchObject({ diff: [{ path, oldText: "x", newText: "y" }] });
		}
	});

	it("emits no diff for a failed edit (atomic failure) or a malformed input", () => {
		expect(editRun({ path: "f.txt", edits: [{ oldText: "a", newText: "b" }] }, false).frames.at(-1)).not.toHaveProperty("diff");
		expect(editRun({ path: "f.txt", edits: [{ oldText: 1, newText: "b" }] }).frames.at(-1)).not.toHaveProperty("diff");
		expect(editRun({ edits: [] }).frames.at(-1)).not.toHaveProperty("diff");
		expect(editRun("nope").frames.at(-1)).not.toHaveProperty("diff");
	});

	it("write: previous content captured by the gate as oldText; none for a new file", () => {
		const env = makeEnv({
			oldTexts: { w1: "old notes\n", w2: undefined },
			inputs: { w1: { path: "notes.txt", content: "new notes\n" }, w2: { path: "fresh.txt", content: "hi" } },
		});
		const { frames } = run([gateStart("w1", "write", {}, "edit"), execEnd("w1", "write", "ok"), gateStart("w2", "write", {}, "edit"), execEnd("w2", "write", "ok")], env);
		const ends = frames.filter((f) => f.type === "tool" && f.phase === "end");
		expect(ends[0]).toMatchObject({ diff: [{ path: "notes.txt", oldText: "old notes\n", newText: "new notes\n" }] });
		expect(ends[1]).toMatchObject({ diff: [{ path: "fresh.txt", newText: "hi" }] });
		expect((ends[1] as { diff: object[] }).diff[0]).not.toHaveProperty("oldText");
	});

	it("never emits a diff for other tools", () => {
		const env = makeEnv({ inputs: { r1: { path: "a", oldText: "x", newText: "y" } } });
		expect(run([gateStart("r1", "read", {}, "read"), execEnd("r1", "read", "x")], env).frames.at(-1)).not.toHaveProperty("diff");
	});
});

describe("errors and retries", () => {
	const failed = assistant("", "error", ZERO, { errorMessage: "401 unauthorized" });

	it("holds a model error while pi retries, then drops it when the retry succeeds", () => {
		const { frames } = run([turnStart, msgStart(failed), msgEnd(failed), agentEnd(true), turnStart, ...reply("ok"), agentEnd(), settled()]);
		expect(frames.filter((f) => f.type === "error")).toEqual([]);
		expect(frames.at(-1)).toMatchObject({ type: "result", ok: true, stopReason: "end_turn" });
	});

	it("emits a fatal error once retries are exhausted, then result stopReason error", () => {
		const { frames } = run([turnStart, msgStart(failed), msgEnd(failed), agentEnd(false), settled()]);
		expect(frames.slice(-2)).toEqual([
			{ type: "error", message: "401 unauthorized", fatal: true },
			{ type: "result", ok: false, text: "", stopReason: "error", numTurns: 1, durationMs: 0 },
		]);
	});

	it("uses a generic message when pi gave none", () => {
		const bare = assistant("", "error");
		expect(run([msgStart(bare), msgEnd(bare), agentEnd()]).frames).toEqual([{ type: "error", message: "the model request failed", fatal: true }]);
	});
});

describe("compaction (P3)", () => {
	const end = (reason: string, extra: Record<string, unknown> = {}) => ({
		type: "compaction_end",
		reason,
		result: { summary: "S", firstKeptEntryId: "e", tokensBefore: 950, estimatedTokensAfter: 100, details: {} },
		aborted: false,
		willRetry: false,
		...extra,
	});

	it("maps compaction_end to compacted with preTokens; threshold and overflow are auto", () => {
		const { frames } = run([{ type: "compaction_start", reason: "threshold" }, end("threshold"), end("overflow"), end("manual")]);
		expect(frames).toEqual([
			{ type: "compacted", trigger: "auto", preTokens: 950 },
			{ type: "compacted", trigger: "auto", preTokens: 950 },
			{ type: "compacted", trigger: "manual", preTokens: 950 },
		]);
	});

	it("emits nothing for an aborted or failed compaction", () => {
		expect(run([end("threshold", { aborted: true }), end("threshold", { result: undefined, errorMessage: "x" })]).frames).toEqual([]);
	});

	it("fires between agent_end and agent_settled, before the result", () => {
		const { frames } = run([turnStart, ...reply("ok", "stop", usage(900, 50)), agentEnd(), { type: "compaction_start", reason: "threshold" }, end("threshold"), settled()]);
		expect(frames.slice(-2).map((f) => f.type)).toEqual(["compacted", "result"]);
	});
});

describe("result", () => {
	const settle = (stopReason: string) => run([turnStart, ...reply("t", stopReason), settled()]).frames.at(-1);

	it("maps pi stop reasons", () => {
		expect(settle("stop")).toMatchObject({ ok: true, stopReason: "end_turn" });
		expect(settle("toolUse")).toMatchObject({ ok: true, stopReason: "end_turn" });
		expect(settle("length")).toMatchObject({ ok: false, stopReason: "max_tokens" });
		expect(settle("aborted")).toMatchObject({ ok: false, stopReason: "cancelled" });
		expect(settle("deferred")).toMatchObject({ ok: false, stopReason: "error" });
	});

	it("is an error when the run produced no assistant message, cancelled when aborted", () => {
		expect(run([settled()]).frames).toEqual([{ type: "result", ok: false, text: "", stopReason: "error", numTurns: 0, durationMs: 0 }]);
		expect(run([settled(true)]).frames.at(-1)).toMatchObject({ stopReason: "cancelled" });
	});

	it("reports the limit that stopped the run (first one wins)", () => {
		const { frames } = run([turnStart, ...reply("t"), { type: "limit_reached", stopReason: "budget" }, { type: "limit_reached", stopReason: "max_turns" }, settled(true)]);
		expect(frames.at(-1)).toMatchObject({ ok: false, stopReason: "budget", text: "t" });
	});

	it("does not count a turn pi starts after a limit stopped the run (no turn frame, numTurns unchanged)", () => {
		const limit = { type: "limit_reached", stopReason: "max_turns" };
		const { frames } = run([turnStart, ...reply("a", "toolUse"), turnStart, ...reply("b", "toolUse"), limit, turnStart, msgEnd(assistant("", "aborted")), settled(true)]);
		expect(frames.filter((f) => f.type === "turn")).toEqual([
			{ type: "turn", n: 1 },
			{ type: "turn", n: 2 },
		]);
		expect(frames.at(-1)).toMatchObject({ ok: false, stopReason: "max_turns", numTurns: 2 });
	});

	it("finishes on settle_timeout when pi never settles", () => {
		const { frames } = run([turnStart, msgStart(assistant("")), delta("par"), { type: "settle_timeout" }, settled(), ...reply("late")]);
		expect(frames.at(-1)).toMatchObject({ type: "result", stopReason: "cancelled" });
		expect(frames.filter((f) => f.type === "result")).toHaveLength(1);
	});

	it("emits nothing after the result", () => {
		const { frames, state } = run([...reply("a"), settled(), turnStart, ...reply("b", "stop", usage(1, 1)), gateStart("c", "bash", {}), { type: "compaction_end", reason: "manual", result: { tokensBefore: 1 }, aborted: false, willRetry: false }, settled(), { type: "session_opened", id: "x" }]);
		expect(frames.map((f) => f.type)).toEqual(["text", "result"]);
		expect(state.done).toBe(true);
	});

	it("property: over random event sequences, result is unique and last", () => {
		// mulberry32: deterministic and well distributed.
		let seed = 42;
		const rand = (n: number) => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return (((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n | 0;
		};
		const pool = [
			() => turnStart,
			() => msgStart(assistant("")),
			() => delta("x"),
			() => msgEnd(assistant("x", ["stop", "toolUse", "error", "aborted", "length"][rand(5)], rand(2) ? usage(3, 4) : ZERO)),
			() => agentEnd(rand(2) === 0),
			() => gateStart(`c${rand(3)}`, "bash", {}),
			() => execUpdate(`c${rand(3)}`, "bash", "o"),
			() => execEnd(`c${rand(3)}`, "bash", "o", rand(2) === 0),
			() => ({ type: "compaction_end", reason: "threshold", result: { tokensBefore: 5 }, aborted: false, willRetry: false }),
			() => ({ type: "limit_reached", stopReason: "max_turns" }),
			() => settled(rand(2) === 0),
			() => ({ type: "settle_timeout" }),
		];
		for (let i = 0; i < 500; i++) {
			const inputs = Array.from({ length: 1 + rand(40) }, () => pool[rand(pool.length)]!());
			const endsWithSettle = rand(2) === 0;
			if (endsWithSettle) inputs.push(settled());
			const { frames } = run(inputs);
			const results = frames.flatMap((f, idx) => (f.type === "result" ? [idx] : []));
			expect(results.length).toBeLessThanOrEqual(1);
			if (results.length === 1) expect(results[0]).toBe(frames.length - 1);
			if (endsWithSettle) expect(results).toHaveLength(1);
		}
	});
});

describe("purity", () => {
	it("never mutates the state it is given", () => {
		const env = makeEnv();
		const s0 = initialMapperState(env);
		const s1 = mapEvent(s0, gateStart("c", "bash", {}) as MapperInput, env).state;
		const s2 = mapEvent(s1, execStart("d", "bash", {}) as MapperInput, env).state;
		mapEvent(s2, execEnd("c", "bash", "") as MapperInput, env);
		expect(s0.startedCalls.size).toBe(0);
		expect([...s1.startedCalls]).toEqual(["c"]);
		expect([...s2.startedCalls]).toEqual(["c"]);
		expect([...s2.callArgs.keys()]).toEqual(["d"]);
	});

	it("is deterministic for the same inputs and clock", () => {
		const inputs = [{ type: "session_opened", id: "s" }, turnStart, ...reply("hi", "stop", usage(1, 2)), gateStart("c", "bash", {}), execEnd("c", "bash", "o"), settled()];
		expect(run(inputs).frames).toEqual(run(inputs).frames);
	});

	it("ignores pi events it does not map", () => {
		for (const e of [{ type: "queue_update", steering: [], followUp: [] }, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "x" }, { type: "entry_appended", entry: {} }, { type: "gate_verdict", toolCallId: "c", allowed: true }]) {
			expect(run([e]).frames).toEqual([]);
		}
	});
});

describe("stepKindOf", () => {
	const opts = { cwd: CWD, appToolNames: new Set(["delegate"]), packStepKinds: new Map<string, StepKind>([["browse", "web"]]), skillsDir: SKILLS };
	it.each([
		["read", { path: "src/a.ts" }, "read"],
		["read", { path: `${SKILLS}/tdd/SKILL.md` }, "skill"],
		["read", { path: "../../run/skills/tdd/SKILL.md" }, "skill"],
		["read", { path: `${SKILLS}-other/x` }, "read"],
		["read", undefined, "read"],
		["read", { path: "file://remote-host/etc/passwd" }, "read"],
		["read", { path: "file://[bad" }, "read"],
		["grep", {}, "search"],
		["find", {}, "search"],
		["ls", {}, "search"],
		["bash", {}, "terminal"],
		["powershell", {}, "terminal"],
		["edit", {}, "edit"],
		["write", {}, "edit"],
		["delegate", {}, "app"],
		["browse", {}, "web"],
		["mystery", {}, "other"],
	] as const)("%s %j → %s", (name, input, kind) => {
		expect(stepKindOf(name, input, opts)).toBe(kind);
	});

	it("never yields skill without a skills dir", () => {
		expect(stepKindOf("read", { path: `${SKILLS}/x` }, { ...opts, skillsDir: undefined })).toBe("read");
	});
});
