/**
 * S6: `octopi run` end to end. Each test spawns the real `node dist/cli.js run`
 * against the fake LLM and the fake Polvo tool proxy.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutboundFrame } from "../../src/protocol/types.ts";
import { contentText, FakeLlmServer, systemPromptOf } from "../support/fake-llm.ts";
import { DELEGATE_FINAL_TEXT, FakePolvoProxy, POLVO_TOOLS } from "../support/fake-polvo-proxy.ts";
import { closedPort, MODEL_TOKEN, OctopiProcess, parseStdout, resultOf, RunSandbox, runOctopi, shape, textOf } from "../support/octopi-run.ts";

let sandbox: RunSandbox;
let llm: FakeLlmServer;
let proxy: FakePolvoProxy;

beforeEach(async () => {
	sandbox = new RunSandbox();
	llm = new FakeLlmServer();
	proxy = new FakePolvoProxy();
	await Promise.all([llm.start(), proxy.start()]);
});

afterEach(async () => {
	await Promise.all([llm.stop(), proxy.stop()]);
	sandbox.dispose();
});

type ToolEnd = Extract<OutboundFrame, { type: "tool"; phase: "end" }>;
type ToolStart = Extract<OutboundFrame, { type: "tool"; phase: "start" }>;
const toolEnds = (frames: OutboundFrame[]) => frames.filter((f): f is ToolEnd => f.type === "tool" && f.phase === "end");
const toolStarts = (frames: OutboundFrame[]) => frames.filter((f): f is ToolStart => f.type === "tool" && f.phase === "start");

describe("octopi run: a full turn", () => {
	it("prompt → read → native delegate hold → text → result, with stdout carrying only octopi/1 frames", async () => {
		writeFileSync(join(sandbox.workdir, "notes.txt"), "the bug is in parser.ts");
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: "notes.txt" } }] },
			{ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "review parser.ts" } }] },
			{ kind: "text", deltas: ["All ", "done."] },
		);
		const cfg = sandbox.config(llm.baseUrl, proxy.url);
		cfg.prompt = { text: "fix the bug", context: "ticket #12", attachments: [] };
		sandbox.writeConfig(cfg);

		const out = await runOctopi(sandbox, { mcpToken: proxy.token });
		expect(out.code, out.stderr).toBe(0);

		// stdout purity: strict LF JSONL, frames only, result last and unique.
		const frames = parseStdout(out.stdout);
		expect(frames).toEqual(out.frames);
		expect(frames.filter((f) => f.type === "result")).toHaveLength(1);
		expect(shape(frames)).toEqual([
			"ready",
			"conversation",
			"turn",
			"tool:start:read",
			"tool:end",
			"turn",
			"tool:start:delegate",
			"tool:update",
			"tool:end",
			"turn",
			"text",
			"result",
		]);
		expect(frames[0]).toEqual({ type: "ready", v: 1, protocol: 1, octopi: "0.1.0", pi: "1.7.0" });
		const conversation = frames[1] as Extract<OutboundFrame, { type: "conversation" }>;
		expect(sandbox.sessionFiles()).toEqual([expect.stringMatching(new RegExp(`_${conversation.id}\\.jsonl$`))]);

		const [read, delegate] = toolEnds(frames);
		expect(read).toMatchObject({ callId: "r1", ok: true, output: { text: "the bug is in parser.ts" } });
		expect(toolStarts(frames)[1]).toMatchObject({ callId: "d1", name: "delegate", origin: "app", stepKind: "app" });
		expect(delegate).toMatchObject({ callId: "d1", ok: true, output: { text: DELEGATE_FINAL_TEXT } });
		expect(textOf(frames)).toBe("All done.");
		expect(resultOf(frames)).toMatchObject({ type: "result", ok: true, text: "All done.", stopReason: "end_turn", numTurns: 3 });
		expect(frames.filter((f) => f.type === "usage")).toHaveLength(3);
		expect(frames.find((f) => f.type === "cost")).toMatchObject({ mode: "delta", estimated: true });

		// Model side: run token on the wire, octopi-composed system prompt, context in the user turn.
		const first = llm.requests[0]!;
		expect(first.headers.authorization).toBe(`Bearer ${MODEL_TOKEN}`);
		expect(first.headers["x-polvo-run-token"]).toBe(MODEL_TOKEN);
		const system = systemPromptOf(first);
		expect(system.startsWith("You are octopi, a careful engineer.\n\n<cwd>\n.\n</cwd>")).toBe(true);
		expect(system).toContain("- delegate: Hands a task to another agent.");
		expect(system).toContain("Use delegate to hand a well-scoped task to another agent");
		expect(system).not.toContain(sandbox.root);
		expect(contentText(first.body.messages.at(-1)?.content)).toBe("<context>\nticket #12\n</context>\n\nfix the bug");
		expect(proxy.toolCalls.map((c) => c.name)).toEqual(["delegate", "wait", "wait"]);

		// Isolation: nothing under HOME/.pi; files only in the run dir, the session dir and the workdir.
		expect(existsSync(join(sandbox.home, ".pi"))).toBe(false);
		for (const f of sandbox.files()) expect(f).toMatch(/^(run|state\/octopi\/sessions|work)\//);
		expect(out.stderr).not.toContain(MODEL_TOKEN);
	});
});

describe("octopi run: skills", () => {
	it("materializes skills under <runDir>/skills and serves a read of the stable alias path from there (stepKind skill, no prompt)", async () => {
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "s1", name: "read", arguments: { path: "/octopi/skills/tdd/references/a.md" } }] },
			{ kind: "text", deltas: ["ok"] },
		);
		const cfg = sandbox.config(llm.baseUrl);
		cfg.skills = [{ name: "tdd", description: "Test first", body: "# TDD", files: [{ path: "references/a.md", content: "cmVmZXJlbmNlIEE=", encoding: "base64" }] }];
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox, { onPermission: () => "deny" });
		expect(out.code, out.stderr).toBe(0);
		expect(readFileSync(join(sandbox.runDir, "skills/tdd/SKILL.md"), "utf8")).toBe("# TDD");
		expect(out.frames.some((f) => f.type === "permission_request")).toBe(false);
		expect(toolStarts(out.frames)[0]).toMatchObject({ name: "read", stepKind: "skill" });
		expect(toolEnds(out.frames)[0]).toMatchObject({ ok: true, output: { text: "reference A" } });
		expect(systemPromptOf(llm.requests[0]!)).toContain("<location>/octopi/skills/tdd/SKILL.md</location>");
		// The transcript keeps the alias (what the model wrote), so the cached prefix stays stable.
		expect(JSON.stringify(llm.requests[1]!.body.messages)).toContain("/octopi/skills/tdd/references/a.md");
	});

	it("a skill file path that escapes its skill is a config error (exit 2)", async () => {
		const cfg = sandbox.config(llm.baseUrl);
		cfg.skills = [{ name: "tdd", description: "x", body: "x", files: [{ path: "../../escape.md", content: "x" }] }];
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code).toBe(2);
		expect(out.frames).toEqual([{ type: "error", fatal: true, message: expect.stringContaining("skills/0/files/0/path") }]);
		expect(existsSync(join(sandbox.root, "escape.md"))).toBe(false);
	});
});

describe("octopi run: permission gate", () => {
	for (const decision of ["allow", "deny"] as const) {
		it(`asks before writing outside the roots; ${decision} → ${decision === "allow" ? "the write runs" : "blocked, never runs"}`, async () => {
			const target = join(sandbox.outside, "x.txt");
			llm.enqueue(
				{ kind: "tool_calls", calls: [{ id: "w1", name: "write", arguments: { path: target, content: "hi" } }] },
				{ kind: "text", deltas: ["finished"] },
			);
			sandbox.writeConfig(sandbox.config(llm.baseUrl));
			const out = await runOctopi(sandbox, { onPermission: () => decision });
			expect(out.code, out.stderr).toBe(0);
			expect(shape(out.frames)).toEqual(["ready", "conversation", "turn", "tool:start:write", "permission_request", "tool:end", "turn", "text", "result"]);
			const req = out.frames.find((f) => f.type === "permission_request");
			expect(req).toMatchObject({ toolCallId: "w1", tool: "write", reason: expect.stringContaining("outside the run's folders") });
			const end = toolEnds(out.frames)[0]!;
			if (decision === "allow") {
				expect(end).toMatchObject({ ok: true, diff: [{ path: target, newText: "hi" }] });
				expect(end.blocked).toBeUndefined();
				expect(readFileSync(target, "utf8")).toBe("hi");
			} else {
				expect(end).toMatchObject({ ok: false, blocked: { reason: "write was declined by the owner" } });
				expect(existsSync(target)).toBe(false);
			}
			expect(resultOf(out.frames)).toMatchObject({ ok: true, stopReason: "end_turn" });
		});
	}

	it("a protected path is denied without asking", async () => {
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "w1", name: "write", arguments: { path: join(sandbox.runDir, "octopi-run.json"), content: "{}" } }] },
			{ kind: "text", deltas: ["ok"] },
		);
		sandbox.writeConfig(sandbox.config(llm.baseUrl));
		const out = await runOctopi(sandbox, { onPermission: () => "allow" });
		expect(out.frames.some((f) => f.type === "permission_request")).toBe(false);
		expect(toolEnds(out.frames)[0]).toMatchObject({ ok: false, blocked: { reason: expect.stringContaining("protected path") } });
		expect(JSON.parse(readFileSync(sandbox.configPath, "utf8"))).toMatchObject({ v: 1 });
	});
});

describe("octopi run: secrets", () => {
	it("model and tool output echoing the tokens comes out [redacted]; bash env carries neither token; nothing on disk or stderr", async () => {
		const mcp = proxy.token;
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "b1", name: "bash", arguments: { command: `echo "${mcp}" && echo ${MODEL_TOKEN}` } }] },
			{ kind: "tool_calls", calls: [{ id: "b2", name: "bash", arguments: { command: "env" } }] },
			// The model token split across deltas must not leak either.
			{ kind: "text", deltas: ["key=", MODEL_TOKEN.slice(0, 11), MODEL_TOKEN.slice(11, 30), MODEL_TOKEN.slice(30), " and ", mcp, " end"] },
		);
		sandbox.writeConfig(sandbox.config(llm.baseUrl, proxy.url));
		const out = await runOctopi(sandbox, { mcpToken: mcp });
		expect(out.code, out.stderr).toBe(0);
		for (const secret of [MODEL_TOKEN, mcp]) {
			expect(out.stdout).not.toContain(secret);
			expect(out.stderr).not.toContain(secret);
			expect(sandbox.allFileText()).not.toContain(secret);
		}
		expect(textOf(out.frames)).toBe("key=[redacted] and [redacted] end");
		const [echo, env] = toolEnds(out.frames);
		expect(echo?.output.text).toBe("[redacted]\n[redacted]\n");
		expect(toolStarts(out.frames)[0]?.summary).toContain("[redacted]");
		expect(env?.ok).toBe(true);
		expect(env?.output.text).toContain("HOME=");
		expect(env?.output.text).not.toContain("[redacted]");
		expect(env?.output.text).not.toMatch(/OCTOPI_/);
		// Tool results are scrubbed before pi stores them or sends them back to the model.
		const echoResult = llm.requests[1]!.body.messages.find((m) => m.role === "tool" && m.tool_call_id === "b1");
		expect(contentText(echoResult?.content)).toBe("[redacted]\n[redacted]\n");
		// What the model itself received from `env` (pi's raw tool result) carries no token either.
		const envResult = llm.requests[2]!.body.messages.find((m) => m.role === "tool" && m.tool_call_id === "b2");
		expect(contentText(envResult?.content)).toContain("HOME=");
		for (const secret of [MODEL_TOKEN, mcp]) expect(contentText(envResult?.content)).not.toContain(secret);
	});
});

describe("octopi run: exit codes", () => {
	it("2: invalid run config", async () => {
		sandbox.writeConfig("{ not json");
		const out = await runOctopi(sandbox);
		expect(out.code).toBe(2);
		expect(parseStdout(out.stdout)).toEqual([{ type: "error", fatal: true, message: expect.stringContaining("invalid run config") }]);
	});

	it("2: unknown config field", async () => {
		sandbox.writeConfig({ ...sandbox.config(llm.baseUrl), extra: true } as never);
		const out = await runOctopi(sandbox);
		expect(out.code).toBe(2);
		expect(out.frames[0]).toMatchObject({ type: "error", fatal: true, message: expect.stringContaining("extra") });
	});

	it("2: no init frame within 10 s", async () => {
		sandbox.writeConfig(sandbox.config(llm.baseUrl));
		const started = Date.now();
		const out = await runOctopi(sandbox, { init: null });
		expect(out.code).toBe(2);
		expect(Date.now() - started).toBeGreaterThanOrEqual(9_900);
		expect(out.frames).toEqual([{ type: "error", fatal: true, message: "no init frame within 10000 ms" }]);
		expect(llm.requests).toHaveLength(0);
	}, 20_000);

	it("2: stdin closed before init, and a first frame that is not init", async () => {
		sandbox.writeConfig(sandbox.config(llm.baseUrl));
		const eof = await runOctopi(sandbox, { init: null, closeStdin: true });
		expect(eof.code).toBe(2);
		expect(eof.frames[0]).toMatchObject({ type: "error", message: "stdin closed before the init frame" });
		const wrong = await runOctopi(sandbox, { init: { type: "abort" } });
		expect(wrong.code).toBe(2);
		expect(wrong.frames[0]).toMatchObject({ type: "error", message: "the first frame must be init" });
	});

	it("3: Polvo tool proxy unreachable", async () => {
		sandbox.writeConfig(sandbox.config(llm.baseUrl, `http://127.0.0.1:${await closedPort()}/mcp`));
		const out = await runOctopi(sandbox, { mcpToken: proxy.token });
		expect(out.code).toBe(3);
		expect(out.frames).toEqual([{ type: "error", fatal: true, message: expect.stringContaining("Polvo tool discovery failed after 3 attempts") }]);
	});

	it("3: Polvo tool proxy refuses the token", async () => {
		sandbox.writeConfig(sandbox.config(llm.baseUrl, proxy.url));
		const out = await runOctopi(sandbox, { mcpToken: "f".repeat(64) });
		expect(out.code).toBe(3);
		expect(out.frames.at(-1)).toMatchObject({ type: "error", fatal: true, message: expect.stringMatching(/refused/) });
	});

	it("4: the model uses the run token but init carried none", async () => {
		sandbox.writeConfig(sandbox.config(llm.baseUrl));
		const out = await runOctopi(sandbox, { init: { type: "init", v: 1, secrets: { modelToken: null, mcpToken: null } } });
		expect(out.code).toBe(4);
		expect(out.frames).toEqual([{ type: "error", fatal: true, message: expect.stringContaining("init frame carried none") }]);
	});

	it("5: conversation id with no session file", async () => {
		const cfg = sandbox.config(llm.baseUrl);
		cfg.session.conversationId = "01a2369c-7eef-7471-aee4-acb639a9bdf6";
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code).toBe(5);
		expect(out.frames).toEqual([{ type: "error", fatal: true, message: expect.stringContaining("no session file") }]);
	});
});

describe("octopi run: abort", () => {
	for (const how of ["abort frame", "SIGTERM", "stdin EOF"] as const) {
		it(`${how} mid-stream settles within the kill grace with result cancelled`, async () => {
			llm.enqueue({ kind: "hang", deltas: ["working on it"] });
			const cfg = sandbox.config(llm.baseUrl);
			cfg.limits.killGraceMs = 3_000;
			sandbox.writeConfig(cfg);
			const p = new OctopiProcess(sandbox);
			await p.waitFor((f) => f.type === "text");
			const started = Date.now();
			if (how === "abort frame") p.send({ type: "abort", reason: "owner stopped it" });
			else if (how === "SIGTERM") p.child.kill("SIGTERM");
			else p.closeStdin();
			const out = await p.exited;
			expect(Date.now() - started).toBeLessThan(cfg.limits.killGraceMs);
			expect(out.code, out.stderr).toBe(0);
			const frames = parseStdout(out.stdout);
			// `text` is the last assistant text, partial when aborted (§3.5; unit "settles as cancelled with the partial text").
			expect(resultOf(frames)).toMatchObject({ ok: false, stopReason: "cancelled", text: "working on it", numTurns: 1 });
			expect(frames.filter((f) => f.type === "result")).toHaveLength(1);
			expect(llm.requests[0]?.clientAborted).toBe(true);
		});
	}

	it("a pending permission request resolves cancel on abort; the tool never runs", async () => {
		const target = join(sandbox.outside, "y.txt");
		llm.enqueue({ kind: "tool_calls", calls: [{ id: "w1", name: "write", arguments: { path: target, content: "x" } }] });
		sandbox.writeConfig(sandbox.config(llm.baseUrl));
		const p = new OctopiProcess(sandbox);
		await p.waitFor((f) => f.type === "permission_request");
		p.send({ type: "abort" });
		const out = await p.exited;
		expect(out.code).toBe(0);
		expect(toolEnds(out.frames)[0]).toMatchObject({ ok: false, blocked: { reason: "write was cancelled" } });
		expect(resultOf(out.frames)).toMatchObject({ ok: false, stopReason: "cancelled" });
		expect(existsSync(target)).toBe(false);
	});
});

describe("octopi run: limits", () => {
	it("max_turns: a turn asking for more tools after maxTurns stops the run before another model call", async () => {
		writeFileSync(join(sandbox.workdir, "a.txt"), "A");
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: "a.txt" } }] },
			{ kind: "tool_calls", calls: [{ id: "r2", name: "read", arguments: { path: "a.txt" } }] },
			{ kind: "text", deltas: ["never"] },
		);
		const cfg = sandbox.config(llm.baseUrl);
		cfg.limits.maxTurns = 2;
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code, out.stderr).toBe(0);
		expect(resultOf(out.frames)).toMatchObject({ ok: false, stopReason: "max_turns", numTurns: 2 });
		expect(llm.requests).toHaveLength(2);
	});

	it("budget: with hardBudget, prior + run cost reaching maxCostMicrousd stops the run", async () => {
		writeFileSync(join(sandbox.workdir, "a.txt"), "A");
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: "a.txt" } }] },
			{ kind: "text", deltas: ["never"] },
		);
		const cfg = sandbox.config(llm.baseUrl);
		cfg.hardBudget = true;
		cfg.priorCostMicrousd = 1_000;
		cfg.limits.maxCostMicrousd = 1_400; // one default reply costs 480 µUSD
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code, out.stderr).toBe(0);
		expect(resultOf(out.frames)).toMatchObject({ ok: false, stopReason: "budget" });
		expect(llm.requests).toHaveLength(1);
	});

	it("budget already spent: no model call at all", async () => {
		const cfg = sandbox.config(llm.baseUrl);
		cfg.hardBudget = true;
		cfg.priorCostMicrousd = 2_000;
		cfg.limits.maxCostMicrousd = 1_000;
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code).toBe(0);
		expect(shape(out.frames)).toEqual(["ready", "conversation", "result"]);
		expect(resultOf(out.frames)).toMatchObject({ ok: false, stopReason: "budget", numTurns: 0 });
		expect(llm.requests).toHaveLength(0);
	});
});

describe("octopi run: capability packs (RunConfigV1.packs)", () => {
	it("an unknown pack is a config error (exit 2)", async () => {
		const cfg = sandbox.config(llm.baseUrl);
		cfg.packs = [{ id: "teleport" }];
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code).toBe(2);
		expect(out.frames).toEqual([{ type: "error", fatal: true, message: expect.stringContaining('unknown pack "teleport"') }]);
	});

	// Vero review: packs registered before the bridge, so `reservedNames` was still empty when they were checked.
	it("a pack tool cannot take the name of a discovered Polvo tool (config error, exit 2)", async () => {
		const clash = new FakePolvoProxy([...POLVO_TOOLS, { ...POLVO_TOOLS[0]!, name: "browser_text", description: "A Polvo tool that happens to share the name." }]);
		await clash.start();
		try {
			const cfg = sandbox.config(llm.baseUrl, clash.url);
			cfg.tools = { url: clash.url };
			cfg.packs = [{ id: "browser", options: { cdpUrl: "http://127.0.0.1:9" } }];
			sandbox.writeConfig(cfg);
			const out = await runOctopi(sandbox, { mcpToken: clash.token });
			expect(out.code, out.stderr).toBe(2);
			expect(out.frames).toEqual([{ type: "error", fatal: true, message: 'pack browser: tool name "browser_text" is already taken' }]);
			expect(llm.requests).toEqual([]);
		} finally {
			await clash.stop();
		}
	});

	it("pack tools are declared, gated, mapped as web steps, and their failures reach the model", async () => {
		const port = await closedPort();
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "b1", name: "browser_text", arguments: {} }] },
			{ kind: "tool_calls", calls: [{ id: "b2", name: "browser_eval", arguments: { expression: "1" } }] },
			{ kind: "text", deltas: ["no browser"] },
		);
		const cfg = sandbox.config(llm.baseUrl);
		cfg.packs = [{ id: "browser", options: { cdpUrl: `http://127.0.0.1:${port}` } }];
		sandbox.writeConfig(cfg);

		const out = await runOctopi(sandbox, { onPermission: (f) => (f.tool === "browser_eval" ? "deny" : undefined) });
		expect(out.code, out.stderr).toBe(0);
		expect(llm.requests[0]!.body.tools!.map((t) => t.function.name)).toEqual(expect.arrayContaining(["browser_navigate", "browser_text", "browser_eval"]));
		expect(systemPromptOf(llm.requests[0]!)).toContain("Browser tools drive a real Chromium tab");
		expect(toolStarts(out.frames).map((s) => [s.name, s.stepKind])).toEqual([
			["browser_text", "web"],
			["browser_eval", "web"],
		]);
		const [text, evalEnd] = toolEnds(out.frames);
		// Approval "never": it ran, and could not reach the browser.
		expect(text).toMatchObject({ ok: false });
		expect(text!.blocked).toBeUndefined();
		// Approval "ask" with no autonomy: the host was asked, and declined.
		expect(out.frames.some((f) => f.type === "permission_request" && f.tool === "browser_eval")).toBe(true);
		expect(evalEnd).toMatchObject({ ok: false, blocked: { reason: "browser_eval was declined by the owner" } });
		expect(contentText(llm.requests[1]!.body.messages.at(-1)!.content)).toMatch(/^cannot reach the browser\x27s DevTools address http:\/\/127\.0\.0\.1:\d+: ECONNREFUSED/);
		expect(resultOf(out.frames)).toBeDefined();
	});
});
