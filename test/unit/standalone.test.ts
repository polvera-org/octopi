import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { latestSession } from "../../src/cli/exec.ts";
import { chooseModel, openRouterSpec, resolveAgentDir, selectPacks, standalonePolicy, UsageError } from "../../src/cli/standalone.ts";
import { splitTuiArgs } from "../../src/cli/tui.ts";
import type { OutboundFrame } from "../../src/protocol/types.ts";
import { Redactor } from "../../src/runtime/redact.ts";
import { NO_TERMINAL_NOTE, TtyHost, type TtyPrompt } from "../../src/runtime/tty-host.ts";

let base: string;
beforeAll(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "octopi-standalone-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("chooseModel", () => {
	it("takes the catalog default when its key is set, else the first model with a key", () => {
		expect(chooseModel({}, { ANTHROPIC_API_KEY: "k" })).toMatchObject({ provider: "anthropic", id: "claude-opus-5-5" });
		expect(chooseModel({}, { OPENAI_API_KEY: "k" })).toMatchObject({ provider: "openai", auth: { kind: "env", name: "OPENAI_API_KEY" } });
		expect(chooseModel({}, { GEMINI_API_KEY: "k" })).toMatchObject({ provider: "google" });
	});

	it("--model picks from the catalog, or builds an OpenRouter route", () => {
		expect(chooseModel({ model: "anthropic/claude-haiku-4-5" }, {})).toMatchObject({ id: "claude-haiku-4-5" });
		expect(chooseModel({ model: "openrouter/vendor/some-model" }, {})).toEqual(openRouterSpec("vendor/some-model"));
		expect(() => chooseModel({ model: "nope/x" }, {})).toThrow(/unknown model nope\/x/);
	});

	it("explains what to set when nothing is configured", () => {
		expect(() => chooseModel({}, {})).toThrow(/no model available: set one of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY/);
		expect(() => chooseModel({}, { OPENROUTER_API_KEY: "k" })).toThrow(/--model openrouter\/<vendor>\/<model>/);
	});

	it("--model-config reads and validates a model spec file", () => {
		const good = join(base, "good.json");
		const spec = { ...openRouterSpec("x"), provider: "local", id: "m", baseUrl: "http://127.0.0.1:1/v1", auth: { kind: "none" } };
		writeFileSync(good, JSON.stringify(spec));
		expect(chooseModel({ "model-config": good }, {})).toEqual(spec);
		expect(() => chooseModel({ "model-config": good, model: "other/x" }, {})).toThrow(/does not match/);
		const bad = join(base, "bad.json");
		writeFileSync(bad, JSON.stringify({ ...spec, api: "carrier-pigeon" }));
		expect(() => chooseModel({ "model-config": bad }, {})).toThrow(UsageError);
		expect(() => chooseModel({ "model-config": join(base, "missing.json") }, {})).toThrow(UsageError);
	});
});

// Vero review: `octopi exec` ignored the owner's custom endpoints in <agentDir>/models.json.
describe("chooseModel with the agent dir's models.json", () => {
	const local = { ...openRouterSpec("x"), provider: "local", id: "tuned", baseUrl: "http://127.0.0.1:1/v1", auth: { kind: "none" } };
	const agentDir = (models: unknown) => {
		const dir = mkdtempSync(join(base, "agent-"));
		if (models !== undefined) writeFileSync(join(dir, "models.json"), typeof models === "string" ? models : JSON.stringify(models));
		return dir;
	};

	it("--model finds a custom endpoint from models.json", () => {
		expect(chooseModel({ model: "local/tuned" }, {}, agentDir({ models: [local] }))).toEqual(local);
		expect(() => chooseModel({ model: "local/tuned" }, {}, agentDir(undefined))).toThrow(/unknown model local\/tuned/);
	});

	it("uses the models.json default, a keyless endpoint, without any API key", () => {
		expect(chooseModel({}, {}, agentDir({ default: "local/tuned", models: [local] }))).toEqual(local);
	});

	it("applies overrides of catalog models", () => {
		const dir = agentDir({ models: [{ provider: "anthropic", id: "claude-opus-5-5", baseUrl: "https://gateway.test/v1" }] });
		expect(chooseModel({}, { ANTHROPIC_API_KEY: "k" }, dir)).toMatchObject({ id: "claude-opus-5-5", baseUrl: "https://gateway.test/v1" });
	});

	it("a missing models.json changes nothing; an invalid one is a usage error naming the file", () => {
		expect(chooseModel({}, { ANTHROPIC_API_KEY: "k" }, agentDir(undefined))).toMatchObject({ id: "claude-opus-5-5" });
		const bad = agentDir("{ nope");
		expect(() => chooseModel({}, { ANTHROPIC_API_KEY: "k" }, bad)).toThrow(UsageError);
		expect(() => chooseModel({}, { ANTHROPIC_API_KEY: "k" }, bad)).toThrow(join(bad, "models.json"));
	});
});

describe("selectPacks / standalonePolicy / resolveAgentDir", () => {
	it("selects packs", () => {
		expect(selectPacks({}, "darwin")).toEqual(["desktop", "browser"]);
		expect(selectPacks({}, "linux")).toEqual(["browser"]);
		expect(selectPacks({ pack: ["desktop", "desktop"] }, "linux")).toEqual(["desktop"]);
		expect(selectPacks({ "no-packs": true })).toEqual([]);
		expect(() => selectPacks({ pack: ["x"] })).toThrow(/unknown pack "x"/);
		expect(() => selectPacks({ pack: ["browser"], "no-packs": true })).toThrow(/cannot be combined/);
	});

	it("maps the flags onto a policy with the cwd and --add-dir as roots", () => {
		const extra = join(base, "extra");
		mkdirSync(extra, { recursive: true });
		expect(standalonePolicy(base, { "read-only": true, untrusted: true, "no-network": true, autonomy: true, "add-dir": [extra, extra] }, ["/p"])).toEqual({
			permission: "read",
			profile: "untrusted",
			network: false,
			autonomy: true,
			roots: [
				{ path: base, access: "rw" },
				{ path: extra, access: "rw" },
			],
			protectedPaths: ["/p"],
		});
		expect(standalonePolicy(base, {}, [])).toMatchObject({ permission: "edit", profile: "standard", network: true, autonomy: false });
		expect(() => standalonePolicy(base, { "add-dir": [join(base, "missing")] }, [])).toThrow(/not a directory/);
	});

	it("resolves the agent dir from the flag, then OCTOPI_AGENT_DIR, then ~/.octopi/agent", () => {
		expect(resolveAgentDir(join(base, "a1"), { OCTOPI_AGENT_DIR: join(base, "a2") })).toBe(join(base, "a1"));
		expect(resolveAgentDir(undefined, { OCTOPI_AGENT_DIR: join(base, "a2") })).toBe(join(base, "a2"));
	});
});

describe("splitTuiArgs", () => {
	it("takes octopi's flags out and passes the rest to pi unchanged", () => {
		const { flags, rest } = splitTuiArgs([
			"--read-only",
			"--model",
			"anthropic/claude-opus-5-5",
			"--pack=browser",
			"--add-dir",
			"/tmp/x",
			"--continue",
			"--no-packs",
			"-p",
			"hello",
			"--",
			"--autonomy",
		]);
		expect(flags).toEqual({ "read-only": true, "no-packs": true, pack: ["browser"], "add-dir": ["/tmp/x"] });
		expect(rest).toEqual(["--model", "anthropic/claude-opus-5-5", "--continue", "-p", "hello", "--autonomy"]);
	});

	it("rejects malformed octopi flags", () => {
		expect(() => splitTuiArgs(["--pack"])).toThrow(/--pack needs a value/);
		expect(() => splitTuiArgs(["--autonomy=yes"])).toThrow(/takes no value/);
		expect(splitTuiArgs(["-h"]).flags.help).toBe(true);
	});
});

describe("latestSession", () => {
	it("returns the newest session started in this cwd", () => {
		const dir = join(base, "sessions");
		mkdirSync(dir, { recursive: true });
		const header = (id: string, cwd: string) => `${JSON.stringify({ type: "session", id, cwd })}\n`;
		writeFileSync(join(dir, "2026-01-01T00-00-00_a.jsonl"), header("a", "/w"));
		writeFileSync(join(dir, "2026-01-02T00-00-00_b.jsonl"), header("b", "/w"));
		writeFileSync(join(dir, "2026-01-03T00-00-00_c.jsonl"), header("c", "/elsewhere"));
		writeFileSync(join(dir, "2026-01-04T00-00-00_d.jsonl"), "not json");
		expect(latestSession(dir, "/w")).toBe("b");
		expect(latestSession(dir, "/none")).toBeNull();
		expect(latestSession(join(base, "missing"), "/w")).toBeNull();
	});
});

// ---------------------------------------------------------------------------

function ttyHost(opts: { mode?: "text" | "jsonl"; prompt?: TtyPrompt; redactor?: Redactor } = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const host = new TtyHost({
		mode: opts.mode ?? "text",
		out: (s) => out.push(s),
		err: (s) => err.push(s),
		redactor: opts.redactor ?? new Redactor(),
		signals: false,
		...(opts.prompt ? { prompt: opts.prompt } : {}),
	});
	return { host, out: () => out.join(""), err: () => err.join("") };
}

const req = { id: "r1", toolCallId: "c1", tool: "bash", summary: "bash rm -rf build", reason: "bash needs approval" };

describe("TtyHost", () => {
	it("text mode: answer on stdout, tool status and summary on stderr", () => {
		const t = ttyHost();
		const frames: OutboundFrame[] = [
			{ type: "ready", v: 1, protocol: 1, octopi: "0", pi: "0" },
			{ type: "conversation", id: "conv-1" },
			{ type: "text", messageId: "m1", text: "Look", delta: true },
			{ type: "tool", phase: "start", callId: "c1", name: "bash", origin: "harness", stepKind: "terminal", summary: "bash ls" },
			{ type: "tool", phase: "end", callId: "c1", ok: false, output: { text: "" }, blocked: { reason: "read-only run: bash is not allowed" } },
			{ type: "tool", phase: "end", callId: "c2", ok: false, output: { text: "boom\nmore" } },
			{ type: "cost", mode: "delta", microusd: 1500, estimated: false },
			{ type: "text", messageId: "m2", text: "Done.", delta: true },
			{ type: "result", ok: true, text: "Done.", stopReason: "end_turn", numTurns: 2, durationMs: 5 },
		];
		for (const f of frames) t.host.emit(f);
		expect(t.out()).toBe("Look\nDone.\n");
		expect(t.err()).toBe("→ bash ls\n  ✗ blocked: read-only run: bash is not allowed\n  ✗ boom\n[done · 2 turns · $0.0015 · session conv-1]\n");
		expect(t.host.result).toMatchObject({ ok: true });
	});

	it("jsonl mode writes every frame, redacted, as one line", () => {
		const redactor = new Redactor();
		redactor.register("sk-secret-value-123456");
		const t = ttyHost({ mode: "jsonl", redactor });
		t.host.emit({ type: "text", messageId: "m", text: "key sk-secret-value-123456", delta: true });
		expect(t.out()).toBe(`${JSON.stringify({ type: "text", messageId: "m", text: "key [redacted]", delta: true })}\n`);
	});

	// Vero review: an oversize frame threw out of `emit` in `--events jsonl` mode.
	it("jsonl mode shrinks an oversize frame like octopi run, and drops what cannot be shrunk", () => {
		const t = ttyHost({ mode: "jsonl" });
		const huge = "a".repeat(9 * 1024 * 1024);
		expect(() => t.host.emit({ type: "tool", phase: "end", callId: "c", ok: true, output: { text: `${huge}tail` } })).not.toThrow();
		const shrunk = JSON.parse(t.out()) as { output: { text: string } };
		expect(shrunk.output.text.startsWith("…[truncated]")).toBe(true);
		expect(shrunk.output.text.endsWith("tail")).toBe(true);
		expect(t.out().length).toBeLessThan(2 * 1024 * 1024);

		const d = ttyHost({ mode: "jsonl" });
		// shrink() cuts text, message and output but not a summary: this one stays too big.
		expect(() => d.host.emit({ type: "permission_request", id: "r", toolCallId: "c", tool: "x", summary: "s".repeat(9 * 1024 * 1024), reason: "r" })).not.toThrow();
		expect(JSON.parse(d.out())).toMatchObject({ type: "log", level: "warn", code: "frame_dropped" });
	});

	it("denies approvals when there is no terminal", async () => {
		expect(await ttyHost().host.askPermission(req)).toEqual({ decision: "deny", note: NO_TERMINAL_NOTE });
	});

	it("asks on the terminal: y/yes allows, anything else denies, no answer denies", async () => {
		const answers = ["y", "YES ", "n", "", undefined];
		const questions: string[] = [];
		const t = ttyHost({ prompt: async (q) => (questions.push(q), answers.shift()) });
		const got = [];
		for (let i = 0; i < 5; i++) got.push((await t.host.askPermission(req)).decision);
		expect(got).toEqual(["allow", "allow", "deny", "deny", "deny"]);
		expect(questions[0]).toBe("? bash rm -rf build\n  bash needs approval. Allow? [y/N] ");
	});

	it("asks one question at a time", async () => {
		let open = 0;
		let maxOpen = 0;
		const t = ttyHost({
			prompt: async () => {
				maxOpen = Math.max(maxOpen, ++open);
				await new Promise((r) => setTimeout(r, 10));
				open--;
				return "y";
			},
		});
		await Promise.all([t.host.askPermission(req), t.host.askPermission({ ...req, id: "r2" }), t.host.askPermission({ ...req, id: "r3" })]);
		expect(maxOpen).toBe(1);
	});

	it("abort cancels the open question and every later one, and notifies listeners once", async () => {
		const t = ttyHost({ prompt: (_q, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))) });
		const reasons: string[] = [];
		t.host.onAbort((r) => reasons.push(r));
		const pending = t.host.askPermission(req);
		t.host.abort("SIGINT");
		t.host.abort("SIGTERM");
		expect(await pending).toEqual({ decision: "cancel" });
		expect(await t.host.askPermission(req)).toEqual({ decision: "cancel" });
		expect(reasons).toEqual(["SIGINT"]);
		t.host.onAbort((r) => reasons.push(`late:${r}`));
		expect(reasons).toEqual(["SIGINT", "late:SIGINT"]);
	});

	it("a request whose own signal aborts is cancelled", async () => {
		const ac = new AbortController();
		const t = ttyHost({ prompt: (_q, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))) });
		const p = t.host.askPermission(req, ac.signal);
		ac.abort();
		expect(await p).toEqual({ decision: "cancel" });
	});
});
