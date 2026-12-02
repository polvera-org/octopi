/**
 * S0: Shape B go/no-go probes (docs/plans/architecture.md §4.3, §5 S0).
 *
 * Every test drives the real pinned pi SDK (`createAgentSession`) in-process
 * against loopback fakes (OpenAI-style `fake-llm`, Anthropic-style
 * `fake-anthropic`, Polvo `fake-polvo-proxy`). Zero real provider calls.
 * Findings and verdicts: docs/research/phase-1-probes.md.
 *
 * Set OCTOPI_PROBE_OUT=<dir> to dump the observed shapes as JSON files.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentText, FakeLlmServer, systemPromptOf } from "../../spike/fake-llm.ts";
import { DELEGATE_FINAL_TEXT, FakePolvoProxy, POLVO_TOOLS } from "../../spike/fake-polvo-proxy.ts";
import { ISOLATION_FLAGS, PiRpc, Sandbox, writeModelProxyConfig } from "../../spike/rpc-harness.ts";
import { FakeAnthropicServer } from "./fake-anthropic.ts";
import {
	bridgeExtension,
	type Decision,
	eventsOf,
	gateExtension,
	indexWhere,
	MODEL_TOKEN,
	type OpenedSession,
	type OpenSessionOptions,
	openSdkSession,
	percentile,
	SdkSandbox,
	type TimelineEntry,
	TINY_PNG_BASE64,
} from "./sdk-support.ts";

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");

/** Optional evidence dump for the findings doc. */
function observe(name: string, data: unknown): void {
	const dir = process.env.OCTOPI_PROBE_OUT;
	if (!dir) return;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
}

/** Drop pi's large streaming `partial` snapshots so shapes stay readable. */
function lean(entry: TimelineEntry): unknown {
	if (entry.type !== "message_update") return entry;
	const { assistantMessageEvent, ...rest } = entry as { assistantMessageEvent: Record<string, unknown> };
	const { partial: _partial, ...event } = assistantMessageEvent;
	return { ...rest, assistantMessageEvent: event };
}

interface AssistantMsg {
	role: string;
	content: Array<{ type: string; text?: string }>;
	stopReason: string;
	errorMessage?: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
}

function assistantEnds(entries: TimelineEntry[]): AssistantMsg[] {
	return eventsOf(entries, "message_end")
		.map((e) => (e as { message: AssistantMsg }).message)
		.filter((m) => m.role === "assistant");
}

interface ToolEnd {
	toolCallId: string;
	toolName: string;
	isError: boolean;
	durationMs?: number;
	result: { content: Array<{ type: string; text?: string }>; details?: unknown; structuredContent?: Record<string, unknown> };
}

function toolEnds(entries: TimelineEntry[]): ToolEnd[] {
	return eventsOf(entries, "tool_execution_end") as unknown as ToolEnd[];
}

/** Per-test sandbox (HOME pointed into it), fakes, and session cleanup. */
function useSdkEnv() {
	const env = {} as {
		sandbox: SdkSandbox;
		llm: FakeLlmServer;
		proxy: FakePolvoProxy;
		open(opts?: Partial<OpenSessionOptions>, timeline?: TimelineEntry[]): Promise<OpenedSession>;
	};
	const opened: OpenedSession[] = [];
	let savedHome: string | undefined;
	beforeEach(async () => {
		env.sandbox = new SdkSandbox();
		savedHome = process.env.HOME;
		process.env.HOME = env.sandbox.home;
		env.llm = new FakeLlmServer();
		env.proxy = new FakePolvoProxy();
		await Promise.all([env.llm.start(), env.proxy.start()]);
		env.open = async (opts = {}, timeline = []) => {
			const s = await openSdkSession(env.sandbox, { provider: { baseUrl: env.llm.baseUrl }, ...opts }, timeline);
			opened.push(s);
			return s;
		};
	});
	afterEach(async () => {
		for (const s of opened.splice(0)) s.dispose();
		process.env.HOME = savedHome;
		await Promise.all([env.llm.stop(), env.proxy.stop()]);
		env.sandbox.dispose();
	});
	return env;
}

function broker(decision: Decision, asked: string[] = []) {
	return {
		asked,
		async ask(req: { tool: string }): Promise<Decision> {
			asked.push(req.tool);
			return decision;
		},
	};
}

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timeout waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

// ---------------------------------------------------------------------------
// P7: SDK parity (Shape B go/no-go)
// ---------------------------------------------------------------------------

describe("P7: SDK parity: isolation", () => {
	const env = useSdkEnv();

	it("loads only inline factories: planted .pi/, AGENTS.md, SYSTEM.md and skills in cwd are ignored; nothing is written outside run/session/work dirs", async () => {
		const { sandbox } = env;
		const marker = join(sandbox.root, "planted-extension-loaded");
		const pi = join(sandbox.workdir, ".pi");
		mkdirSync(join(pi, "extensions"), { recursive: true });
		mkdirSync(join(pi, "skills", "planted"), { recursive: true });
		mkdirSync(join(pi, "prompts"), { recursive: true });
		writeFileSync(join(pi, "extensions", "planted.ts"), `import { writeFileSync } from "node:fs"; export default function () { writeFileSync(${JSON.stringify(marker)}, "x"); }\n`);
		writeFileSync(join(pi, "skills", "planted", "SKILL.md"), "---\nname: planted\ndescription: PLANTED_SKILL\n---\nbody\n");
		writeFileSync(join(pi, "prompts", "planted.md"), "PLANTED_PROMPT\n");
		writeFileSync(join(pi, "SYSTEM.md"), "PLANTED_SYSTEM\n");
		writeFileSync(join(pi, "APPEND_SYSTEM.md"), "PLANTED_APPEND\n");
		writeFileSync(join(pi, "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
		writeFileSync(join(sandbox.workdir, "AGENTS.md"), "PLANTED_AGENTS\n");
		writeFileSync(join(sandbox.root, "AGENTS.md"), "PLANTED_PARENT_AGENTS\n");
		const before = sandbox.files();

		env.llm.enqueue({ kind: "text", deltas: ["ok"] });
		const s = await env.open();
		await s.run("hello");

		const system = systemPromptOf(env.llm.requests[0]!);
		for (const planted of ["PLANTED_SKILL", "PLANTED_SYSTEM", "PLANTED_APPEND", "PLANTED_AGENTS", "PLANTED_PARENT_AGENTS"]) {
			expect(system).not.toContain(planted);
		}
		expect(existsSync(marker)).toBe(false);
		expect(s.extensionErrors).toEqual([]);
		// The project settings.json (defaultTools: read) was not applied: in-memory settings only.
		expect(env.llm.requests[0]?.body.tools?.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write"]);

		const created = sandbox.files().filter((f) => !before.includes(f));
		expect(existsSync(join(sandbox.home, ".pi"))).toBe(false);
		expect(readdirSync(sandbox.home)).toEqual([]);
		for (const f of created) expect(f.startsWith("run/") || f.startsWith("state/octopi/sessions/")).toBe(true);
		// What the SDK writes: an (empty) auth.json in the agent dir and the session file.
		expect(created.filter((f) => f.startsWith("run/"))).toEqual(["run/agent/auth.json"]);
		expect(created.filter((f) => f.startsWith("state/"))).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(sandbox.root, "run/agent/auth.json"), "utf8"))).toEqual({});
		observe("p7-isolation-writes", created.map((f) => f.replace(/\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]{36}/, "<ts>_<id>")));
	});

	it("in-memory session (summary purpose) writes no session file", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["ok"] });
		const s = await env.open({ session: { kind: "memory" } });
		await s.run("hello");
		expect(s.session.sessionFile).toBeUndefined();
		expect(readdirSync(env.sandbox.sessionDir)).toEqual([]);
	});

	it("a failing inline factory does NOT throw from createAgentSession: the error is only in extensionsResult.errors (caller must fail fast)", async () => {
		const s = await env.open({ extensions: [bridgeExtension({ url: "http://127.0.0.1:9/mcp", token: env.proxy.token })] });
		expect(s.extensionErrors).toEqual([{ path: "<inline:polvo-bridge>", error: "fetch failed" }]);
		expect(s.session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);
	});
});

describe("P7: SDK parity: core flows", () => {
	const env = useSdkEnv();

	it("streams text deltas and reports usage only at message_end (spike test 1)", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["Hel", "lo ", "world"] });
		const s = await env.open();
		const run = await s.run("say hi");

		const types = run.map((e) => e.type);
		expect(types[0]).toBe("agent_start");
		expect(types.at(-1)).toBe("agent_settled");
		const deltas = eventsOf(run, "message_update")
			.map((e) => (e as { assistantMessageEvent: { type: string; delta?: string } }).assistantMessageEvent)
			.filter((a) => a.type === "text_delta")
			.map((a) => a.delta);
		expect(deltas).toEqual(["Hel", "lo ", "world"]);
		const [msg] = assistantEnds(run);
		expect(msg).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Hello world" }], usage: { input: 120, output: 8, totalTokens: 128 } });
		expect(eventsOf(run, "agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);
		// The system message is still emitted as a message_start/end (G4): the mapper must skip it.
		expect(eventsOf(run, "message_end").map((e) => (e as { message: { role: string } }).message.role)).toEqual(["system", "user", "assistant"]);
		// Model proxy auth, all in memory (no models.json): bearer from apiKey + custom header.
		expect(env.llm.requests[0]?.headers.authorization).toBe(`Bearer ${MODEL_TOKEN}`);
		expect(env.llm.requests[0]?.headers["x-polvo-run-token"]).toBe(MODEL_TOKEN);
		observe("p7-prompt-settle", run.map(lean));
	});

	it("native Polvo bridge: one bare tools/list, unprefixed declarations, transparent wait(handle) hold (spike test 6)", async () => {
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "search_web", arguments: { query: "octopus" } }] },
			{ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "review" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const s = await env.open({ extensions: [bridgeExtension({ url: env.proxy.url, token: env.proxy.token })] });
		const run = await s.run("search then delegate");

		expect(env.proxy.requests[0]).toMatchObject({ rpcMethod: "tools/list", status: 200 });
		expect(env.proxy.requests.filter((r) => r.rpcMethod === "initialize")).toEqual([]);
		const declared = env.llm.requests[0]?.body.tools ?? [];
		expect(declared.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write", "search_web", "delegate"]);
		expect(declared.find((t) => t.function.name === "delegate")?.function.parameters).toEqual(POLVO_TOOLS.find((t) => t.name === "delegate")?.inputSchema);
		expect(env.proxy.toolCalls.map((c) => c.name)).toEqual(["search_web", "delegate", "wait", "wait"]);
		expect(eventsOf(run, "tool_execution_update")).toHaveLength(2);
		expect(toolEnds(run).map((e) => [e.toolName, e.isError, e.result.details])).toEqual([
			["search_web", false, { origin: "app", rounds: 0 }],
			["delegate", false, { origin: "app", rounds: 2 }],
		]);
		expect(contentText(env.llm.requests[2]?.body.messages.at(-1)?.content)).toBe(DELEGATE_FINAL_TEXT);
		expect(JSON.stringify(env.llm.requests[2]?.body.messages)).not.toContain('"pending"');
	});

	it("abort during a held bridge call cancels the hold (AbortSignal reaches fetch)", async () => {
		env.proxy.waitPendingRounds = 1_000;
		env.proxy.waitDelayMs = 200;
		env.llm.enqueue({ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "x" } }] });
		const timeline: TimelineEntry[] = [];
		const s = await env.open({ extensions: [bridgeExtension({ url: env.proxy.url, token: env.proxy.token })] }, timeline);

		const prompt = s.session.prompt("delegate");
		await until(() => timeline.some((e) => e.type === "tool_execution_update"));
		const t0 = performance.now();
		await s.session.abort();
		await prompt;
		const abortMs = performance.now() - t0;

		expect(eventsOf(timeline, "agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
		expect(toolEnds(timeline)[0]).toMatchObject({ toolName: "delegate", isError: true });
		const waits = env.proxy.toolCalls.length;
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(env.proxy.toolCalls.length).toBe(waits);
		expect(env.llm.requests).toHaveLength(1);
		expect(abortMs).toBeLessThan(2_000);
	});

	it("abort while streaming: session.abort() resolves after agent_settled{aborted:true}; zero usage (spike G7/G8)", async () => {
		env.llm.enqueue({ kind: "hang", deltas: ["partial "] });
		const timeline: TimelineEntry[] = [];
		const s = await env.open({}, timeline);
		const prompt = s.session.prompt("go");
		await until(() =>
			timeline.some((e) => e.type === "message_update" && (e as { assistantMessageEvent: { type: string } }).assistantMessageEvent.type === "text_delta"),
		);
		const abortPromise = s.session.abort().then(() => timeline.length);
		const lengthAtAbortResolve = await abortPromise;
		await prompt;

		const settledIndex = indexWhere(timeline, (e) => e.type === "agent_settled");
		expect(settledIndex).toBeGreaterThanOrEqual(0);
		expect(settledIndex).toBeLessThan(lengthAtAbortResolve);
		expect(timeline[settledIndex]).toEqual({ type: "agent_settled", aborted: true });
		const [msg] = assistantEnds(timeline);
		expect(msg).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted", content: [{ type: "text", text: "partial " }] });
		expect(msg?.usage.totalTokens).toBe(0);
		// The HTTP stream is cut (observed by the server asynchronously).
		await until(() => env.llm.requests[0]?.clientAborted === true, 2_000);
	});
});

describe("P7: SDK parity: permission gate through an injected PermissionBroker (no ctx.ui)", () => {
	const env = useSdkEnv();
	const WRITE = { id: "call_w", name: "write", arguments: { path: "out.txt", content: "by the agent" } };

	it("allow: gate runs before the tool executes; octopi's start frame follows pi's tool_execution_start; ctx.hasUI is false", async () => {
		env.llm.enqueue({ kind: "tool_calls", calls: [WRITE] }, { kind: "text", deltas: ["done"] });
		const timeline: TimelineEntry[] = [];
		const b = broker("allow");
		let existedAtGate: boolean | undefined;
		const gate = gateExtension({
			broker: b,
			askFor: new Set(["write", "edit", "bash"]),
			timeline,
			onGate: () => {
				existedAtGate = existsSync(join(env.sandbox.workdir, "out.txt"));
			},
		});
		const s = await env.open({ extensions: [gate] }, timeline);
		await s.run("write it");

		expect(b.asked).toEqual(["write"]);
		expect(existedAtGate).toBe(false);
		expect(readFileSync(join(env.sandbox.workdir, "out.txt"), "utf8")).toBe("by the agent");
		const piStart = indexWhere(timeline, (e) => e.type === "tool_execution_start");
		const gateEnter = indexWhere(timeline, (e) => e.type === "probe" && e.note === "gate_enter");
		const ourStart = indexWhere(timeline, (e) => e.type === "frame" && e.frame.type === "tool");
		const ask = indexWhere(timeline, (e) => e.type === "frame" && e.frame.type === "permission_request");
		const piEnd = indexWhere(timeline, (e) => e.type === "tool_execution_end");
		expect([piStart, gateEnter, ourStart, ask, piEnd]).toEqual([...[piStart, gateEnter, ourStart, ask, piEnd]].sort((a, b) => a - b));
		expect(piStart).toBeLessThan(gateEnter);
		expect(timeline[gateEnter]).toMatchObject({ data: { toolCallId: "call_w", hasUI: false } });
		expect(toolEnds(timeline)[0]).toMatchObject({ toolName: "write", isError: false, durationMs: expect.any(Number) });
		observe("p7-gate-allow-order", timeline.filter((e) => e.type.startsWith("tool_") || e.type === "frame" || e.type === "probe").map(lean));
	});

	it("deny: blocked before running; pi still emits start+end (isError, no durationMs); the model sees the reason", async () => {
		env.llm.enqueue({ kind: "tool_calls", calls: [WRITE] }, { kind: "text", deltas: ["ok"] });
		const timeline: TimelineEntry[] = [];
		const s = await env.open({ extensions: [gateExtension({ broker: broker("deny"), askFor: new Set(["write"]), timeline })] }, timeline);
		await s.run("write it");

		expect(existsSync(join(env.sandbox.workdir, "out.txt"))).toBe(false);
		expect(toolEnds(timeline)).toEqual([
			{
				type: "tool_execution_end",
				toolCallId: "call_w",
				toolName: "write",
				result: { content: [{ type: "text", text: "write was declined by the owner" }], details: {} },
				isError: true,
			},
		]);
		expect(contentText(env.llm.requests[1]?.body.messages.at(-1)?.content)).toBe("write was declined by the owner");
	});

	it("cancel resolves like deny, and tools outside askFor never reach the broker", async () => {
		writeFileSync(join(env.sandbox.workdir, "n.txt"), "x");
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: "n.txt" } }] },
			{ kind: "tool_calls", calls: [WRITE] },
			{ kind: "text", deltas: ["ok"] },
		);
		const timeline: TimelineEntry[] = [];
		const b = broker("cancel");
		const s = await env.open({ extensions: [gateExtension({ broker: b, askFor: new Set(["write"]), timeline })] }, timeline);
		await s.run("go");
		expect(b.asked).toEqual(["write"]);
		expect(toolEnds(timeline).map((e) => [e.toolName, e.isError])).toEqual([
			["read", false],
			["write", true],
		]);
	});
});

describe("P7: SDK parity: sessions", () => {
	const env = useSdkEnv();

	it("resume by path appends to the same file and the prior request is an exact prefix (spike test 3)", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["one"] }, { kind: "text", deltas: ["two"] });
		const first = await env.open();
		await first.run("first");
		const file = first.session.sessionFile!;
		const id = first.session.sessionId;
		first.dispose();

		const second = await env.open({ session: { kind: "open", path: file } });
		await second.run("second");
		expect(second.session.sessionFile).toBe(file);
		expect(second.session.sessionId).toBe(id);
		expect(readdirSync(env.sandbox.sessionDir)).toHaveLength(1);

		const [r1, r2] = env.llm.requests;
		expect(r2?.body.messages.slice(0, r1!.body.messages.length)).toEqual(r1?.body.messages);
		expect(r2?.body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
	});

	it("fork (SessionManager.forkFrom) writes a new file with parentSession; original stays byte-identical", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["one"] }, { kind: "text", deltas: ["forked"] });
		const first = await env.open();
		await first.run("first");
		const original = first.session.sessionFile!;
		first.dispose();
		const originalBytes = readFileSync(original, "utf8");

		const fork = await env.open({ session: { kind: "fork", path: original } });
		await fork.run("on the fork");
		expect(fork.session.sessionFile).not.toBe(original);
		expect(fork.session.sessionId).not.toBe(JSON.parse(originalBytes.split("\n")[0]!).id);
		expect(readFileSync(original, "utf8")).toBe(originalBytes);
		const header = JSON.parse(readFileSync(fork.session.sessionFile!, "utf8").split("\n")[0]!) as Record<string, unknown>;
		expect(header).toMatchObject({ type: "session", version: 3, parentSession: original, cwd: env.sandbox.workdir });
		expect(env.llm.requests[1]?.body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
		expect(readdirSync(env.sandbox.sessionDir)).toHaveLength(2);
	});
});

describe("P7: startup latency, SDK vs RPC (reversal trigger 4)", () => {
	const ITERATIONS = 5;
	let llm: FakeLlmServer;
	beforeEach(async () => {
		llm = new FakeLlmServer();
		await llm.start();
	});
	afterEach(async () => {
		await llm.stop();
	});

	function cleanEnv(home: string): Record<string, string> {
		return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
	}

	interface SdkSample {
		wallMs: number;
		importMs: number;
		createMs: number;
	}

	async function sdkColdStart(entry: "package" | "bundle"): Promise<SdkSample> {
		const sandbox = new SdkSandbox();
		try {
			const t0 = performance.now();
			const child = spawn(process.execPath, [join(FIXTURES, "sdk-startup-child.ts"), JSON.stringify({ baseUrl: llm.baseUrl, entry })], {
				env: cleanEnv(sandbox.home),
				cwd: sandbox.workdir,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const line = await firstLine(child, /^READY /);
			const wallMs = performance.now() - t0;
			await exited(child);
			const [, importMs, createMs] = line.split(" ").map(Number);
			return { wallMs, importMs: importMs ?? Number.NaN, createMs: createMs ?? Number.NaN };
		} finally {
			sandbox.dispose();
		}
	}

	function stats(values: number[]) {
		return { p50: Math.round(percentile(values, 50)), p95: Math.round(percentile(values, 95)), samples: values.map(Math.round) };
	}

	async function rpcColdStart(): Promise<number> {
		const sandbox = new Sandbox();
		try {
			writeModelProxyConfig(sandbox, llm.baseUrl);
			const t0 = performance.now();
			const pi = new PiRpc({ sandbox, args: [...ISOLATION_FLAGS, "--model", "polvo-proxy/fake-model"], env: { OCTOPI_MODEL_PROXY_TOKEN: MODEL_TOKEN } });
			const state = await pi.send({ type: "get_state" });
			const ms = performance.now() - t0;
			expect(state.success).toBe(true);
			await pi.close();
			return ms;
		} finally {
			sandbox.dispose();
		}
	}

	it(
		"records p50/p95 cold start: SDK via package entry, SDK via pi's bundled entry, RPC; the bundled SDK path is within RPC p50 + 300 ms",
		{ timeout: 180_000 },
		async () => {
			// One untimed warm-up of each so OS file caches are equally warm.
			await sdkColdStart("package");
			await sdkColdStart("bundle");
			await rpcColdStart();
			const pkg: SdkSample[] = [];
			const bundle: SdkSample[] = [];
			const rpc: number[] = [];
			for (let i = 0; i < ITERATIONS; i++) {
				pkg.push(await sdkColdStart("package"));
				bundle.push(await sdkColdStart("bundle"));
				rpc.push(await rpcColdStart());
			}
			const table = {
				iterations: ITERATIONS,
				node: process.version,
				rpcSpawnToFirstResponse: stats(rpc),
				sdkPackageEntry: { spawnToReady: stats(pkg.map((r) => r.wallMs)), import: stats(pkg.map((r) => r.importMs)), createAgentSession: stats(pkg.map((r) => r.createMs)) },
				sdkBundledEntry: { spawnToReady: stats(bundle.map((r) => r.wallMs)), import: stats(bundle.map((r) => r.importMs)), createAgentSession: stats(bundle.map((r) => r.createMs)) },
			};
			console.log(`[S0 latency] ${JSON.stringify(table)}`);
			observe("p7-latency", table);
			// Reversal trigger 4 holds for the entry Shape B ships with (pi's bundle, or octopi's own bundle).
			expect(table.sdkBundledEntry.spawnToReady.p50 - table.rpcSpawnToFirstResponse.p50).toBeLessThanOrEqual(300);
			// The session itself is cheap; any gap is module loading.
			expect(table.sdkBundledEntry.createAgentSession.p50).toBeLessThan(200);
		},
	);
});

function firstLine(child: ChildProcess, pattern: RegExp, timeoutMs = 20_000): Promise<string> {
	return new Promise((resolve, reject) => {
		let buf = "";
		let err = "";
		const timer = setTimeout(() => reject(new Error(`timeout; stderr:\n${err}`)), timeoutMs);
		child.stderr?.on("data", (d: Buffer) => {
			err += d.toString();
		});
		child.stdout?.on("data", (d: Buffer) => {
			buf += d.toString();
			for (const line of buf.split("\n")) {
				if (pattern.test(line)) {
					clearTimeout(timer);
					resolve(line);
					return;
				}
			}
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`child exited ${code} before match; stderr:\n${err}`));
		});
	});
}

function exited(child: ChildProcess): Promise<number | null> {
	if (child.exitCode !== null) return Promise.resolve(child.exitCode);
	return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}

// ---------------------------------------------------------------------------
// P1: <cwd> / system prompt control
// ---------------------------------------------------------------------------

describe("P1: <cwd> and system prompt control", () => {
	const env = useSdkEnv();

	function constantCwd(value: string) {
		return {
			name: "octopi-prompt",
			factory: (pi: piSdk.ExtensionAPI) => {
				pi.on("before_agent_start", async (event) => {
					event.systemPromptOptions.cwd = value;
					return undefined;
				});
			},
		};
	}

	it("default: the <cwd> section differs between two workdirs (the G1 problem reproduced through the SDK)", async () => {
		const other = join(env.sandbox.root, "work-2");
		mkdirSync(other);
		env.llm.enqueue({ kind: "text", deltas: ["a"] }, { kind: "text", deltas: ["b"] });
		await (await env.open({ cwd: env.sandbox.workdir })).run("hi");
		await (await env.open({ cwd: other })).run("hi");
		const [a, b] = env.llm.requests.map(systemPromptOf);
		expect(a).not.toBe(b);
		expect(a).toContain(`<cwd>\n${env.sandbox.workdir}\n</cwd>`);
	});

	it("before_agent_start: setting systemPromptOptions.cwd to a constant makes the system message byte-identical across workdirs; tools still run in the real cwd", async () => {
		const other = join(env.sandbox.root, "work-2");
		mkdirSync(other);
		writeFileSync(join(other, "here.txt"), "real cwd file");
		env.llm.enqueue(
			{ kind: "text", deltas: ["a"] },
			{ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: "here.txt" } }] },
			{ kind: "text", deltas: ["b"] },
		);
		await (await env.open({ cwd: env.sandbox.workdir, extensions: [constantCwd("/workspace")], systemPrompt: "You are octopi." })).run("hi");
		const s2 = await env.open({ cwd: other, extensions: [constantCwd("/workspace")], systemPrompt: "You are octopi." });
		const run2 = await s2.run("hi");
		const [a, b] = env.llm.requests.map(systemPromptOf);
		expect(a).toBe(b);
		expect(a).toBe("You are octopi.\n\n<cwd>\n/workspace\n</cwd>");
		expect(toolEnds(run2)[0]?.result.content[0]?.text).toBe("real cwd file");
		// The emitted system message carries the same sections (what the session file stores).
		const sys = eventsOf(run2, "message_end").map((e) => (e as { message: { role: string; sections?: Record<string, string> } }).message).find((m) => m.role === "system");
		expect(sys?.sections).toEqual({ preamble: "You are octopi.", cwd: "<cwd>\n/workspace\n</cwd>" });
		observe("p1-system-message", sys);
	});

	it("before_agent_start result.systemPrompt replaces the whole prompt (no <cwd> at all)", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["a"] });
		const ext = {
			name: "octopi-prompt",
			factory: (pi: piSdk.ExtensionAPI) => {
				pi.on("before_agent_start", async () => ({ systemPrompt: "EXACT octopi prompt" }));
			},
		};
		const s = await env.open({ extensions: [ext] });
		const run = await s.run("hi");
		expect(systemPromptOf(env.llm.requests[0]!)).toBe("EXACT octopi prompt");
		const sys = eventsOf(run, "message_end").map((e) => (e as { message: { role: string; content: unknown; sections?: unknown } }).message).find((m) => m.role === "system");
		observe("p1-forced-system-message", sys);
	});

	it("resume with the same constant cwd from a different workdir does not patch the system prompt (prefix stays cache-stable)", async () => {
		const other = join(env.sandbox.root, "work-2");
		mkdirSync(other);
		env.llm.enqueue({ kind: "text", deltas: ["a"] }, { kind: "text", deltas: ["b"] });
		const first = await env.open({ extensions: [constantCwd("/workspace")], systemPrompt: "You are octopi." });
		await first.run("first");
		const file = first.session.sessionFile!;
		first.dispose();
		const second = await env.open({ cwd: other, session: { kind: "open", path: file }, extensions: [constantCwd("/workspace")], systemPrompt: "You are octopi." });
		const run = await second.run("second");
		const [r1, r2] = env.llm.requests;
		expect(r2?.body.messages.slice(0, r1!.body.messages.length)).toEqual(r1?.body.messages);
		expect(eventsOf(run, "message_end").map((e) => (e as { message: { role: string } }).message.role)).not.toContain("system");
	});
});

// ---------------------------------------------------------------------------
// P2: Anthropic-compatible provider path
// ---------------------------------------------------------------------------

describe("P2: anthropic-messages through a fake /v1/messages", () => {
	const env = useSdkEnv();
	let anthropic: FakeAnthropicServer;
	beforeEach(async () => {
		anthropic = new FakeAnthropicServer();
		await anthropic.start();
	});
	afterEach(async () => {
		await anthropic.stop();
	});

	it("sends x-api-key (not Authorization), parses SSE text + tool_use, maps usage and cache tokens", async () => {
		writeFileSync(join(env.sandbox.workdir, "x.txt"), "X");
		anthropic.enqueue(
			{ kind: "tool_use", id: "toolu_1", name: "read", input: { path: "x.txt" } },
			{ kind: "text", deltas: ["Hel", "lo"], usage: { input: 60, output: 9, cacheRead: 1_200, cacheWrite: 0 } },
		);
		const s = await env.open({ provider: { baseUrl: anthropic.baseUrl, api: "anthropic-messages" } });
		const run = await s.run("read x");

		const [req1, req2] = anthropic.requests;
		// The Anthropic SDK adds `?beta=true`; a proxy must route on the path only.
		expect(req1?.path).toBe("/v1/messages?beta=true");
		expect(req1?.headers["x-api-key"]).toBe(MODEL_TOKEN);
		expect(req1?.headers.authorization).toBeUndefined();
		expect(req1?.headers["x-polvo-run-token"]).toBe(MODEL_TOKEN);
		expect(req1?.headers["anthropic-version"]).toBe("2023-06-01");
		expect(req1?.body).toMatchObject({ model: "fake-model", stream: true, max_tokens: 8_192 });
		expect(Array.isArray(req1?.body.system)).toBe(true);
		expect(req2?.body.messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "X", is_error: false }] });

		const [toolTurn, textTurn] = assistantEnds(run);
		expect(toolTurn).toMatchObject({ stopReason: "toolUse", usage: { input: 50, output: 7, cacheRead: 1_000, cacheWrite: 200, totalTokens: 1_257 } });
		expect(textTurn).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Hello" }], usage: { input: 60, output: 9, cacheRead: 1_200, cacheWrite: 0, totalTokens: 1_269 } });
		// cost = (50·3 + 7·15 + 1000·0.3 + 200·3.75) / 1e6
		expect(toolTurn?.usage.cost.total).toBeCloseTo(0.001305, 9);
		expect(s.session.getContextUsage()).toEqual({ tokens: 1_269, contextWindow: 200_000, percent: (1_269 / 200_000) * 100 });
		observe("p2-anthropic", {
			headers: Object.fromEntries(Object.entries(req1!.headers).filter(([k]) => !["host", "content-length"].includes(k))),
			bodyKeys: Object.keys(req1!.body),
			systemShape: (req1!.body.system as Array<Record<string, unknown>>).map((b) => ({ ...b, text: `<${String(b.text).length} chars>` })),
			secondRequestMessages: req2!.body.messages,
			usage: assistantEnds(run).map((m) => m.usage),
		});
	});
});

// ---------------------------------------------------------------------------
// P3: compaction wire shape
// ---------------------------------------------------------------------------

describe("P3: auto-compaction events", () => {
	const env = useSdkEnv();

	it("threshold compaction: compaction_start/end after agent_end and before agent_settled; contextUsage null until the next reply", async () => {
		const u = (p: number, c: number) => ({ promptTokens: p, completionTokens: c });
		env.llm.enqueue(
			{ kind: "text", deltas: ["a1"], usage: u(100, 10) },
			{ kind: "text", deltas: ["a2"], usage: u(200, 10) },
			{ kind: "text", deltas: ["a3"], usage: u(900, 50) },
			{ kind: "text", deltas: ["SUMMARY of convo"], usage: u(300, 20) },
			{ kind: "text", deltas: ["a4"], usage: u(150, 5) },
		);
		const s = await env.open({
			provider: { baseUrl: env.llm.baseUrl, model: { contextWindow: 1_000, maxTokens: 100 } },
			settings: { compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 10 } },
		});
		const pad = "x".repeat(200);
		await s.run(`q1 ${pad}`);
		await s.run(`q2 ${pad}`);
		const run3 = await s.run(`q3 ${pad}`);
		const afterCompaction = s.session.getContextUsage();
		const run4 = await s.run(`q4 ${pad}`);

		const types = run3.map((e) => e.type).filter((t) => !t.startsWith("message_"));
		expect(types).toEqual(["agent_start", "turn_start", "turn_end", "agent_end", "compaction_start", "compaction_end", "agent_settled"]);
		expect(eventsOf(run3, "compaction_start")).toEqual([{ type: "compaction_start", reason: "threshold" }]);
		const [end] = eventsOf(run3, "compaction_end");
		expect(end).toMatchObject({
			type: "compaction_end",
			reason: "threshold",
			aborted: false,
			willRetry: false,
			result: { summary: "SUMMARY of convo", tokensBefore: 950, firstKeptEntryId: expect.any(String), estimatedTokensAfter: expect.any(Number), usage: { input: 300, output: 20, totalTokens: 320 } },
		});
		expect(afterCompaction).toEqual({ tokens: null, contextWindow: 1_000, percent: null });
		expect(s.session.getContextUsage()).toEqual({ tokens: 155, contextWindow: 1_000, percent: 15.5 });
		// The summary call is a real model request; its usage appears only in compaction_end.result.usage.
		expect(env.llm.requests).toHaveLength(5);
		expect(assistantEnds(run3).map((m) => m.content[0]?.text)).toEqual(["a3"]);
		// After compaction the transcript restarts from a summary user message (cache prefix resets).
		expect(contentText(env.llm.requests[4]?.body.messages[1]?.content)).toContain("<summary>\nSUMMARY of convo\n</summary>");
		expect(env.llm.requests[4]?.body.messages.map((m) => m.role)).toEqual(["system", "user", "user", "assistant", "user"]);
		expect(run4.some((e) => e.type === "compaction_start")).toBe(false);
		observe("p3-compaction", { events: run3.filter((e) => e.type.startsWith("compaction")), contextUsageAfter: afterCompaction });
	});
});

// ---------------------------------------------------------------------------
// P4: images
// ---------------------------------------------------------------------------

describe("P4: image attachments and tool images", () => {
	const env = useSdkEnv();
	const IMAGE = { type: "image" as const, data: TINY_PNG_BASE64, mimeType: "image/png" };
	const snapTool = {
		name: "snap",
		factory: (pi: piSdk.ExtensionAPI) =>
			pi.registerTool({
				name: "snap",
				label: "snap",
				description: "Takes a screenshot.",
				promptSnippet: "Take a screenshot",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: "shot:" }, IMAGE], details: {} };
				},
			}),
	};

	async function runWith(input: Array<"text" | "image">) {
		env.llm.enqueue({ kind: "tool_calls", calls: [{ id: "s1", name: "snap", arguments: {} }] }, { kind: "text", deltas: ["seen"] });
		const s = await env.open({ provider: { baseUrl: env.llm.baseUrl, model: { input } }, extensions: [snapTool] });
		const run = await s.run("look", [IMAGE]);
		return { run, req0: env.llm.requests[0]!, req1: env.llm.requests[1]! };
	}

	it('input ["text","image"]: prompt image and tool image reach the model as image_url data URLs', async () => {
		const { req0, req1, run } = await runWith(["text", "image"]);
		const dataUrl = `data:image/png;base64,${TINY_PNG_BASE64}`;
		expect(req0.body.messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: dataUrl } }] });
		expect(req1.body.messages.slice(-2)).toEqual([
			{ role: "tool", content: "shot:", tool_call_id: "s1" },
			{ role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", image_url: { url: dataUrl } }] },
		]);
		const user = eventsOf(run, "message_end").map((e) => (e as { message: { role: string; content: unknown } }).message).find((m) => m.role === "user");
		expect(user?.content).toEqual([{ type: "text", text: "look" }, IMAGE]);
		observe("p4-images-vision", { promptMessage: req0.body.messages.at(-1), toolTail: req1.body.messages.slice(-2) });
	});

	it('input ["text"]: images are replaced by placeholder text (no error); the session still stores the image', async () => {
		const { req0, req1, run } = await runWith(["text"]);
		expect(req0.body.messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "look" }, { type: "text", text: "(image omitted: model does not support images)" }] });
		expect(req1.body.messages.at(-1)).toEqual({ role: "tool", content: "shot:\n(tool image omitted: model does not support images)", tool_call_id: "s1" });
		const user = eventsOf(run, "message_end").map((e) => (e as { message: { role: string; content: unknown } }).message).find((m) => m.role === "user");
		expect(user?.content).toEqual([{ type: "text", text: "look" }, IMAGE]);
		observe("p4-images-text-only", { promptMessage: req0.body.messages.at(-1), toolTail: req1.body.messages.slice(-1) });
	});
});

// ---------------------------------------------------------------------------
// P5: edit/write shapes for HarnessDiff
// ---------------------------------------------------------------------------

describe("P5: edit/write tool_call inputs and results", () => {
	const env = useSdkEnv();

	it("records input shapes seen by the gate and by tool_execution_*, details, and partial-failure atomicity", async () => {
		const file = join(env.sandbox.workdir, "f.txt");
		writeFileSync(file, "alpha\nbeta\ngamma\n");
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "e1", name: "edit", arguments: { path: "f.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "gamma", newText: "GAMMA" }] } }] },
			{ kind: "tool_calls", calls: [{ id: "e2", name: "edit", arguments: { path: "f.txt", oldText: "beta", newText: "BETA" } }] },
			{ kind: "tool_calls", calls: [{ id: "e3", name: "edit", arguments: { path: "f.txt", edits: [{ oldText: "ALPHA", newText: "a" }, { oldText: "nope", newText: "b" }] } }] },
			{ kind: "tool_calls", calls: [{ id: "w1", name: "write", arguments: { path: "new/g.txt", content: "hello\n" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const gateInputs: unknown[] = [];
		const timeline: TimelineEntry[] = [];
		let afterFailedEdit = "";
		const gate = gateExtension({
			broker: broker("allow"),
			askFor: new Set(),
			timeline,
			onGate: (name, input) => {
				gateInputs.push({ name, input: structuredClone(input) });
				if (name === "write") afterFailedEdit = readFileSync(file, "utf8");
			},
		});
		const s = await env.open({ extensions: [gate] }, timeline);
		await s.run("edit");

		// The gate sees the legacy single-edit form normalized to edits[] (prepareArguments runs first).
		expect(gateInputs).toEqual([
			{ name: "edit", input: { path: "f.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "gamma", newText: "GAMMA" }] } },
			{ name: "edit", input: { path: "f.txt", edits: [{ oldText: "beta", newText: "BETA" }] } },
			{ name: "edit", input: { path: "f.txt", edits: [{ oldText: "ALPHA", newText: "a" }, { oldText: "nope", newText: "b" }] } },
			{ name: "write", input: { path: "new/g.txt", content: "hello\n" } },
		]);
		const ends = toolEnds(timeline);
		expect(ends[0]).toMatchObject({
			isError: false,
			result: {
				content: [{ type: "text", text: "Successfully replaced 2 block(s) in f.txt." }],
				details: { diff: "-1 alpha\n+1 ALPHA\n 2 beta\n-3 gamma\n+3 GAMMA", patch: "--- f.txt\n+++ f.txt\n@@ -1,3 +1,3 @@\n-alpha\n+ALPHA\n beta\n-gamma\n+GAMMA\n", firstChangedLine: 1 },
			},
		});
		expect(ends[1]).toMatchObject({ isError: false, result: { details: { firstChangedLine: 2 } } });
		// Partial failure: nothing applied, isError, empty details.
		expect(ends[2]).toMatchObject({ isError: true, result: { content: [{ type: "text", text: "Could not find edits[1] in f.txt. The oldText must match exactly including all whitespace and newlines." }], details: {} } });
		expect(afterFailedEdit).toBe("ALPHA\nBETA\nGAMMA\n");
		// write: no details at all, parent dirs created.
		expect(ends[3]?.result).toEqual({ content: [{ type: "text", text: "Successfully wrote to new/g.txt" }] });
		expect(readFileSync(join(env.sandbox.workdir, "new/g.txt"), "utf8")).toBe("hello\n");
		observe("p5-edit-write", { gateInputs, starts: eventsOf(timeline, "tool_execution_start"), ends });
	});
});

// ---------------------------------------------------------------------------
// P6: promptSnippet / promptGuidelines
// ---------------------------------------------------------------------------

describe("P6: promptSnippet and promptGuidelines rendering", () => {
	const env = useSdkEnv();

	it("a tool with promptSnippet is listed in <tools>; without it the tool is declared but absent from <tools>; guidelines land in <rules> either way", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["x"] });
		const ext = {
			name: "tools",
			factory: (pi: piSdk.ExtensionAPI) => {
				const execute = async () => ({ content: [], details: {} });
				pi.registerTool({ name: "with_snippet", label: "a", description: "Has a snippet.", promptSnippet: "Does snippet things", promptGuidelines: ["Prefer with_snippet for snippet work"], parameters: Type.Object({}), execute });
				pi.registerTool({ name: "no_snippet", label: "b", description: "No snippet here.", promptGuidelines: ["Guideline of no_snippet"], parameters: Type.Object({}), execute });
			},
		};
		const s = await env.open({ extensions: [ext] });
		await s.run("hi");
		const system = systemPromptOf(env.llm.requests[0]!);
		const tools = system.slice(system.indexOf("<tools>"), system.indexOf("</tools>"));
		const rules = system.slice(system.indexOf("<rules>"), system.indexOf("</rules>"));
		expect(tools).toContain("- with_snippet: Does snippet things");
		expect(tools).not.toContain("no_snippet");
		expect(rules).toContain("- Prefer with_snippet for snippet work");
		expect(rules).toContain("- Guideline of no_snippet");
		expect(env.llm.requests[0]?.body.tools?.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write", "with_snippet", "no_snippet"]);
		observe("p6-system-prompt", { tools, rules });
	});

	it("with a custom systemPrompt (octopi composes the prompt) neither snippets nor guidelines are rendered", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["x"] });
		const ext = {
			name: "tools",
			factory: (pi: piSdk.ExtensionAPI) =>
				pi.registerTool({ name: "with_snippet", label: "a", description: "d", promptSnippet: "Does snippet things", promptGuidelines: ["Prefer with_snippet"], parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) }),
		};
		const s = await env.open({ extensions: [ext], systemPrompt: "You are octopi." });
		await s.run("hi");
		const system = systemPromptOf(env.llm.requests[0]!);
		expect(system).not.toContain("snippet");
		expect(env.llm.requests[0]?.body.tools?.map((t) => t.function.name)).toContain("with_snippet");
	});
});

// ---------------------------------------------------------------------------
// P9: bash details and child environment
// ---------------------------------------------------------------------------

describe("P9: bash result shape and child env", () => {
	const env = useSdkEnv();

	it("exit 0 and exit 1 shapes; the child inherits octopi's process.env and pi adds PI_* vars; in-memory tokens do not leak", async () => {
		const SENTINEL = "OCTOPI_PROBE_ENV_SENTINEL";
		process.env[SENTINEL] = "inherited";
		try {
			env.llm.enqueue(
				{ kind: "tool_calls", calls: [{ id: "b1", name: "bash", arguments: { command: "echo out; echo err >&2" } }] },
				{ kind: "tool_calls", calls: [{ id: "b2", name: "bash", arguments: { command: "echo failing; exit 1" } }] },
				// Names only (never values): this process's env may hold host secrets.
				{ kind: "tool_calls", calls: [{ id: "b3", name: "bash", arguments: { command: `env | cut -d= -f1 | grep -E '^(PI_|${SENTINEL}$)' | sort` } }] },
				{ kind: "tool_calls", calls: [{ id: "b4", name: "bash", arguments: { command: `env | grep -cF '${MODEL_TOKEN.slice(0, 20)}' || true` } }] },
				{ kind: "text", deltas: ["done"] },
			);
			const s = await env.open();
			const run = await s.run("run");
			const ends = toolEnds(run);

			expect(ends[0]).toMatchObject({
				isError: false,
				result: { content: [{ type: "text", text: "out\nerr\n" }], structuredContent: { output: "out\nerr\n", truncated: false, exit_code: 0, wall_time_seconds: expect.any(Number) } },
			});
			expect(ends[0]?.result.details).toBeUndefined();
			expect(ends[1]).toMatchObject({
				isError: true,
				result: { content: [{ type: "text", text: "failing\n\n\nCommand exited with code 1" }], structuredContent: { output: "failing\n", truncated: false, exit_code: 1 } },
			});
			expect(ends[2]?.result.content[0]?.text?.trim().split("\n")).toEqual([SENTINEL, "PI_MODEL", "PI_PROVIDER", "PI_REASONING_LEVEL", "PI_SESSION_FILE", "PI_SESSION_ID"].sort());
			expect(ends[3]?.result.content[0]?.text?.trim()).toBe("0");
			// bash streams through tool_execution_update (first update is empty).
			const updates = eventsOf(run, "tool_execution_update") as Array<{ toolCallId: string; partialResult: unknown }>;
			expect(updates.filter((u) => u.toolCallId === "b1")[0]?.partialResult).toEqual({ content: [] });
			observe("p9-bash", { ends: ends.slice(0, 2), envNames: ends[2]?.result.content[0]?.text });
		} finally {
			delete process.env[SENTINEL];
		}
	});
});

// ---------------------------------------------------------------------------
// P10: skills
// ---------------------------------------------------------------------------

describe("P10: skills materialized under <runDir>/skills", () => {
	const env = useSdkEnv();

	function writeSkill(root: string): string {
		const dir = join(root, "skills", "pdf-tools");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "SKILL.md");
		writeFileSync(file, "---\nname: pdf-tools\ndescription: Extract text from PDF files.\n---\n# PDF tools\nUse pdftotext.\n");
		return file;
	}

	it("renders <skills> with the absolute SKILL.md location, also under a custom systemPrompt; the model reads it with `read` (needs <runDir>/skills in roots)", async () => {
		const skillFile = writeSkill(env.sandbox.runDir);
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "r1", name: "read", arguments: { path: skillFile } }] },
			{ kind: "text", deltas: ["ok"] },
		);
		const timeline: TimelineEntry[] = [];
		const touched: unknown[] = [];
		const gate = gateExtension({ broker: broker("allow"), askFor: new Set(), timeline, onGate: (name, input) => touched.push({ name, input }) });
		const s = await env.open({ skillPaths: [join(env.sandbox.runDir, "skills")], systemPrompt: "You are octopi.", extensions: [gate] }, timeline);
		await s.run("summarize the pdf");
		const system = systemPromptOf(env.llm.requests[0]!);
		expect(system).toContain(
			`<skills>\nThe following skills provide specialized instructions for specific tasks.\nUse the read tool to load a skill's file when the task matches its description.`,
		);
		expect(system).toContain(`  <skill>\n    <name>pdf-tools</name>\n    <description>Extract text from PDF files.</description>\n    <location>${skillFile}</location>\n  </skill>`);
		expect(system.startsWith("You are octopi.\n\n<skills>")).toBe(true);
		expect(touched).toEqual([{ name: "read", input: { path: skillFile } }]);
		expect(toolEnds(timeline)[0]?.result.content[0]?.text).toContain("Use pdftotext.");
		observe("p10-skills-section", system);
	});

	it("the location embeds runDir, so a per-run runDir changes the system prompt; before_agent_start can rewrite skill filePath to a stable path", async () => {
		const runA = join(env.sandbox.root, "runA");
		const runB = join(env.sandbox.root, "runB");
		writeSkill(runA);
		writeSkill(runB);
		const stable = {
			name: "octopi-prompt",
			factory: (pi: piSdk.ExtensionAPI) => {
				pi.on("before_agent_start", async (event) => {
					event.systemPromptOptions.cwd = "/workspace";
					event.systemPromptOptions.skills = event.systemPromptOptions.skills.map((sk) => ({ ...sk, filePath: `/octopi/skills/${sk.name}/SKILL.md` }));
					return undefined;
				});
			},
		};
		env.llm.enqueue({ kind: "text", deltas: ["a"] }, { kind: "text", deltas: ["b"] }, { kind: "text", deltas: ["c"] }, { kind: "text", deltas: ["d"] });
		for (const run of [runA, runB]) await (await env.open({ skillPaths: [join(run, "skills")], systemPrompt: "You are octopi.", session: { kind: "memory" } })).run("hi");
		for (const run of [runA, runB]) await (await env.open({ skillPaths: [join(run, "skills")], systemPrompt: "You are octopi.", session: { kind: "memory" }, extensions: [stable] })).run("hi");
		const [a, b, c, d] = env.llm.requests.map(systemPromptOf);
		expect(a).not.toBe(b);
		expect(c).toBe(d);
		expect(c).toContain("<location>/octopi/skills/pdf-tools/SKILL.md</location>");
	});
});

// ---------------------------------------------------------------------------
// P11: parallel tool calls
// ---------------------------------------------------------------------------

describe("P11: two tool calls in one assistant message", () => {
	const env = useSdkEnv();

	it("tool_call hooks run sequentially in call order (each fully awaited); execution is concurrent; results return in call order", async () => {
		const marks: string[] = [];
		const timeline: TimelineEntry[] = [];
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "slow", arguments: { n: 1 } }, { id: "c2", name: "slow", arguments: { n: 2 } }] },
			{ kind: "text", deltas: ["ok"] },
		);
		const slowBroker = {
			async ask(req: { toolCallId: string }): Promise<Decision> {
				marks.push(`ask ${req.toolCallId}`);
				await new Promise((resolve) => setTimeout(resolve, 100));
				marks.push(`decided ${req.toolCallId}`);
				return "allow";
			},
		};
		const slow = {
			name: "slow",
			factory: (pi: piSdk.ExtensionAPI) =>
				pi.registerTool({
					name: "slow",
					label: "slow",
					description: "Slow tool.",
					promptSnippet: "Slow",
					parameters: Type.Object({ n: Type.Number() }),
					async execute(id) {
						marks.push(`exec_start ${id}`);
						await new Promise((resolve) => setTimeout(resolve, 150));
						marks.push(`exec_end ${id}`);
						return { content: [{ type: "text", text: `done ${id}` }], details: {} };
					},
				}),
		};
		const gate = gateExtension({ broker: slowBroker, askFor: new Set(["slow"]), timeline });
		const s = await env.open({ extensions: [gate, slow] }, timeline);
		await s.run("go");

		expect(marks).toEqual(["ask c1", "decided c1", "ask c2", "decided c2", "exec_start c1", "exec_start c2", "exec_end c1", "exec_end c2"]);
		const order = timeline
			.filter((e) => e.type === "tool_execution_start" || e.type === "tool_execution_end" || (e.type === "frame" && e.frame.type === "tool"))
			.map((e) => (e.type === "frame" ? `octopi_start ${(e.frame as { callId: string }).callId}` : `${e.type} ${(e as { toolCallId: string }).toolCallId}`));
		expect(order).toEqual([
			"tool_execution_start c1",
			"octopi_start c1",
			"tool_execution_start c2",
			"octopi_start c2",
			"tool_execution_end c1",
			"tool_execution_end c2",
		]);
		expect(env.llm.requests[1]?.body.messages.slice(-2).map((m) => m.tool_call_id)).toEqual(["c1", "c2"]);
		observe("p11-order", { marks, order });
	});
});

// ---------------------------------------------------------------------------
// P12: standalone TUI launched programmatically
// ---------------------------------------------------------------------------

describe("P12: pi's interactive TUI launched in-process with inline octopi extensions and a custom agent dir", () => {
	let llm: FakeLlmServer;
	let sandbox: SdkSandbox;
	beforeEach(async () => {
		llm = new FakeLlmServer();
		await llm.start();
		sandbox = new SdkSandbox();
	});
	afterEach(async () => {
		await llm.stop();
		sandbox.dispose();
	});

	it("exports: main, InteractiveMode, createAgentSessionRuntime/Services/FromServices exist; runInteractiveMode does not", () => {
		const exported = piSdk as Record<string, unknown>;
		for (const name of ["main", "InteractiveMode", "createAgentSession", "createAgentSessionRuntime", "createAgentSessionServices", "createAgentSessionFromServices", "AgentSessionRuntime", "runPrintMode", "runRpcMode", "initTheme"]) {
			expect(typeof exported[name], name).toBe("function");
		}
		expect(exported.runInteractiveMode).toBeUndefined();
		expect(piSdk.VERSION).toBe("1.7.0");
	});

	function runChild(script: string, cfg: Record<string, unknown>, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
		const child = spawn(process.execPath, [join(FIXTURES, script), JSON.stringify(cfg)], {
			cwd,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: sandbox.home, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
			// stdin closed: pi's main() reads piped stdin before starting a prompt.
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
	}

	it("InteractiveMode on a virtual terminal: renders, takes typed input, runs a gated inline tool, writes only to the custom agent dir and session dir", async () => {
		llm.enqueue({ kind: "tool_calls", calls: [{ id: "p1", name: "octopi_ping", arguments: {} }] }, { kind: "text", deltas: ["got pong"] });
		const agentDir = join(sandbox.root, "octopi-home", ".octopi", "agent");
		const { code, stderr } = await runChild("tui-interactive-child.ts", { agentDir, cwd: sandbox.workdir, sessionDir: sandbox.sessionDir, baseUrl: llm.baseUrl, token: MODEL_TOKEN }, sandbox.workdir);
		const line = stderr.split("\n").find((l) => l.startsWith("REPORT "));
		expect(code, stderr.slice(-500)).toBe(0);
		const report = JSON.parse(line!.slice("REPORT ".length)) as Record<string, unknown>;
		expect(report).toMatchObject({
			model: "octopi/fake-model",
			tools: ["read", "bash", "edit", "write", "octopi_ping"],
			gateSeen: ["octopi_ping"],
			outputHasPrompt: true,
			outputHasPong: true,
		});
		expect(llm.requests).toHaveLength(2);
		expect(readdirSync(sandbox.home)).toEqual([]);
		expect(readdirSync(agentDir).sort()).toEqual(["auth.json", "models-store.json"]);
		expect(readdirSync(sandbox.sessionDir)).toHaveLength(1);
		observe("p12-interactive-report", { ...report, sessionFile: "<sessionDir>/<ts>_<id>.jsonl" });
	});

	it("main(argv, { extensionFactories }) in-process with --agent-dir (json print mode so it ends): inline tool + gate run, sessions land under the agent dir", async () => {
		llm.enqueue({ kind: "tool_calls", calls: [{ id: "p1", name: "octopi_ping", arguments: {} }] }, { kind: "text", deltas: ["got pong"] });
		const agentDir = join(sandbox.root, "octopi-home", ".octopi", "agent");
		const { code, stdout, stderr } = await runChild("tui-main-child.ts", { agentDir, baseUrl: llm.baseUrl, token: MODEL_TOKEN, prompt: "ping" }, sandbox.workdir);
		expect(code, stderr.slice(-500)).toBe(0);
		const events = stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; toolName?: string; result?: { content: Array<{ text?: string }> } });
		expect(events[0]?.type).toBe("session");
		expect(events.at(-1)).toEqual({ type: "agent_settled", aborted: false });
		expect(events.find((e) => e.type === "tool_execution_end")).toMatchObject({ toolName: "octopi_ping", result: { content: [{ text: "pong" }] } });
		expect(stderr).toContain("GATE octopi_ping");
		expect(readdirSync(sandbox.home)).toEqual([]);
		const agentFiles = (readdirSync(agentDir, { recursive: true }) as string[]).sort();
		expect(agentFiles.filter((f) => !f.startsWith("sessions"))).toEqual(["auth.json", "models-store.json"]);
		expect(agentFiles.filter((f) => f.endsWith(".jsonl"))).toHaveLength(1);
	});
});
