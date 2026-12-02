/**
 * Assumption 3: sessions persist under an isolated `--session-dir`, can be
 * resumed and forked, and the system prompt stays byte-identical across runs
 * (prompt cache) while per-run context rides in the user prompt.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contentText, systemPromptOf } from "../spike/fake-llm.ts";
import type { PiRpc } from "../spike/rpc-harness.ts";
import { useSpikeEnv } from "./helpers.ts";

const env = useSpikeEnv();

const INSTRUCTIONS = "You are octopi, Polvo's coding agent. These instructions never change within a conversation.";
const SYSTEM_ARGS = ["--system-prompt", INSTRUCTIONS];

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function sessionFileOf(pi: PiRpc): Promise<string> {
	const state = await pi.send({ type: "get_state" });
	return (state.data as { sessionFile: string }).sessionFile;
}

function sessionHeader(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8").split("\n")[0] ?? "{}") as Record<string, unknown>;
}

describe("assumption 3: session persistence, resume, fork, prompt-cache stability", () => {
	it("resumes a saved session with a byte-identical system prompt and per-run context in the user turn", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["first answer"] }, { kind: "text", deltas: ["second answer"] });

		const run1 = env.pi(SYSTEM_ARGS);
		await run1.promptAndSettle("<context>run 1: branch main</context>\n\nFirst task");
		const file = await sessionFileOf(run1);
		await run1.close();

		// Stored only in the isolated session dir; nothing written under HOME.
		expect(file.startsWith(env.sandbox.sessionDir)).toBe(true);
		expect(readdirSync(env.sandbox.sessionDir)).toHaveLength(1);
		expect(existsSync(join(env.sandbox.home, ".pi"))).toBe(false);
		expect(sessionHeader(file)).toMatchObject({ type: "session", version: 3, cwd: env.sandbox.workdir });

		const run2 = env.pi([...SYSTEM_ARGS, "--session", file]);
		await run2.promptAndSettle("<context>run 2: branch fix</context>\n\nSecond task");
		expect(await sessionFileOf(run2)).toBe(file);

		const [req1, req2] = env.llm.requests;
		if (!req1 || !req2) throw new Error("expected two provider requests");
		// Prompt-cache stability: the system message is byte-identical across runs...
		expect(JSON.stringify(req2.body.messages[0])).toBe(JSON.stringify(req1.body.messages[0]));
		expect(systemPromptOf(req1)).toBe(`${INSTRUCTIONS}\n\n<cwd>\n${env.sandbox.workdir}\n</cwd>`);
		// ...and the whole run-1 transcript is an exact prefix of the run-2 request.
		expect(req2.body.messages.slice(0, 2)).toEqual(req1.body.messages);
		expect(req2.body.messages.slice(2).map((m) => [m.role, contentText(m.content)])).toEqual([
			["assistant", "first answer"],
			["user", "<context>run 2: branch fix</context>\n\nSecond task"],
		]);
		expect(systemPromptOf(req2)).not.toContain("<context>");
	});

	it("persists changed instructions as a system patch folded into the leading system message", async () => {
		const run1 = env.pi(SYSTEM_ARGS);
		const first = await run1.promptAndSettle("one");
		// The system message is emitted (and persisted) once per session, on the first prompt.
		expect(first.filter((r) => r.type === "message_start").map((r) => (r.message as { role: string }).role)).toEqual([
			"system",
			"user",
			"assistant",
		]);
		const file = await sessionFileOf(run1);
		await run1.close();

		const run2 = env.pi([...SYSTEM_ARGS, "--append-system-prompt", "Run-specific addendum.", "--session", file]);
		const second = await run2.promptAndSettle("two");
		const patch = second.find((r) => r.type === "message_start" && (r.message as { role: string }).role === "system");
		expect((patch?.message as { sections: unknown }).sections).toEqual({
			addendum: "<addendum>\nRun-specific addendum.\n</addendum>",
		});

		const [req1, req2] = env.llm.requests;
		if (!req1 || !req2) throw new Error("expected two provider requests");
		// Still one system message on the wire, but its bytes changed: the whole prefix cache is lost.
		expect(req2.body.messages.filter((m) => m.role === "system")).toHaveLength(1);
		expect(systemPromptOf(req2)).toBe(`${systemPromptOf(req1)}\n\n<addendum>\nRun-specific addendum.\n</addendum>`);
	});

	it("bakes the working directory into the system prompt (cache key includes cwd)", async () => {
		const elsewhere = join(env.sandbox.root, "work-elsewhere");
		mkdirSync(elsewhere);
		const a = env.pi(SYSTEM_ARGS);
		await a.promptAndSettle("x");
		const b = env.pi(SYSTEM_ARGS, { cwd: elsewhere });
		await b.promptAndSettle("x");
		const [ra, rb] = env.llm.requests;
		if (!ra || !rb) throw new Error("expected two provider requests");
		expect(systemPromptOf(ra)).not.toBe(systemPromptOf(rb));
		expect(systemPromptOf(rb)).toContain(`<cwd>\n${elsewhere}\n</cwd>`);
	});

	it("scopes --session-id to the cwd: a different workdir silently starts a new session with the same id", async () => {
		const first = env.pi(["--session-id", "conv-1"]);
		await first.promptAndSettle("one");
		await first.close();

		const same = env.pi(["--session-id", "conv-1"]);
		await same.promptAndSettle("two");
		expect((await same.send({ type: "get_state" })).data).toMatchObject({ sessionId: "conv-1", messageCount: 5 });
		await same.close();

		const elsewhere = join(env.sandbox.root, "work-elsewhere");
		mkdirSync(elsewhere);
		const other = env.pi(["--session-id", "conv-1"], { cwd: elsewhere });
		await other.promptAndSettle("three");
		expect((await other.send({ type: "get_state" })).data).toMatchObject({ sessionId: "conv-1", messageCount: 3 });
		expect(other.stderr).toContain("No project session found with id 'conv-1'; creating a new session with that id.");
		expect(readdirSync(env.sandbox.sessionDir).filter((f) => f.endsWith("_conv-1.jsonl"))).toHaveLength(2);
	});

	it("forks with --fork into a new file, leaving the original byte-identical", async () => {
		const origin = env.pi();
		await origin.promptAndSettle("first");
		await origin.promptAndSettle("second");
		const originalFile = await sessionFileOf(origin);
		await origin.close();
		const before = sha(originalFile);

		env.llm.enqueue({ kind: "text", deltas: ["forked reply"] });
		const fork = env.pi(["--fork", originalFile]);
		await fork.promptAndSettle("in the fork");
		const forkFile = await sessionFileOf(fork);
		await fork.close();

		expect(forkFile).not.toBe(originalFile);
		expect(sha(originalFile)).toBe(before);
		expect(sessionHeader(forkFile)).toMatchObject({ type: "session", version: 3, parentSession: originalFile });
		// The fork continues the full original history.
		const last = env.llm.requests.at(-1);
		expect(last?.body.messages.map((m) => [m.role, contentText(m.content)])).toEqual([
			["system", expect.any(String)],
			["user", "first"],
			["assistant", "ok"],
			["user", "second"],
			["assistant", "ok"],
			["user", "in the fork"],
		]);
	});

	it("RPC fork(entryId) branches to just before that user message, in a new session file", async () => {
		const pi = env.pi();
		await pi.promptAndSettle("first");
		await pi.promptAndSettle("second");
		const originalFile = await sessionFileOf(pi);

		const forkable = await pi.send({ type: "get_fork_messages" });
		const messages = (forkable.data as { messages: Array<{ entryId: string; text: string }> }).messages;
		expect(messages.map((m) => m.text)).toEqual(["first", "second"]);
		const second = messages[1];
		if (!second) throw new Error("expected a second forkable message");

		const forked = await pi.send({ type: "fork", entryId: second.entryId });
		expect(forked).toMatchObject({ success: true, data: { text: "second", cancelled: false } });
		const forkFile = await sessionFileOf(pi);
		expect(forkFile).not.toBe(originalFile);
		expect(existsSync(originalFile)).toBe(true);

		await pi.promptAndSettle("second, rephrased");
		const last = env.llm.requests.at(-1);
		expect(last?.body.messages.map((m) => [m.role, contentText(m.content)])).toEqual([
			["system", expect.any(String)],
			["user", "first"],
			["assistant", "ok"],
			["user", "second, rephrased"],
		]);
	});
});
