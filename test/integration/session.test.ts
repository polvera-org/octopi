/**
 * M2a sessions end to end (architecture §3.6): resume by `conversationId`,
 * fork, in-memory summary runs, auto-compaction, and the `probe` / `models`
 * subcommands. Each run spawns the real `node dist/cli.js`.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutboundFrame } from "../../src/protocol/types.ts";
import { contentText, FakeLlmServer, type RecordedRequest, systemPromptOf } from "../support/fake-llm.ts";
import { FakePolvoProxy } from "../support/fake-polvo-proxy.ts";
import { CLI, resultOf, RunSandbox, runOctopi, shape } from "../support/octopi-run.ts";

const run = promisify(execFile);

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

const conversationOf = (frames: OutboundFrame[]) => frames.find((f): f is Extract<OutboundFrame, { type: "conversation" }> => f.type === "conversation")?.id;
const sessionText = (name: string) => readFileSync(join(sandbox.sessionDir, name), "utf8");
const lockFiles = () => readdirSync(sandbox.sessionDir).filter((n) => n.endsWith(".lock"));

/** Run 1: read a file, then answer. Returns the conversation id. */
async function firstRun(): Promise<string> {
	writeFileSync(join(sandbox.workdir, "notes.txt"), "the bug is in parser.ts");
	llm.enqueue({ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: "notes.txt" } }] }, { kind: "text", deltas: ["first ", "answer"] });
	const cfg = sandbox.config(llm.baseUrl, proxy.url);
	cfg.prompt = { text: "find the bug", attachments: [] };
	sandbox.writeConfig(cfg);
	const out = await runOctopi(sandbox, { mcpToken: proxy.token });
	expect(out.code, out.stderr).toBe(0);
	expect(resultOf(out.frames)).toMatchObject({ ok: true, text: "first answer" });
	const id = conversationOf(out.frames);
	expect(id).toBeDefined();
	return id!;
}

/** Everything a provider prompt cache keys on, minus the messages. */
function cacheHead(req: RecordedRequest) {
	const { messages: _messages, ...rest } = req.body;
	return rest;
}

describe("resume by conversationId", () => {
	it("appends to the same session file and keeps system prompt + prior transcript an exact prefix, even from another cwd", async () => {
		const id = await firstRun();
		const [file] = sandbox.sessionFiles();
		expect(file).toMatch(new RegExp(`_${id}\\.jsonl$`));
		const before = sessionText(file!);
		const lastOfRun1 = llm.requests.at(-1)!;

		llm.enqueue({ kind: "text", deltas: ["second answer"] });
		const cfg = sandbox.config(llm.baseUrl, proxy.url);
		cfg.cwd = sandbox.workdir2;
		cfg.prompt = { text: "and now?", attachments: [] };
		cfg.session.conversationId = id;
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox, { mcpToken: proxy.token });
		expect(out.code, out.stderr).toBe(0);

		expect(conversationOf(out.frames)).toBe(id);
		expect(shape(out.frames)).toEqual(["ready", "conversation", "log:cwd_changed", "turn", "text", "result"]);
		expect(out.frames.some((f) => f.type === "log" && f.code === "prompt_drift")).toBe(false);
		expect(resultOf(out.frames)).toMatchObject({ ok: true, text: "second answer", numTurns: 1 });

		// Same file, append-only; the lock is gone.
		expect(sandbox.sessionFiles()).toEqual([file]);
		const after = sessionText(file!);
		expect(after.startsWith(before)).toBe(true);
		expect(after.length).toBeGreaterThan(before.length);
		expect(after.slice(before.length)).toContain("second answer");
		expect(lockFiles()).toEqual([]);

		// Cache prefix: same system prompt, same tools/params, and run 1's last request's messages
		// (plus its reply) are an exact prefix of run 2's messages.
		const resumed = llm.requests.at(-1)!;
		expect(systemPromptOf(resumed)).toBe(systemPromptOf(lastOfRun1));
		expect(JSON.stringify(cacheHead(resumed))).toBe(JSON.stringify(cacheHead(lastOfRun1)));
		const prior = lastOfRun1.body.messages;
		expect(JSON.stringify(resumed.body.messages.slice(0, prior.length))).toBe(JSON.stringify(prior));
		const rest = resumed.body.messages.slice(prior.length);
		expect(rest.map((m) => m.role)).toEqual(["assistant", "user"]);
		expect(contentText(rest[0]!.content)).toBe("first answer");
		expect(contentText(rest[1]!.content)).toBe("and now?");
		expect(systemPromptOf(resumed)).not.toContain(sandbox.workdir2);
	});
});

describe("fork", () => {
	it("creates a new session file with parentSession, leaves the original byte-identical, and announces the new id", async () => {
		const id = await firstRun();
		const [original] = sandbox.sessionFiles();
		const originalPath = join(sandbox.sessionDir, original!);
		const before = readFileSync(originalPath);

		llm.enqueue({ kind: "text", deltas: ["forked answer"] });
		const cfg = sandbox.config(llm.baseUrl, proxy.url);
		cfg.prompt = { text: "try another way", attachments: [] };
		cfg.session = { dir: sandbox.sessionDir, conversationId: id, fork: true };
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox, { mcpToken: proxy.token });
		expect(out.code, out.stderr).toBe(0);
		expect(resultOf(out.frames)).toMatchObject({ ok: true, text: "forked answer" });

		const forkId = conversationOf(out.frames);
		expect(forkId).toBeDefined();
		expect(forkId).not.toBe(id);
		expect(readFileSync(originalPath).equals(before)).toBe(true);

		const files = sandbox.sessionFiles();
		expect(files).toHaveLength(2);
		const forked = files.find((f) => f !== original)!;
		expect(forked).toMatch(new RegExp(`_${forkId}\\.jsonl$`));
		const header = JSON.parse(sessionText(forked).split("\n", 1)[0]!) as { type: string; id: string; parentSession?: string };
		expect(header).toMatchObject({ type: "session", id: forkId, parentSession: originalPath });
		expect(sessionText(forked)).toContain("first answer");
		expect(sessionText(forked)).toContain("forked answer");
		expect(lockFiles()).toEqual([]);

		// The fork continues the prior transcript.
		expect(llm.requests.at(-1)!.body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
	});
});

describe("purpose: summary", () => {
	it("runs in memory with zero tools and zero skills, on instructions alone", async () => {
		llm.enqueue({ kind: "text", deltas: ["a short summary"] });
		const cfg = sandbox.config(llm.baseUrl, proxy.url);
		cfg.purpose = "summary";
		cfg.instructions = "Summarize the conversation in one line.";
		cfg.prompt = { text: "transcript goes here", attachments: [] };
		cfg.skills = [{ name: "tdd", description: "Test first", body: "# TDD", files: [] }];
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox, { mcpToken: proxy.token });
		expect(out.code, out.stderr).toBe(0);
		expect(resultOf(out.frames)).toMatchObject({ ok: true, text: "a short summary", numTurns: 1 });

		expect(llm.requests).toHaveLength(1);
		const req = llm.requests[0]!;
		expect(req.body.tools ?? []).toEqual([]);
		expect(systemPromptOf(req)).toBe("Summarize the conversation in one line.");
		// No Polvo tool discovery, no skills on disk, nothing in the session dir.
		expect(proxy.requests).toEqual([]);
		expect(existsSync(join(sandbox.runDir, "skills"))).toBe(false);
		expect(readdirSync(sandbox.sessionDir)).toEqual([]);
		expect(out.frames.some((f) => f.type === "tool")).toBe(false);
	});
});

describe("auto-compaction", () => {
	it("emits a compacted frame (trigger auto, preTokens) before the result", async () => {
		const big = "lorem ipsum dolor sit amet ".repeat(150); // ~1 000 tokens per read
		writeFileSync(join(sandbox.workdir, "big.txt"), big);
		const read = (id: string) => ({ kind: "tool_calls" as const, calls: [{ id, name: "read", arguments: { path: "big.txt" } }] });
		llm.enqueue(
			{ ...read("r1"), usage: { promptTokens: 500, completionTokens: 10 } },
			{ ...read("r2"), usage: { promptTokens: 1_600, completionTokens: 10 } },
			{ kind: "text", deltas: ["done"], usage: { promptTokens: 3_500, completionTokens: 20 } },
			// pi's own summarization call.
			{ kind: "text", deltas: ["SUMMARY of the work"], usage: { promptTokens: 900, completionTokens: 30 } },
		);
		const cfg = sandbox.config(llm.baseUrl);
		// reserve = 1 000, keepRecent = 400 tokens (`compactionTokens`): 3 520 > 4 000 − 1 000.
		cfg.model.contextWindow = 4_000;
		cfg.model.maxTokens = 1_000;
		sandbox.writeConfig(cfg);
		const out = await runOctopi(sandbox);
		expect(out.code, out.stderr).toBe(0);

		expect(shape(out.frames).slice(-3)).toEqual(["text", "compacted", "result"]);
		expect(out.frames.find((f) => f.type === "compacted")).toEqual({ type: "compacted", trigger: "auto", preTokens: 3_520 });
		expect(resultOf(out.frames)).toMatchObject({ ok: true, text: "done", stopReason: "end_turn", numTurns: 3 });
		expect(llm.requests).toHaveLength(4);
		const [file] = sandbox.sessionFiles();
		expect(sessionText(file!)).toContain("SUMMARY of the work");
	});
});

describe("cli: probe and models", () => {
	const env = () => ({ HOME: sandbox.home, PATH: process.env.PATH ?? "/usr/bin:/bin" });

	it("probe --json exits 0 with versions", async () => {
		const { stdout, stderr } = await run(process.execPath, [CLI, "probe", "--json"], { env: env() });
		expect(stderr).toBe("");
		expect(stdout.endsWith("\n")).toBe(true);
		expect(JSON.parse(stdout)).toEqual({ version: "0.1.0", protocol: 1, pi: "1.7.0", node: process.versions.node });
	});

	it("models --json exits 0 with the catalog: a default that is one of its models", async () => {
		const { stdout, stderr } = await run(process.execPath, [CLI, "models", "--json"], { env: env() });
		expect(stderr).toBe("");
		const catalog = JSON.parse(stdout) as { default: string; models: Array<Record<string, unknown>> };
		expect(typeof catalog.default).toBe("string");
		expect(catalog.models.length).toBeGreaterThan(0);
		for (const m of catalog.models) {
			expect(m).toMatchObject({
				provider: expect.any(String),
				id: expect.any(String),
				api: expect.any(String),
				contextWindow: expect.any(Number),
				maxTokens: expect.any(Number),
				input: expect.any(Array),
				auth: { kind: expect.any(String) },
			});
		}
		expect(catalog.models.map((m) => `${m.provider}/${m.id}`)).toContain(catalog.default);
	});
});
