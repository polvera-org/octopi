/**
 * Standalone use: `octopi exec` and `octopi tui` spawned from `dist/cli.js`
 * against the fake OpenAI-compatible model, with a scratch HOME and agent dir.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { OutboundFrame } from "../../src/protocol/types.ts";
import { type ChatMessage, contentText, FakeLlmServer } from "../support/fake-llm.ts";
import { CLI } from "../support/octopi-run.ts";

let llm: FakeLlmServer;
let root: string;
let home: string;
let agentDir: string;
let work: string;
let specPath: string;

beforeAll(async () => {
	llm = new FakeLlmServer();
	await llm.start();
});
afterAll(() => llm.stop());

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "octopi-exec-test-")));
	home = join(root, "home");
	agentDir = join(root, "agent");
	work = join(root, "work");
	for (const d of [home, work]) mkdirSync(d, { recursive: true });
	specPath = join(root, "model.json");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

afterEach(() => {
	llm.requests.length = 0;
});

function writeSpec(): void {
	writeFileSync(
		specPath,
		JSON.stringify({
			provider: "local",
			id: "fake-model",
			api: "openai-completions",
			baseUrl: llm.baseUrl,
			auth: { kind: "none" },
			contextWindow: 100_000,
			maxTokens: 4_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			input: ["text"],
			reasoning: false,
		}),
	);
}

interface Done {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Runs the CLI in `work` with a scratch HOME, no inherited API keys, and stdin closed (no terminal). */
function octopi(args: string[], env: Record<string, string> = {}): Promise<Done> {
	writeSpec();
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CLI, ...args], {
			cwd: work,
			env: { HOME: home, PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
		child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
		child.stdin.end();
		const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
		child.on("error", reject);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

const exec = (prompt: string, ...flags: string[]) => octopi(["exec", prompt, "--model-config", specPath, "--agent-dir", agentDir, ...flags]);

function frames(stdout: string): OutboundFrame[] {
	return stdout
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as OutboundFrame);
}

function toolEnds(fs: OutboundFrame[]) {
	return fs.filter((f): f is Extract<OutboundFrame, { type: "tool"; phase: "end" }> => f.type === "tool" && f.phase === "end");
}

const toolResultTexts = (messages: ChatMessage[]) => messages.filter((m) => m.role === "tool").map((m) => contentText(m.content));

describe("octopi exec", () => {
	it("prints the answer alone on stdout and a summary on stderr", async () => {
		llm.enqueue({ kind: "text", deltas: ["Hello ", "from octopi."] });
		const r = await exec("hello", "--no-packs");
		expect(r.code, r.stderr).toBe(0);
		expect(r.stdout).toBe("Hello from octopi.\n");
		expect(r.stderr).toMatch(/^\[done · 1 turn · session [0-9a-f-]{36}\]\n$/);
		expect(contentText(llm.requests[0]!.body.messages.at(-1)!.content)).toBe("hello");
		// Nothing outside the agent dir (and the run's own temp dir, which is gone).
		expect(readdirSync(home)).toEqual([]);
		expect(readdirSync(join(agentDir, "exec-sessions")).filter((n) => n.endsWith(".jsonl")).length).toBeGreaterThan(0);
	});

	it("--events jsonl prints octopi/1 frames: ready first, one result last", async () => {
		llm.enqueue({ kind: "text", deltas: ["ok"] });
		const r = await exec("hello", "--events", "jsonl", "--no-packs");
		expect(r.code, r.stderr).toBe(0);
		const fs = frames(r.stdout);
		expect(fs[0]).toMatchObject({ type: "ready", v: 1, protocol: 1 });
		expect(fs.filter((f) => f.type === "result")).toHaveLength(1);
		expect(fs.at(-1)).toMatchObject({ type: "result", ok: true, text: "ok", stopReason: "end_turn" });
		expect(fs.some((f) => f.type === "conversation")).toBe(true);
	});

	it("--continue resumes the latest conversation of this folder", async () => {
		llm.enqueue({ kind: "text", deltas: ["first answer"] });
		const first = await exec("remember 42", "--events", "jsonl", "--no-packs");
		const id = (frames(first.stdout).find((f) => f.type === "conversation") as { id: string }).id;
		llm.requests.length = 0;
		llm.enqueue({ kind: "text", deltas: ["second answer"] });
		const second = await exec("what did I say?", "--continue", "--events", "jsonl", "--no-packs");
		expect(second.code, second.stderr).toBe(0);
		expect((frames(second.stdout).find((f) => f.type === "conversation") as { id: string }).id).toBe(id);
		const texts = llm.requests[0]!.body.messages.map((m) => contentText(m.content));
		expect(texts).toContain("remember 42");
		expect(texts).toContain("first answer");
	});

	it("--read-only: the gate blocks commands and edits", async () => {
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "bash", arguments: { command: "touch made.txt" } }, { id: "c2", name: "write", arguments: { path: "x.txt", content: "x" } }] },
			{ kind: "text", deltas: ["could not"] },
		);
		const r = await exec("make a file", "--read-only", "--no-packs");
		expect(r.code, r.stderr).toBe(0);
		expect(r.stderr).toContain("→ bash touch made.txt\n  ✗ blocked: read-only run: bash is not allowed");
		expect(r.stderr).toContain("✗ blocked: read-only run: write is not allowed");
		expect(readdirSync(work)).toEqual([]);
	});

	it("--pack desktop declares only the desktop tools", async () => {
		llm.enqueue({ kind: "text", deltas: ["ok"] });
		const r = await exec("hi", "--pack", "desktop");
		expect(r.code, r.stderr).toBe(0);
		const names = llm.requests[0]!.body.tools!.map((t) => t.function.name);
		expect(names.filter((n) => n.startsWith("desktop_")).sort()).toEqual([
			"desktop_applescript",
			"desktop_clipboard_read",
			"desktop_clipboard_write",
			"desktop_list_apps",
			"desktop_open_app",
			"desktop_screenshot",
		]);
		expect(names.some((n) => n.startsWith("browser_"))).toBe(false);
	});

	it.skipIf(process.platform === "darwin")("pack tools run through the gate: approval denied without a terminal, allowed with --autonomy", async () => {
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "desktop_screenshot", arguments: {} }, { id: "c2", name: "desktop_list_apps", arguments: {} }] },
			{ kind: "text", deltas: ["done"] },
		);
		const manual = await exec("look", "--pack", "desktop", "--events", "jsonl");
		const ends = toolEnds(frames(manual.stdout));
		expect(ends[0]).toMatchObject({ ok: false, blocked: { reason: expect.stringContaining("there is no terminal to approve it") } });
		// Approval "never": it runs, and off macOS reports why it cannot work.
		expect(ends[1]).toMatchObject({ ok: false, output: { text: "desktop pack requires macOS" } });
		expect(ends[1]!.blocked).toBeUndefined();

		llm.requests.length = 0;
		llm.enqueue({ kind: "tool_calls", calls: [{ id: "c1", name: "desktop_screenshot", arguments: {} }] }, { kind: "text", deltas: ["done"] });
		const auto = await exec("look", "--pack", "desktop", "--autonomy", "--events", "jsonl");
		expect(toolEnds(frames(auto.stdout))[0]).toMatchObject({ ok: false, output: { text: "desktop pack requires macOS" } });
		expect(toolResultTexts(llm.requests[1]!.body.messages)).toEqual(["desktop pack requires macOS"]);
	});

	it("--no-network denies browser tools", async () => {
		llm.enqueue({ kind: "tool_calls", calls: [{ id: "c1", name: "browser_navigate", arguments: { url: "https://example.test" } }] }, { kind: "text", deltas: ["no"] });
		const r = await exec("browse", "--pack", "browser", "--no-network", "--events", "jsonl");
		expect(toolEnds(frames(r.stdout))[0]).toMatchObject({ ok: false, blocked: { reason: "network is disabled for this run: browser_navigate is not allowed" } });
	});

	it("bad usage exits 2 with a message", async () => {
		const none = await octopi(["exec", "hi", "--agent-dir", agentDir]);
		expect(none.code).toBe(2);
		expect(none.stderr).toContain("no model available: set one of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY");
		const pack = await exec("hi", "--pack", "teleport");
		expect(pack.code).toBe(2);
		expect(pack.stderr).toContain('unknown pack "teleport"');
		const fork = await exec("hi", "--fork");
		expect(fork.code).toBe(2);
		expect(fork.stderr).toContain("--fork needs --session <id> or --continue");
		const help = await octopi(["exec", "--help"]);
		expect(help.code).toBe(0);
		expect(help.stdout).toContain('usage: octopi exec [options] "<prompt>"');
	});
});

describe("octopi tui", () => {
	it("--help prints octopi's TUI options without starting pi", async () => {
		const r = await octopi(["tui", "--help"]);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("usage: octopi [tui]");
		expect(r.stdout).toContain("--no-packs");
		expect(readdirSync(home)).toEqual([]);
	});

	it("runs pi in-process with the gate and packs (print/json mode), state only in the agent dir", async () => {
		const tuiAgent = join(root, "tui-agent");
		llm.enqueue(
			{
				kind: "tool_calls",
				calls: [
					{ id: "c1", name: "bash", arguments: { command: "touch made.txt" } },
					{ id: "c2", name: "browser_click", arguments: { x: 1, y: 2 } },
					{ id: "c3", name: "desktop_list_apps", arguments: {} },
				],
			},
			{ kind: "text", deltas: ["done"] },
		);
		const r = await octopi(["--model-config", specPath, "--agent-dir", tuiAgent, "--read-only", "--pack", "browser", "--offline", "--mode", "json", "-p", "go"]);
		expect(r.code, r.stderr.slice(-800)).toBe(0);
		const events = r.stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { type: string; toolName?: string; isError?: boolean; result?: { content: Array<{ text?: string }> } });
		const end = (name: string) => events.find((e) => e.type === "tool_execution_end" && e.toolName === name);
		expect(end("bash")).toMatchObject({ isError: true, result: { content: [{ text: "read-only run: bash is not allowed" }] } });
		expect(end("browser_click")?.result?.content[0]?.text).toContain("declined by the owner: there is no UI to approve it");
		// A pack that is not enabled has no tools: pi refuses the call before any handler.
		expect(end("desktop_list_apps")).toMatchObject({ isError: true, result: { content: [{ text: "Tool desktop_list_apps not found" }] } });
		expect(events.at(-1)).toEqual({ type: "agent_settled", aborted: false });
		expect(llm.requests[0]!.body.tools!.map((t) => t.function.name)).toContain("browser_navigate");
		expect(readdirSync(work)).toEqual([]);
		expect(readdirSync(home)).toEqual([]);
		expect(readdirSync(tuiAgent)).toContain("sessions");
	});

	it("rejects a bad octopi flag before starting pi", async () => {
		const r = await octopi(["tui", "--pack", "teleport"]);
		expect(r.code).toBe(2);
		expect(r.stderr).toContain('unknown pack "teleport"');
	});
});
