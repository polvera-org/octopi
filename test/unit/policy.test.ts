import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PackTool } from "../../src/packs/interface.ts";
import type { PermissionBroker, PermissionDecision, PermissionRequest } from "../../src/policy/broker.ts";
import { classifyTool, summarizeTool } from "../../src/policy/classify.ts";
import { createGate, type GateEvent, type GateOptions, MAX_CAPTURE_BYTES } from "../../src/policy/gate.ts";
import { isWithin, realPath, resolveToolPath } from "../../src/policy/paths.ts";
import type { RunPolicy } from "../../src/protocol/run-config.ts";

let base: string;
let work: string;
let ref: string;
let run: string;
let outside: string;

beforeAll(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "octopi-policy-")));
	work = join(base, "work");
	ref = join(base, "ref");
	run = join(base, "run");
	outside = join(base, "outside");
	for (const d of [work, join(work, "src"), join(work, "protected"), ref, join(run, "skills", "tdd"), outside]) mkdirSync(d, { recursive: true });
	writeFileSync(join(work, "notes.txt"), "old notes\n");
	writeFileSync(join(work, "big.txt"), "x".repeat(MAX_CAPTURE_BYTES + 1));
	writeFileSync(join(ref, "doc.md"), "ref");
	writeFileSync(join(run, "skills", "tdd", "SKILL.md"), "# tdd");
	writeFileSync(join(outside, "secret.txt"), "secret");
	symlinkSync(outside, join(work, "escape"));
	symlinkSync(join(outside, "secret.txt"), join(work, "link.txt"));
	symlinkSync(join(outside, "created-by-write.txt"), join(work, "dangling.txt"));
	symlinkSync(join(work, "loop-b"), join(work, "loop-a"));
	symlinkSync(join(work, "loop-a"), join(work, "loop-b"));
	symlinkSync(join(work, "protected", "loop-d"), join(work, "protected", "loop-c"));
	symlinkSync(join(work, "protected", "loop-c"), join(work, "protected", "loop-d"));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function policy(over: Partial<RunPolicy> = {}): RunPolicy {
	return {
		permission: "edit",
		profile: "standard",
		network: true,
		autonomy: false,
		roots: [
			{ path: work, access: "rw" },
			{ path: ref, access: "ro" },
			{ path: join(run, "skills"), access: "ro" },
		],
		protectedPaths: [run, join(work, "protected")],
		...over,
	};
}

const noopTool = (name: string) => ({
	name,
	label: name,
	description: name,
	parameters: Type.Object({}),
	execute: async () => ({ content: [], details: {} }),
});

const PACK_TOOLS = new Map<string, PackTool>([
	["fetch_page", { definition: noopTool("fetch_page"), policy: { effect: "net" }, stepKind: "web" }],
	["safe_fetch", { definition: noopTool("safe_fetch"), policy: { effect: "net", untrustedSafe: true }, stepKind: "web" }],
	["deploy_preview", { definition: noopTool("deploy_preview"), policy: { effect: "exec", approval: "ask" }, stepKind: "other" }],
	[
		"save_shot",
		{ definition: noopTool("save_shot"), policy: { effect: "write", paths: (i) => [String((i as { to: string }).to)] }, stepKind: "web" },
	],
]);

type Outcome = "allow" | "deny" | "ask";

interface Harness {
	events: GateEvent[];
	asks: PermissionRequest[];
	call(toolName: string, input: Record<string, unknown>, id?: string): Promise<{ block?: boolean; reason?: string } | undefined>;
	outcome(toolName: string, input: Record<string, unknown>): Promise<Outcome>;
	gate: ReturnType<typeof createGate>;
}

function harness(pol: RunPolicy, answer: PermissionDecision | (() => Promise<PermissionDecision>) = { decision: "allow" }, extra: Partial<GateOptions> = {}): Harness {
	const events: GateEvent[] = [];
	const asks: PermissionRequest[] = [];
	const broker: PermissionBroker = {
		ask: async (req) => {
			asks.push(req);
			events.push({ type: "gate_verdict", toolCallId: `ask:${req.toolCallId}`, allowed: true });
			return typeof answer === "function" ? answer() : answer;
		},
	};
	let n = 0;
	const gate = createGate({
		cwd: work,
		policy: pol,
		appTools: new Set(["delegate", "search_web"]),
		packTools: PACK_TOOLS,
		skillsDir: join(run, "skills"),
		broker,
		emit: (e) => events.push(e),
		home: base,
		newRequestId: () => `req-${++n}`,
		...extra,
	});
	const call: Harness["call"] = (toolName, input, id = `call-${++n}`) =>
		gate.handler({ type: "tool_call", toolCallId: id, toolName, input } as ToolCallEvent);
	return {
		events,
		asks,
		gate,
		call,
		async outcome(toolName, input) {
			const before = asks.length;
			const r = await call(toolName, input);
			if (r?.block) return asks.length > before ? "ask" : "deny";
			return asks.length > before ? "ask" : "allow";
		},
	};
}

// One row per matrix condition (§3.3), each under autonomy false and true.
const MATRIX: Array<{ row: string; pol: Partial<RunPolicy>; tool: string; input: () => Record<string, unknown>; expect: [Outcome, Outcome] }> = [
	{ row: "protected path write (edit)", pol: {}, tool: "edit", input: () => ({ path: "protected/x.txt", edits: [] }), expect: ["deny", "deny"] },
	{ row: "protected path write (write, absolute)", pol: {}, tool: "write", input: () => ({ path: join(run, "octopi-run.json"), content: "" }), expect: ["deny", "deny"] },
	{ row: "protected path write via symlink-resolved dir", pol: {}, tool: "write", input: () => ({ path: "src/../protected/y", content: "" }), expect: ["deny", "deny"] },
	{ row: "protected path is readable", pol: {}, tool: "read", input: () => ({ path: "protected" }), expect: ["allow", "allow"] },
	{ row: "read-only run: bash", pol: { permission: "read" }, tool: "bash", input: () => ({ command: "ls" }), expect: ["deny", "deny"] },
	{ row: "read-only run: write", pol: { permission: "read" }, tool: "write", input: () => ({ path: "a.txt", content: "" }), expect: ["deny", "deny"] },
	{ row: "read-only run: edit", pol: { permission: "read" }, tool: "edit", input: () => ({ path: "notes.txt", edits: [] }), expect: ["deny", "deny"] },
	{ row: "read-only run: read in root", pol: { permission: "read" }, tool: "read", input: () => ({ path: "notes.txt" }), expect: ["allow", "allow"] },
	{ row: "read-only run: pack exec", pol: { permission: "read" }, tool: "deploy_preview", input: () => ({}), expect: ["deny", "deny"] },
	{ row: "untrusted: bash", pol: { profile: "untrusted" }, tool: "bash", input: () => ({ command: "ls" }), expect: ["deny", "deny"] },
	{ row: "untrusted: write in root", pol: { profile: "untrusted" }, tool: "write", input: () => ({ path: "a.txt", content: "" }), expect: ["deny", "deny"] },
	{ row: "untrusted: net pack tool", pol: { profile: "untrusted" }, tool: "fetch_page", input: () => ({}), expect: ["deny", "deny"] },
	{ row: "untrusted: untrustedSafe net pack tool", pol: { profile: "untrusted" }, tool: "safe_fetch", input: () => ({}), expect: ["allow", "allow"] },
	{ row: "untrusted: read in root", pol: { profile: "untrusted" }, tool: "grep", input: () => ({ pattern: "x" }), expect: ["allow", "allow"] },
	{ row: "net effect, network:false", pol: { network: false }, tool: "fetch_page", input: () => ({}), expect: ["deny", "deny"] },
	{ row: "net effect, network:true", pol: {}, tool: "fetch_page", input: () => ({}), expect: ["allow", "allow"] },
	{ row: "read outside roots", pol: {}, tool: "read", input: () => ({ path: join(outside, "secret.txt") }), expect: ["ask", "allow"] },
	{ row: "ls outside roots via ~", pol: {}, tool: "ls", input: () => ({ path: "~/outside" }), expect: ["ask", "allow"] },
	{ row: "read via @-prefixed outside path", pol: {}, tool: "read", input: () => ({ path: `@${join(outside, "secret.txt")}` }), expect: ["ask", "allow"] },
	{ row: "read through symlinked dir escape", pol: {}, tool: "read", input: () => ({ path: "escape/secret.txt" }), expect: ["ask", "allow"] },
	{ row: "read through symlinked file escape", pol: {}, tool: "read", input: () => ({ path: "link.txt" }), expect: ["ask", "allow"] },
	{ row: "write via `..` traversal", pol: {}, tool: "write", input: () => ({ path: "src/../../outside/new.txt", content: "" }), expect: ["ask", "allow"] },
	{ row: "write through dangling symlink", pol: {}, tool: "write", input: () => ({ path: "dangling.txt", content: "" }), expect: ["ask", "allow"] },
	{ row: "write to new file under symlinked dir", pol: {}, tool: "write", input: () => ({ path: "escape/sub/new.txt", content: "" }), expect: ["ask", "allow"] },
	{ row: "symlink loop is never inside a root", pol: {}, tool: "read", input: () => ({ path: "loop-a" }), expect: ["ask", "allow"] },
	{ row: "write to ro root", pol: {}, tool: "write", input: () => ({ path: join(ref, "doc.md"), content: "" }), expect: ["ask", "allow"] },
	{ row: "read from ro root", pol: {}, tool: "read", input: () => ({ path: join(ref, "doc.md") }), expect: ["allow", "allow"] },
	{ row: "pack write outside roots", pol: {}, tool: "save_shot", input: () => ({ to: join(outside, "shot.png") }), expect: ["ask", "allow"] },
	{ row: "untrusted: read outside roots", pol: { profile: "untrusted" }, tool: "read", input: () => ({ path: join(outside, "secret.txt") }), expect: ["deny", "deny"] },
	{ row: "app tool", pol: {}, tool: "delegate", input: () => ({ agent: "vero" }), expect: ["allow", "allow"] },
	{ row: "app tool in read-only untrusted run", pol: { permission: "read", profile: "untrusted" }, tool: "search_web", input: () => ({ query: "x" }), expect: ["allow", "allow"] },
	{ row: "pack approval:ask", pol: {}, tool: "deploy_preview", input: () => ({}), expect: ["ask", "allow"] },
	{ row: "otherwise: bash", pol: {}, tool: "bash", input: () => ({ command: "pnpm test" }), expect: ["allow", "allow"] },
	{ row: "otherwise: edit in root", pol: {}, tool: "edit", input: () => ({ path: "notes.txt", edits: [] }), expect: ["allow", "allow"] },
	{ row: "otherwise: find with no path (cwd)", pol: {}, tool: "find", input: () => ({ pattern: "*.ts" }), expect: ["allow", "allow"] },
	{ row: "unknown tool", pol: {}, tool: "rm_rf", input: () => ({}), expect: ["deny", "deny"] },
	{ row: "the internal wait tool is unknown to the gate", pol: {}, tool: "wait", input: () => ({ handle: "h" }), expect: ["deny", "deny"] },
];

describe("decision matrix (table-driven, both autonomy values)", () => {
	for (const c of MATRIX) {
		for (const [i, autonomy] of [false, true].entries()) {
			it(`${c.row} [autonomy:${autonomy}] → ${c.expect[i]}`, async () => {
				expect(await harness(policy({ ...c.pol, autonomy })).outcome(c.tool, c.input())).toBe(c.expect[i]);
			});
		}
	}
});

describe("gate behaviour", () => {
	it("emits gate_start before asking, then the verdict", async () => {
		const h = harness(policy());
		await h.call("read", { path: join(outside, "secret.txt") }, "c1");
		expect(h.events.map((e) => `${e.type}:${e.toolCallId}`)).toEqual(["gate_start:c1", "gate_verdict:ask:c1", "gate_verdict:c1"]);
		expect(h.asks[0]).toMatchObject({ id: "req-1", toolCallId: "c1", tool: "read", reason: `${join(outside, "secret.txt")} is outside the run's folders` });
	});

	it("classifies the start: origin, stepKind and summary", async () => {
		const h = harness(policy());
		await h.call("bash", { command: "pnpm   test\n--run" }, "b");
		await h.call("delegate", { agent: "vero" }, "d");
		await h.call("read", { path: join(run, "skills", "tdd", "SKILL.md") }, "s");
		await h.call("grep", { pattern: "TODO", path: "src" }, "g");
		await h.call("mystery", {}, "m");
		const starts = h.events.filter((e) => e.type === "gate_start");
		expect(starts.map((e) => [e.toolCallId, e.origin, e.stepKind, e.summary])).toEqual([
			["b", "harness", "terminal", "bash pnpm test --run"],
			["d", "app", "app", 'delegate {"agent":"vero"}'],
			["s", "harness", "skill", `read ${join(run, "skills", "tdd", "SKILL.md")}`],
			["g", "harness", "search", "grep TODO in src"],
			["m", "harness", "other", "mystery"],
		]);
	});

	it("denies with pi's block result and records the reason in `blocked`", async () => {
		const h = harness(policy({ permission: "read" }));
		const r = await h.call("write", { path: "a.txt", content: "x" }, "w1");
		expect(r).toEqual({ block: true, reason: "read-only run: write is not allowed" });
		expect(h.gate.blocked.get("w1")).toBe("read-only run: write is not allowed");
		expect(h.events.at(-1)).toEqual({ type: "gate_verdict", toolCallId: "w1", allowed: false, reason: "read-only run: write is not allowed" });
	});

	it("maps broker deny (with note), cancel and failure to blocks", async () => {
		const out = join(outside, "secret.txt");
		const deny = harness(policy(), { decision: "deny", note: "not that file" });
		expect(await deny.call("read", { path: out }, "x")).toEqual({ block: true, reason: "read was declined by the owner: not that file" });
		const cancel = harness(policy(), { decision: "cancel" });
		expect(await cancel.call("read", { path: out }, "y")).toEqual({ block: true, reason: "read was cancelled" });
		expect(cancel.gate.blocked.get("y")).toBe("read was cancelled");
		const broken = harness(policy(), () => Promise.reject(new Error("stdin closed")));
		expect(await broken.call("read", { path: out }, "z")).toEqual({ block: true, reason: "read could not be approved: stdin closed" });
	});

	it("passes the pi abort signal to the broker", async () => {
		let seen: AbortSignal | undefined;
		const ac = new AbortController();
		const gate = createGate({
			cwd: work,
			policy: policy(),
			appTools: new Set(),
			broker: { ask: async (_r, signal) => ((seen = signal), { decision: "allow" }) },
			emit: () => {},
		});
		await gate.handler({ type: "tool_call", toolCallId: "a", toolName: "read", input: { path: join(outside, "secret.txt") } } as ToolCallEvent, { signal: ac.signal });
		expect(seen).toBe(ac.signal);
	});

	it("captures write oldText before execution: existing, new, and oversize files", async () => {
		const h = harness(policy());
		await h.call("write", { path: "notes.txt", content: "new" }, "w-old");
		await h.call("write", { path: "fresh.txt", content: "new" }, "w-new");
		await h.call("write", { path: "big.txt", content: "new" }, "w-big");
		await h.call("edit", { path: "notes.txt", edits: [] }, "e");
		const verdicts = h.events.filter((e) => e.type === "gate_verdict");
		expect(verdicts).toEqual([
			{ type: "gate_verdict", toolCallId: "w-old", allowed: true, oldText: "old notes\n" },
			{ type: "gate_verdict", toolCallId: "w-new", allowed: true },
			{ type: "gate_verdict", toolCallId: "w-big", allowed: true },
			{ type: "gate_verdict", toolCallId: "e", allowed: true },
		]);
	});

	it("does not capture oldText for denied writes", async () => {
		const h = harness(policy({ permission: "read" }));
		await h.call("write", { path: "notes.txt", content: "x" }, "w");
		expect(h.events.at(-1)).not.toHaveProperty("oldText");
	});

	it("snapshots the input so later mutation does not change the start event", async () => {
		const h = harness(policy());
		const input = { path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] };
		await h.call("edit", input, "e");
		input.edits[0]!.newText = "mutated";
		expect(h.events[0]).toMatchObject({ input: { path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] } });
	});

	it("install registers exactly one tool_call handler", async () => {
		const registered: string[] = [];
		const h = harness(policy({ permission: "read" }));
		h.gate.install({
			on: ((name: string, fn: (e: ToolCallEvent, ctx: unknown) => unknown) => {
				registered.push(name);
				void fn;
				return () => {};
			}) as never,
		});
		expect(registered).toEqual(["tool_call"]);
	});

	it("fuzz: never allows a path whose realpath is outside every root (autonomy off)", async () => {
		const segs = ["..", ".", "escape", "link.txt", "dangling.txt", "src", "protected", "loop-a", "~", "@", "outside", "work", "x"];
		let seed = 42;
		const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed / 2 ** 31);
		const h = harness(policy(), { decision: "deny" });
		const roots = [work, ref, join(run, "skills")];
		for (let i = 0; i < 400; i++) {
			const parts = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => segs[Math.floor(rnd() * segs.length)]!);
			const path = (rnd() < 0.2 ? `${base}/` : "") + parts.join("/");
			for (const tool of ["read", "write"]) {
				const r = await h.call(tool, { path, content: "" });
				if (r?.block) continue;
				const abs = resolveToolPath(path, work, base);
				const real = abs === null ? null : realPath(abs);
				expect(real, `${tool} ${path}`).not.toBeNull();
				expect(roots.some((root) => isWithin(root, real!)), `${tool} ${path} → ${real}`).toBe(true);
			}
		}
	});
});

// Vero review: a write whose real path cannot be proven disjoint from `protectedPaths` slipped through under autonomy.
describe("protected paths hold under autonomy", () => {
	const deep = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`).join("/");

	it("realPath resolves a 45-level nonexistent path (only symlink hops count toward the limit)", () => {
		expect(realPath(join(work, "protected", deep(45), "x.txt"))).toBe(join(work, "protected", deep(45), "x.txt"));
		expect(realPath(join(work, "escape", deep(45)))).toBe(join(outside, deep(45)));
	});

	it.each([
		["45-level nonexistent path under a protected dir", () => `protected/${deep(45)}/x.txt`],
		["45-level nonexistent path under the protected run dir (absolute)", () => join(run, deep(45), "octopi-run.json")],
		["symlink loop under a protected dir", () => "protected/loop-c"],
		["child of a symlink loop under a protected dir", () => "protected/loop-c/child.txt"],
		["symlink loop inside a root", () => "loop-a"],
		["child of a symlink loop inside a root", () => "loop-a/child.txt"],
		["malformed file:// URL (remote host)", () => "file://remote-host/etc/passwd"],
		["malformed file:// URL (encoded slash)", () => "file:///tmp/a%2Fb"],
		["malformed file:// URL (unparseable)", () => "file://[bad"],
	])("write: %s → deny [autonomy:true]", async (_row, path) => {
		for (const tool of ["write", "edit", "save_shot"]) {
			const input = tool === "save_shot" ? { to: path() } : { path: path(), content: "", edits: [] };
			const h = harness(policy({ autonomy: true }));
			const r = await h.call(tool, input, "w");
			expect(r?.block, `${tool} ${path()}`).toBe(true);
			expect(h.asks).toEqual([]);
			expect(h.events.map((e) => e.type)).toEqual(["gate_start", "gate_verdict"]);
		}
	});

	it("names the unresolvable path in the deny reason", async () => {
		const h = harness(policy({ autonomy: true }));
		expect(await h.call("write", { path: "loop-a", content: "" }, "w")).toEqual({
			block: true,
			reason: "unresolvable path: write may not modify loop-a (it cannot be resolved)",
		});
	});

	it("a 45-level nonexistent path inside a root is still writable", async () => {
		expect(await harness(policy()).outcome("write", { path: `src/${deep(45)}/x.txt`, content: "" })).toBe("allow");
	});

	it("a malformed file:// read does not throw: it is outside the run's folders", async () => {
		const h = harness(policy());
		expect(await h.outcome("read", { path: "file://remote-host/etc/passwd" })).toBe("ask");
		expect(h.asks[0]?.reason).toBe("file://remote-host/etc/passwd is outside the run's folders");
		expect(await harness(policy({ profile: "untrusted" })).outcome("read", { path: "file://remote-host/etc/passwd" })).toBe("deny");
	});

	it("resolveToolPath returns null for malformed file:// URLs and resolves valid ones", () => {
		expect(resolveToolPath("file://remote-host/etc/passwd", work)).toBeNull();
		expect(resolveToolPath("file://[bad", work)).toBeNull();
		expect(resolveToolPath("file:///tmp/a%2Fb", work)).toBeNull();
		expect(resolveToolPath("file:///tmp/x.txt", work)).toBe("/tmp/x.txt");
		expect(resolveToolPath("file://localhost/tmp/x.txt", work)).toBe("/tmp/x.txt");
	});
});

describe("classify", () => {
	it("returns undefined for unknown tools", () => {
		expect(classifyTool("nope", {}, { appTools: new Set(), packTools: new Map() })).toBeUndefined();
	});

	it("does not path-parse bash", () => {
		expect(classifyTool("bash", { command: "cat /etc/passwd" }, { appTools: new Set(), packTools: new Map() })?.paths).toEqual([]);
	});

	it("bounds summaries to one short line", () => {
		const s = summarizeTool("bash", { command: `echo ${"y".repeat(500)}\nrm -rf /` });
		expect(s.length).toBeLessThanOrEqual(160);
		expect(s).not.toContain("\n");
	});
});
