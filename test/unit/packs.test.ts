import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BrowserConnection, type CdpClient, createBrowserPack, findBrowser, MAX_PAGE_TEXT_BYTES, NO_BROWSER_MESSAGE } from "../../src/packs/browser.ts";
import { createDesktopPack, LIST_APPS_SCRIPT } from "../../src/packs/desktop.ts";
import type { OctopiPack, PackContext, PackTool } from "../../src/packs/interface.ts";
import { FakeCdpServer } from "../support/fake-cdp.ts";
import { boundText, type CommandRunner, type RunCommandOptions, runCommand } from "../../src/packs/process.ts";
import { createPack, createPacksExtension, defaultPackIds, listPackIds, PackError } from "../../src/packs/registry.ts";
import type { PermissionRequest } from "../../src/policy/broker.ts";
import { createGate, type GateEvent } from "../../src/policy/gate.ts";
import type { RunPolicy } from "../../src/protocol/run-config.ts";

let base: string;
beforeAll(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "octopi-packs-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function policy(over: Partial<RunPolicy> = {}): RunPolicy {
	return { permission: "edit", profile: "standard", network: true, autonomy: false, roots: [{ path: base, access: "rw" }], protectedPaths: [], ...over };
}

function packCtx(over: Partial<PackContext> = {}): PackContext {
	return { cwd: base, runDir: base, policy: policy(), options: {}, signal: new AbortController().signal, log: () => {}, ...over };
}

type AnyTool = ToolDefinition<any, any, any>;

function toolsOf(pack: OctopiPack, ctx: PackContext = packCtx()): Map<string, AnyTool> {
	return new Map(pack.tools(ctx).map((t) => [t.definition.name, t.definition]));
}

const call = (tool: AnyTool | undefined, params: Record<string, unknown> = {}, signal?: AbortSignal) =>
	tool!.execute("call-1", params, signal, undefined, {} as never) as Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>;

// A 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// ---------------------------------------------------------------------------

describe("registry", () => {
	it("lists the built-in packs and creates fresh instances", () => {
		expect(listPackIds()).toEqual(["desktop", "browser"]);
		const a = createPack("browser");
		expect(a.id).toBe("browser");
		expect(createPack("browser")).not.toBe(a);
		expect(createPack("desktop").id).toBe("desktop");
	});

	it("rejects unknown ids, including Object prototype names", () => {
		expect(() => createPack("nope")).toThrow(PackError);
		expect(() => createPack("toString")).toThrow(/unknown pack "toString"/);
	});

	it("enables the desktop pack by default on macOS only", () => {
		expect(defaultPackIds("darwin")).toEqual(["desktop", "browser"]);
		expect(defaultPackIds("linux")).toEqual(["browser"]);
	});
});

function fakePack(id: string, names: string[], extra: Partial<OctopiPack> = {}): OctopiPack {
	return {
		id,
		version: "1",
		tools: () =>
			names.map((name) => ({
				definition: { name, label: name, description: name, parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) },
				policy: { effect: "read" },
				stepKind: "web",
			})),
		...extra,
	};
}

describe("createPacksExtension", () => {
	let ctx: Omit<PackContext, "options">;
	beforeAll(() => {
		ctx = { cwd: base, runDir: base, policy: policy(), signal: new AbortController().signal, log: () => {} };
	});

	it("registers every pack tool through pi.registerTool and reports each one", () => {
		const registered: AnyTool[] = [];
		const reported: Array<[string, PackTool]> = [];
		const ext = createPacksExtension({
			packs: [{ id: "a" }, { id: "b", options: { k: 1 } }],
			ctx,
			create: (id) => fakePack(id, id === "a" ? ["a_one", "a_two"] : ["b_one"], id === "a" ? { guidelines: ["use a carefully"] } : {}),
			onRegistered: (name, tool) => reported.push([name, tool]),
		});
		expect(ext.tools.size).toBe(0); // nothing before pi runs the factory
		ext.factory({ registerTool: (t: AnyTool) => void registered.push(t) } as never);
		expect(registered.map((t) => t.name)).toEqual(["a_one", "a_two", "b_one"]);
		expect([...ext.tools.keys()]).toEqual(["a_one", "a_two", "b_one"]);
		expect(reported.map(([n, t]) => [n, t.stepKind])).toEqual([["a_one", "web"], ["a_two", "web"], ["b_one", "web"]]);
		// Pack guidelines ride on the pack's first tool only.
		expect(registered[0]!.promptGuidelines).toEqual(["use a carefully"]);
		expect(registered[1]!.promptGuidelines).toBeUndefined();
	});

	it("passes each pack its own options with the run context", () => {
		let seen: PackContext | undefined;
		const ext = createPacksExtension({ packs: [{ id: "a", options: { cdpUrl: "x" } }], ctx, create: () => ({ ...fakePack("a", []), tools: (c) => ((seen = c), []) }) });
		ext.factory({ registerTool: () => {} } as never);
		expect(seen).toMatchObject({ cwd: base, runDir: base, options: { cdpUrl: "x" } });
	});

	it("throws PackError for unknown or duplicate packs before pi starts", () => {
		expect(() => createPacksExtension({ packs: [{ id: "nope" }], ctx })).toThrow(PackError);
		expect(() => createPacksExtension({ packs: [{ id: "browser" }, { id: "browser" }], ctx })).toThrow(/enabled twice/);
	});

	it("refuses tool names that clash with built-ins, reserved names, or another pack", () => {
		const pi = { registerTool: () => {} } as never;
		expect(() => createPacksExtension({ packs: [{ id: "a" }], ctx, create: () => fakePack("a", ["bash"]) }).factory(pi)).toThrow(/already taken/);
		expect(() =>
			createPacksExtension({ packs: [{ id: "a" }], ctx, reservedNames: new Set(["delegate"]), create: () => fakePack("a", ["delegate"]) }).factory(pi),
		).toThrow(/already taken/);
		expect(() =>
			createPacksExtension({ packs: [{ id: "a" }, { id: "b" }], ctx, create: (id) => fakePack(id, ["same"]) }).factory(pi),
		).toThrow(/already taken/);
	});

	it("disposeAll calls every dispose once, survives a throwing or hanging pack", async () => {
		const calls: string[] = [];
		const logs: string[] = [];
		const ext = createPacksExtension({
			packs: [{ id: "a" }, { id: "b" }, { id: "c" }],
			ctx: { ...ctx, log: (m) => logs.push(m) },
			create: (id) =>
				fakePack(id, [], {
					dispose: async () => {
						calls.push(id);
						if (id === "b") throw new Error("boom");
						if (id === "c") await new Promise(() => {});
					},
				}),
		});
		const started = Date.now();
		await ext.disposeAll(50);
		await ext.disposeAll(50);
		expect(calls.sort()).toEqual(["a", "b", "c"]);
		expect(logs).toEqual(["pack b could not be disposed: boom"]);
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});

// ---------------------------------------------------------------------------

describe("gate enforcement for pack tools", () => {
	const packTools = new Map<string, PackTool>();
	beforeAll(() => {
		const ext = createPacksExtension({
			packs: [{ id: "desktop" }, { id: "browser" }],
			ctx: { cwd: base, runDir: base, policy: policy(), signal: new AbortController().signal, log: () => {} },
		});
		ext.factory({ registerTool: () => {} } as never);
		for (const [k, v] of ext.tools) packTools.set(k, v);
	});

	async function outcome(pol: RunPolicy, tool: string): Promise<{ result: "allow" | "deny" | "ask"; events: GateEvent[]; reason?: string }> {
		const asks: PermissionRequest[] = [];
		const events: GateEvent[] = [];
		const gate = createGate({
			cwd: base,
			policy: pol,
			appTools: new Set(),
			packTools,
			broker: { ask: async (req) => (asks.push(req), { decision: "allow" }) },
			emit: (e) => events.push(e),
		});
		const r = await gate.handler({ type: "tool_call", toolCallId: "c1", toolName: tool, input: {} } as ToolCallEvent);
		const result = asks.length > 0 ? "ask" : r?.block ? "deny" : "allow";
		return { result, events, ...(r?.reason ? { reason: r.reason } : {}) };
	}

	it.each([
		// [tool, policy, autonomy false, autonomy true]
		["desktop_list_apps", {}, "allow", "allow"],
		["desktop_screenshot", {}, "ask", "allow"],
		["desktop_clipboard_read", {}, "ask", "allow"],
		["desktop_open_app", {}, "ask", "allow"],
		["desktop_applescript", {}, "ask", "allow"],
		["desktop_clipboard_write", {}, "ask", "allow"],
		["browser_navigate", {}, "allow", "allow"],
		["browser_screenshot", {}, "allow", "allow"],
		["browser_text", {}, "allow", "allow"],
		["browser_click", {}, "ask", "allow"],
		["browser_type", {}, "ask", "allow"],
		["browser_eval", {}, "ask", "allow"],
		// read-only: exec and write are denied, reads and net still follow approval
		["desktop_applescript", { permission: "read" }, "deny", "deny"],
		["desktop_open_app", { permission: "read" }, "deny", "deny"],
		["desktop_clipboard_write", { permission: "read" }, "deny", "deny"],
		["desktop_list_apps", { permission: "read" }, "allow", "allow"],
		["desktop_screenshot", { permission: "read" }, "ask", "allow"],
		// untrusted: exec/write/net are denied, reads are not
		["browser_navigate", { profile: "untrusted" }, "deny", "deny"],
		["desktop_applescript", { profile: "untrusted" }, "deny", "deny"],
		["desktop_clipboard_write", { profile: "untrusted" }, "deny", "deny"],
		["desktop_list_apps", { profile: "untrusted" }, "allow", "allow"],
		// network off: every browser tool is denied
		["browser_navigate", { network: false }, "deny", "deny"],
		["browser_screenshot", { network: false }, "deny", "deny"],
		["browser_eval", { network: false }, "deny", "deny"],
		["desktop_list_apps", { network: false }, "allow", "allow"],
	] as const)("%s under %j → %s / autonomy %s", async (tool, over, manual, auto) => {
		expect((await outcome(policy({ ...over, autonomy: false }), tool)).result).toBe(manual);
		expect((await outcome(policy({ ...over, autonomy: true }), tool)).result).toBe(auto);
	});

	it("classifies browser tools as web steps and denies pack tools that were not enabled", async () => {
		const nav = await outcome(policy(), "browser_navigate");
		expect(nav.events[0]).toMatchObject({ type: "gate_start", toolName: "browser_navigate", stepKind: "web", origin: "harness" });
		const unknown = await outcome(policy({ autonomy: true }), "browser_teleport");
		expect(unknown.result).toBe("deny");
		expect(unknown.reason).toMatch(/unknown tool/);
	});
});

// ---------------------------------------------------------------------------

interface RunnerCall {
	cmd: string;
	args: readonly string[];
	opts: RunCommandOptions | undefined;
}

function fakeRunner(reply: (c: RunnerCall) => { stdout?: string; stderr?: string; code?: number } | void = () => {}): { run: CommandRunner; calls: RunnerCall[] } {
	const calls: RunnerCall[] = [];
	return {
		calls,
		run: async (cmd, args, opts) => {
			const c = { cmd, args, opts };
			calls.push(c);
			const r = reply(c) ?? {};
			return { stdout: Buffer.from(r.stdout ?? ""), stderr: r.stderr ?? "", code: r.code ?? 0 };
		},
	};
}

describe("desktop pack", () => {
	it("declares its six tools with the documented policies", () => {
		const tools = createDesktopPack({ platform: "darwin" }).tools(packCtx());
		expect(tools.map((t) => [t.definition.name, t.policy.effect, t.policy.approval])).toEqual([
			["desktop_screenshot", "read", "ask"],
			["desktop_list_apps", "read", "never"],
			["desktop_open_app", "exec", "ask"],
			["desktop_applescript", "exec", "ask"],
			["desktop_clipboard_read", "read", "ask"],
			["desktop_clipboard_write", "write", "ask"],
		]);
		for (const t of tools) expect(t.definition.promptSnippet).toBeTruthy();
	});

	it("screenshot: screencapture to a temp PNG, returned as an image block, temp file removed", async () => {
		const runDir = mkdtempSync(join(base, "run-"));
		const { run, calls } = fakeRunner((c) => void writeFileSync(c.args.at(-1)!, PNG));
		const tools = toolsOf(createDesktopPack({ run, platform: "darwin" }), packCtx({ runDir }));
		const r = await call(tools.get("desktop_screenshot"), { region: { x: 10, y: 20, width: 300, height: 200 }, display: 2 });
		expect(calls[0]!.cmd).toBe("screencapture");
		expect(calls[0]!.args.slice(0, -1)).toEqual(["-x", "-t", "png", "-R", "10,20,300,200", "-D", "2"]);
		expect(calls[0]!.args.at(-1)).toMatch(/desktop-[0-9a-f-]+\.png$/);
		expect(r.content[0]).toMatchObject({ type: "text", text: "Screenshot of region 300x200 at 10,20." });
		expect(r.content[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
		expect(readdirSync(join(runDir, "tmp"))).toEqual([]);
	});

	it("screenshot: removes the temp file when capture fails", async () => {
		const runDir = mkdtempSync(join(base, "run-"));
		const { run } = fakeRunner((c) => {
			writeFileSync(c.args.at(-1)!, "partial");
			return { code: 1, stderr: "could not create image from display" };
		});
		const tools = toolsOf(createDesktopPack({ run, platform: "darwin" }), packCtx({ runDir }));
		await expect(call(tools.get("desktop_screenshot"))).rejects.toThrow("screencapture exited with code 1: could not create image from display");
		expect(readdirSync(join(runDir, "tmp"))).toEqual([]);
	});

	it("list_apps runs a fixed AppleScript over stdin", async () => {
		const { run, calls } = fakeRunner(() => ({ stdout: "frontmost: Finder — Desktop\napps:\nFinder\nSafari\n" }));
		const r = await call(toolsOf(createDesktopPack({ run, platform: "darwin" })).get("desktop_list_apps"));
		expect(calls).toEqual([{ cmd: "osascript", args: ["-"], opts: { input: LIST_APPS_SCRIPT } }]);
		expect(r.content).toEqual([{ type: "text", text: "frontmost: Finder — Desktop\napps:\nFinder\nSafari" }]);
	});

	it("open_app passes the name as one argv entry and refuses option-like names", async () => {
		const { run, calls } = fakeRunner();
		const tools = toolsOf(createDesktopPack({ run, platform: "darwin" }));
		await call(tools.get("desktop_open_app"), { app: "Visual Studio Code; rm -rf ~" });
		expect(calls[0]).toMatchObject({ cmd: "open", args: ["-a", "Visual Studio Code; rm -rf ~"] });
		await expect(call(tools.get("desktop_open_app"), { app: "--args" })).rejects.toThrow(/not an app name/);
		expect(calls).toHaveLength(1);
	});

	it("applescript goes over stdin verbatim (quotes and $ are not escaped by a shell)", async () => {
		const script = `display dialog "it's $HOME \`id\`"`;
		const { run, calls } = fakeRunner(() => ({ stdout: "button returned:OK\n" }));
		const r = await call(toolsOf(createDesktopPack({ run, platform: "darwin" })).get("desktop_applescript"), { script });
		expect(calls[0]).toMatchObject({ cmd: "osascript", args: ["-"], opts: { input: script } });
		expect(r.content[0]!.text).toBe("button returned:OK");
	});

	it("clipboard: pbpaste reads (bounded), pbcopy writes over stdin", async () => {
		const big = "x".repeat(40 * 1024);
		const { run, calls } = fakeRunner((c) => (c.cmd === "pbpaste" ? { stdout: big } : undefined));
		const tools = toolsOf(createDesktopPack({ run, platform: "darwin" }));
		const read = await call(tools.get("desktop_clipboard_read"));
		expect(read.content[0]!.text).toMatch(/^x{32768}\n\[truncated: 40960 bytes/);
		await call(tools.get("desktop_clipboard_write"), { text: "hello 'world'" });
		expect(calls[1]).toMatchObject({ cmd: "pbcopy", args: [], opts: { input: "hello 'world'" } });
	});

	it("reports a failing program with its exit code and stderr", async () => {
		const { run } = fakeRunner(() => ({ code: 1, stderr: "execution error: Not authorized (-1743)\n" }));
		await expect(call(toolsOf(createDesktopPack({ run, platform: "darwin" })).get("desktop_applescript"), { script: "x" })).rejects.toThrow(
			"osascript exited with code 1: execution error: Not authorized (-1743)",
		);
	});

	it("fails every tool off macOS without running anything", async () => {
		const { run, calls } = fakeRunner();
		const tools = toolsOf(createDesktopPack({ run, platform: "linux" }));
		for (const [name, params] of [
			["desktop_screenshot", {}],
			["desktop_list_apps", {}],
			["desktop_open_app", { app: "Safari" }],
			["desktop_applescript", { script: "1" }],
			["desktop_clipboard_read", {}],
			["desktop_clipboard_write", { text: "x" }],
		] as const) {
			await expect(call(tools.get(name), params), name).rejects.toThrow("desktop pack requires macOS");
		}
		expect(calls).toEqual([]);
	});
});

describe("runCommand (the real runner)", () => {
	it("passes argv without a shell and feeds stdin", async () => {
		const r = await runCommand("cat", [], { input: "a $HOME `b`" });
		expect(r).toMatchObject({ code: 0, stderr: "" });
		expect(r.stdout.toString()).toBe("a $HOME `b`");
		const echo = await runCommand("echo", ["$HOME", ";", "ls"]);
		expect(echo.stdout.toString()).toBe("$HOME ; ls\n");
	});

	it("rejects a missing program, a timeout and an abort", async () => {
		await expect(runCommand("octopi-no-such-program", [])).rejects.toThrow("octopi-no-such-program was not found");
		await expect(runCommand("sleep", ["5"], { timeoutMs: 50 })).rejects.toThrow(/timed out/);
		const ac = new AbortController();
		const p = runCommand("sleep", ["5"], { signal: ac.signal });
		setTimeout(() => ac.abort(), 20);
		await expect(p).rejects.toThrow(/cancelled/);
	});

	it("boundText keeps short text and cuts long text on a character boundary", () => {
		expect(boundText("abc", 10)).toBe("abc");
		expect(boundText("ééé", 3)).toBe("é\n[truncated: 6 bytes, showing the first 3]");
	});
});

// ---------------------------------------------------------------------------

interface CdpCall {
	method: string;
	params: Record<string, unknown> | undefined;
	sessionId: string | undefined;
}

class FakeCdp implements CdpClient {
	readonly calls: CdpCall[] = [];
	closed = 0;
	private readonly listeners = new Set<{ method: string; fn: (params: Record<string, unknown>, sessionId: string | undefined) => void }>();
	/** Page.navigate fires `Page.loadEventFired` for its session at once unless this is false (tests fire it by hand). */
	autoLoad = true;
	/** `Runtime.evaluate` answers by expression (first matching prefix), else `{}`. */
	evals: Array<[RegExp, unknown]> = [];
	overrides = new Map<string, (params: Record<string, unknown> | undefined) => unknown>();

	async send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any> {
		this.calls.push({ method, params, sessionId });
		const o = this.overrides.get(method);
		if (o) return o(params);
		switch (method) {
			case "Target.createTarget":
				return { targetId: "T1" };
			case "Target.attachToTarget":
				return { sessionId: "S1" };
			case "Page.captureScreenshot":
				return { data: PNG.toString("base64") };
			case "Page.getLayoutMetrics":
				return { cssContentSize: { width: 1280, height: 40_000 } };
			case "Page.navigate":
				if (this.autoLoad) queueMicrotask(() => this.fire("Page.loadEventFired", sessionId));
				return { frameId: "F1", loaderId: "L1" };
			case "Runtime.evaluate": {
				const expr = String(params?.expression);
				const hit = this.evals.find(([re]) => re.test(expr));
				if (hit && hit[1] instanceof Error) return { exceptionDetails: { text: "Uncaught", exception: { description: hit[1].message } } };
				if (hit) return { result: { value: hit[1] } };
				if (expr === "document.readyState") return { result: { value: "complete" } };
				if (expr.includes("document.title")) return { result: { value: { title: "Example", url: "https://example.test/" } } };
				return { result: {} };
			}
			default:
				return {};
		}
	}

	on(method: string, fn: (params: Record<string, unknown>, sessionId: string | undefined) => void): () => void {
		const l = { method, fn };
		this.listeners.add(l);
		return () => this.listeners.delete(l);
	}

	fire(method: string, sessionId: string | undefined, params: Record<string, unknown> = {}): void {
		for (const l of [...this.listeners]) if (l.method === method) l.fn(params, sessionId);
	}

	listening(method: string): number {
		return [...this.listeners].filter((l) => l.method === method).length;
	}

	close(): void {
		this.closed++;
	}

	methods(): string[] {
		return this.calls.map((c) => c.method);
	}
}

function browserHarness(deps: { navigationTimeoutMs?: number } = {}) {
	const cdp = new FakeCdp();
	let connects = 0;
	let closes = 0;
	const pack = createBrowserPack({
		connect: async (): Promise<BrowserConnection> => {
			connects++;
			return { client: cdp, close: async () => void closes++ };
		},
		...deps,
	});
	const tools = toolsOf(pack);
	return { cdp, pack, tools, connects: () => connects, closes: () => closes };
}

describe("browser pack", () => {
	it("declares its six net tools as web steps with the documented approvals", () => {
		const tools = createBrowserPack().tools(packCtx());
		expect(tools.map((t) => [t.definition.name, t.policy.effect, t.stepKind, t.policy.approval])).toEqual([
			["browser_navigate", "net", "web", "never"],
			["browser_screenshot", "net", "web", "never"],
			["browser_text", "net", "web", "never"],
			["browser_click", "net", "web", "ask"],
			["browser_type", "net", "web", "ask"],
			["browser_eval", "net", "web", "ask"],
		]);
	});

	it("connects lazily on the first call and opens one tab for the run", async () => {
		const h = browserHarness();
		expect(h.connects()).toBe(0);
		const r = await call(h.tools.get("browser_navigate"), { url: "https://example.test" });
		await call(h.tools.get("browser_text"));
		expect(h.connects()).toBe(1);
		expect(h.cdp.methods().slice(0, 5)).toEqual(["Target.createTarget", "Target.attachToTarget", "Page.enable", "Emulation.setDeviceMetricsOverride", "Page.navigate"]);
		expect(h.cdp.calls.filter((c) => c.method === "Target.createTarget")).toHaveLength(1);
		expect(h.cdp.calls.find((c) => c.method === "Page.navigate")).toEqual({ method: "Page.navigate", params: { url: "https://example.test/" }, sessionId: "S1" });
		expect(r.content).toEqual([{ type: "text", text: "Opened https://example.test/ — Example" }]);
	});

	it("navigate refuses non-web URLs and reports navigation errors", async () => {
		const h = browserHarness();
		await expect(call(h.tools.get("browser_navigate"), { url: "file:///etc/passwd" })).rejects.toThrow(/http\(s\) URLs only/);
		await expect(call(h.tools.get("browser_navigate"), { url: "not a url" })).rejects.toThrow(/not a URL/);
		expect(h.connects()).toBe(0);
		h.cdp.overrides.set("Page.navigate", () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }));
		await expect(call(h.tools.get("browser_navigate"), { url: "https://nowhere.test" })).rejects.toThrow("cannot open https://nowhere.test/: net::ERR_NAME_NOT_RESOLVED");
	});

	// Vero review: polling `document.readyState` right after Page.navigate saw the old document's "complete".
	it("navigate waits for this tab's Page.loadEventFired before reading the page, without polling readyState", async () => {
		const h = browserHarness();
		h.cdp.autoLoad = false;
		let settled = false;
		const p = call(h.tools.get("browser_navigate"), { url: "https://example.test" }).finally(() => (settled = true));
		while (!h.cdp.methods().includes("Page.navigate")) await new Promise((r) => setTimeout(r, 1));
		await new Promise((r) => setTimeout(r, 30));
		h.cdp.fire("Page.loadEventFired", "OTHER-SESSION");
		h.cdp.fire("Page.frameNavigated", "S1");
		await new Promise((r) => setTimeout(r, 30));
		expect(settled).toBe(false);
		expect(h.cdp.calls.filter((c) => c.method === "Runtime.evaluate")).toEqual([]);
		h.cdp.fire("Page.loadEventFired", "S1");
		expect((await p).content).toEqual([{ type: "text", text: "Opened https://example.test/ — Example" }]);
		expect(h.cdp.calls.filter((c) => c.method === "Runtime.evaluate").map((c) => c.params!.expression)).not.toContain("document.readyState");
		expect(h.cdp.methods().filter((m) => m === "Page.enable")).toHaveLength(1);
		expect(h.cdp.listening("Page.loadEventFired")).toBe(0);
	});

	it("navigate does not wait for a load event after a same-document navigation (no loaderId)", async () => {
		const h = browserHarness();
		h.cdp.overrides.set("Page.navigate", () => ({ frameId: "F1" }));
		await call(h.tools.get("browser_navigate"), { url: "https://example.test/#part" });
		expect(h.cdp.listening("Page.loadEventFired")).toBe(0);
	});

	it("navigate carries on when the page never fires load (timeout)", async () => {
		const h = browserHarness({ navigationTimeoutMs: 50 });
		h.cdp.autoLoad = false;
		const started = Date.now();
		expect((await call(h.tools.get("browser_navigate"), { url: "https://slow.test" })).content[0]!.text).toBe("Opened https://example.test/ — Example");
		expect(Date.now() - started).toBeGreaterThanOrEqual(45);
		expect(h.cdp.listening("Page.loadEventFired")).toBe(0);
	});

	it("navigate retries reading the page while a redirect destroys the execution context", async () => {
		const h = browserHarness();
		let fails = 2;
		h.cdp.overrides.set("Runtime.evaluate", (params) => {
			if (String(params?.expression).includes("document.title") && fails-- > 0) throw new Error("Runtime.evaluate: Execution context was destroyed.");
			return { result: { value: { title: "After", url: "https://example.test/next" } } };
		});
		expect((await call(h.tools.get("browser_navigate"), { url: "https://example.test" })).content[0]!.text).toBe("Opened https://example.test/next — After");
		expect(h.cdp.calls.filter((c) => c.method === "Runtime.evaluate")).toHaveLength(3);
	});

	it("navigate gives up on a context that keeps being destroyed, and does not retry other errors", async () => {
		const h = browserHarness();
		h.cdp.overrides.set("Runtime.evaluate", () => {
			throw new Error("Runtime.evaluate: Execution context was destroyed.");
		});
		await expect(call(h.tools.get("browser_navigate"), { url: "https://example.test" })).rejects.toThrow("Execution context was destroyed");
		const other = browserHarness();
		other.cdp.overrides.set("Runtime.evaluate", () => {
			throw new Error("Runtime.evaluate: Target closed");
		});
		await expect(call(other.tools.get("browser_navigate"), { url: "https://example.test" })).rejects.toThrow("Target closed");
		expect(other.cdp.calls.filter((c) => c.method === "Runtime.evaluate")).toHaveLength(1);
	});

	it("an abort while waiting for the load event rejects and stops listening", async () => {
		const h = browserHarness();
		h.cdp.autoLoad = false;
		const ac = new AbortController();
		const p = call(h.tools.get("browser_navigate"), { url: "https://example.test" }, ac.signal);
		while (!h.cdp.methods().includes("Page.navigate")) await new Promise((r) => setTimeout(r, 1));
		ac.abort();
		await expect(p).rejects.toThrow("cancelled");
		expect(h.cdp.listening("Page.loadEventFired")).toBe(0);
	});

	it("screenshot returns a PNG image block; fullPage clips to the content size (capped)", async () => {
		const h = browserHarness();
		const r = await call(h.tools.get("browser_screenshot"), { fullPage: true });
		expect(r.content[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
		expect(h.cdp.calls.find((c) => c.method === "Page.captureScreenshot")!.params).toEqual({
			format: "png",
			captureBeyondViewport: true,
			clip: { x: 0, y: 0, width: 1280, height: 16_384, scale: 1 },
		});
	});

	it("text is bounded to 32 KB", async () => {
		const h = browserHarness();
		h.cdp.evals.push([/innerText/, "y".repeat(MAX_PAGE_TEXT_BYTES + 100)]);
		const r = await call(h.tools.get("browser_text"));
		expect(r.content[0]!.text!.startsWith("y".repeat(MAX_PAGE_TEXT_BYTES) + "\n[truncated")).toBe(true);
	});

	it("click by selector clicks the element's centre; by point uses x/y; needs one of them", async () => {
		const h = browserHarness();
		h.cdp.evals.push([/querySelector\("#go"\)/, { x: 100, y: 50 }], [/querySelector\("#missing"\)/, null]);
		await call(h.tools.get("browser_click"), { selector: "#go" });
		const mouse = h.cdp.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => [c.params!.type, c.params!.x, c.params!.y]);
		expect(mouse).toEqual([["mouseMoved", 100, 50], ["mousePressed", 100, 50], ["mouseReleased", 100, 50]]);
		await call(h.tools.get("browser_click"), { x: 5, y: 6 });
		expect(h.cdp.calls.at(-1)!.params).toMatchObject({ type: "mouseReleased", x: 5, y: 6 });
		await expect(call(h.tools.get("browser_click"), { selector: "#missing" })).rejects.toThrow('no element matches "#missing"');
		await expect(call(h.tools.get("browser_click"), { x: 5 })).rejects.toThrow(/needs a selector, or both x and y/);
	});

	it("selectors are embedded as JSON string literals", async () => {
		const h = browserHarness();
		h.cdp.evals.push([/querySelector/, { x: 1, y: 1 }]);
		await call(h.tools.get("browser_click"), { selector: `a"); alert(1); ("` });
		const expr = String(h.cdp.calls.find((c) => c.method === "Runtime.evaluate")!.params!.expression);
		expect(expr).toContain(`document.querySelector(${JSON.stringify(`a"); alert(1); ("`)})`);
	});

	it("type focuses the selector, inserts the text and can press Enter", async () => {
		const h = browserHarness();
		h.cdp.evals.push([/querySelector\("input\[name=q\]"\)/, true]);
		const r = await call(h.tools.get("browser_type"), { selector: "input[name=q]", text: "octopi", pressEnter: true });
		const tail = h.cdp.calls.slice(-3);
		expect(tail.map((c) => [c.method, c.params!.type ?? c.params!.text])).toEqual([
			["Input.insertText", "octopi"],
			["Input.dispatchKeyEvent", "keyDown"],
			["Input.dispatchKeyEvent", "keyUp"],
		]);
		expect(r.content[0]!.text).toBe("Typed 6 characters into input[name=q] and pressed Enter.");
	});

	it("eval returns the JSON value and surfaces page exceptions", async () => {
		const h = browserHarness();
		h.cdp.evals.push([/^1 \+ 1$/, 2], [/^boom\(\)$/, new Error("ReferenceError: boom is not defined")]);
		expect((await call(h.tools.get("browser_eval"), { expression: "1 + 1" })).content[0]!.text).toBe("2");
		await expect(call(h.tools.get("browser_eval"), { expression: "boom()" })).rejects.toThrow("ReferenceError: boom is not defined");
		const ev = h.cdp.calls.find((c) => c.method === "Runtime.evaluate" && c.params!.expression === "1 + 1")!;
		expect(ev.params).toMatchObject({ returnByValue: true, awaitPromise: true });
	});

	it("a failed connection is retried on the next call", async () => {
		let attempts = 0;
		const cdp = new FakeCdp();
		const pack = createBrowserPack({
			connect: async () => {
				if (++attempts === 1) throw new Error("no Chrome or Chromium browser was found");
				return { client: cdp, close: async () => {} };
			},
		});
		const tools = toolsOf(pack);
		await expect(call(tools.get("browser_text"))).rejects.toThrow(/no Chrome/);
		await call(tools.get("browser_text"));
		expect(attempts).toBe(2);
	});

	it("an aborted call rejects without waiting for the browser", async () => {
		const pack = createBrowserPack({ connect: () => new Promise(() => {}) });
		const ac = new AbortController();
		const p = call(toolsOf(pack).get("browser_text"), {}, ac.signal);
		ac.abort();
		await expect(p).rejects.toThrow("cancelled");
	});

	it("dispose closes the connection once; later calls fail; never-used packs dispose cleanly", async () => {
		const h = browserHarness();
		await call(h.tools.get("browser_text"));
		await h.pack.dispose!();
		await h.pack.dispose!();
		expect(h.closes()).toBe(1);
		await expect(call(h.tools.get("browser_text"))).rejects.toThrow("the browser was closed");
		const unused = browserHarness();
		await unused.pack.dispose!();
		expect(unused.connects()).toBe(0);
	});

	it("findBrowser prefers the macOS app bundles, then PATH", () => {
		const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
		expect(findBrowser("darwin", { PATH: "/usr/bin" }, (p) => p === mac)).toBe(mac);
		expect(findBrowser("linux", { PATH: "/opt/x:/usr/bin" }, (p) => p === "/usr/bin/chromium")).toBe("/usr/bin/chromium");
		expect(findBrowser("linux", { PATH: "/usr/bin" }, (p) => p === mac)).toBeUndefined();
		expect(findBrowser("linux", {}, () => false)).toBeUndefined();
	});
});

describe("browser pack over a real WebSocket (fake DevTools endpoint)", () => {
	it("connects through /json/version, drives the tab, ignores events, and closes the socket on dispose", async () => {
		const server = new FakeCdpServer((msg) => {
			switch (msg.method) {
				case "Target.createTarget":
					return { result: { targetId: "T9" } };
				case "Target.attachToTarget":
					return { result: { sessionId: "S9" } };
				case "Runtime.evaluate": {
					const e = String(msg.params?.expression);
					if (e === "document.readyState") return { result: { result: { value: "complete" } } };
					if (e.includes("document.title")) return { result: { result: { value: { title: "Big", url: "http://127.0.0.1/" } } } };
					return { result: { result: { value: "z".repeat(70_000) } } }; // > 64 KiB frame
				}
				case "Page.navigate":
					return { error: { message: "Cannot navigate to invalid URL" } };
				default:
					return { result: {} };
			}
		});
		await server.start();
		try {
			const pack = createBrowserPack();
			const tools = toolsOf(pack, packCtx({ options: { cdpUrl: server.httpUrl } }));
			const text = await call(tools.get("browser_text"));
			expect(text.content[0]!.text).toMatch(/^z{32768}\n\[truncated: 70000 bytes/);
			await expect(call(tools.get("browser_navigate"), { url: "http://127.0.0.1/" })).rejects.toThrow("Page.navigate: Cannot navigate to invalid URL");
			expect(server.received.slice(0, 2).map((m) => [m.method, m.sessionId])).toEqual([
				["Target.createTarget", undefined],
				["Target.attachToTarget", undefined],
			]);
			expect(server.received.slice(2).every((m) => m.sessionId === "S9")).toBe(true);
			expect(server.sockets.size).toBe(1);
			await pack.dispose!();
			await new Promise((r) => setTimeout(r, 100));
			expect(server.closedByClient).toBe(1);
		} finally {
			await server.stop();
		}
	});

	it("navigate completes on the Page.loadEventFired the endpoint sends for the tab's session", async () => {
		const server = new FakeCdpServer((msg) => {
			switch (msg.method) {
				case "Target.createTarget":
					return { result: { targetId: "T9" } };
				case "Target.attachToTarget":
					return { result: { sessionId: "S9" } };
				case "Page.navigate":
					return {
						result: { frameId: "F9", loaderId: "L9" },
						events: [
							{ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "OTHER" },
							{ method: "Page.loadEventFired", params: { timestamp: 2 }, sessionId: "S9" },
						],
					};
				case "Runtime.evaluate":
					return { result: { result: { value: { title: "Loaded", url: "http://127.0.0.1/" } } } };
				default:
					return { result: {} };
			}
		});
		await server.start();
		const pack = createBrowserPack({ navigationTimeoutMs: 5_000 });
		try {
			const tools = toolsOf(pack, packCtx({ options: { cdpUrl: server.httpUrl } }));
			const started = Date.now();
			expect((await call(tools.get("browser_navigate"), { url: "http://127.0.0.1/" })).content[0]!.text).toBe("Opened http://127.0.0.1/ — Loaded");
			expect(Date.now() - started).toBeLessThan(4_000);
			expect(server.received.filter((m) => m.method === "Runtime.evaluate").map((m) => m.params?.expression)).not.toContain("document.readyState");
		} finally {
			await pack.dispose!();
			await server.stop();
		}
	});

	it("reports an unreachable DevTools address and a bad ws:// URL clearly", async () => {
		const closed = new FakeCdpServer(() => ({}));
		await closed.start();
		const url = closed.httpUrl;
		await closed.stop();
		const viaHttp = toolsOf(createBrowserPack(), packCtx({ options: { cdpUrl: url } }));
		await expect(call(viaHttp.get("browser_text"))).rejects.toThrow(`cannot reach the browser's DevTools address ${url}: ECONNREFUSED`);
		const viaWs = toolsOf(createBrowserPack(), packCtx({ options: { cdpUrl: url.replace("http", "ws") } }));
		await expect(call(viaWs.get("browser_text"))).rejects.toThrow(/cannot reach the browser at ws:/);
	});
});

describe.skipIf(process.platform === "win32")("browser pack: starting a local browser", () => {
	const saved = { PATH: process.env.PATH, OCTOPI_BROWSER_CDP_URL: process.env.OCTOPI_BROWSER_CDP_URL };
	afterAll(() => {
		process.env.PATH = saved.PATH;
		if (saved.OCTOPI_BROWSER_CDP_URL === undefined) delete process.env.OCTOPI_BROWSER_CDP_URL;
		else process.env.OCTOPI_BROWSER_CDP_URL = saved.OCTOPI_BROWSER_CDP_URL;
	});

	it("says how to fix it when no browser is installed", async () => {
		delete process.env.OCTOPI_BROWSER_CDP_URL;
		process.env.PATH = mkdtempSync(join(base, "empty-path-"));
		const tools = toolsOf(createBrowserPack(), packCtx({ runDir: mkdtempSync(join(base, "run-")) }));
		await expect(call(tools.get("browser_text"))).rejects.toThrow(NO_BROWSER_MESSAGE);
	});

	it("spawns it headless with a run-local profile, connects, and kills it and removes the profile on dispose", async () => {
		const server = new FakeCdpServer((msg) =>
			msg.method === "Target.createTarget" ? { result: { targetId: "T" } } : msg.method === "Target.attachToTarget" ? { result: { sessionId: "S" } } : { result: { result: { value: "hi" } } },
		);
		await server.start();
		const bin = mkdtempSync(join(base, "bin-"));
		const runDir = mkdtempSync(join(base, "run-"));
		const argsFile = join(runDir, "argv.txt");
		const pidFile = join(runDir, "pid.txt");
		// A stand-in browser: records argv and pid, creates the profile, announces DevTools on stderr like Chrome, then waits.
		writeFileSync(
			join(bin, "chromium"),
			`#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\necho $$ > '${pidFile}'\nmkdir -p '${join(runDir, "browser-profile")}'\necho "DevTools listening on ${server.wsUrl}" >&2\nexec sleep 30\n`,
		);
		chmodSync(join(bin, "chromium"), 0o755);
		delete process.env.OCTOPI_BROWSER_CDP_URL;
		process.env.PATH = `${bin}:/usr/bin:/bin`;
		const logs: string[] = [];
		const pack = createBrowserPack();
		try {
			const tools = toolsOf(pack, packCtx({ runDir, log: (m) => logs.push(m) }));
			expect((await call(tools.get("browser_text"))).content[0]!.text).toBe("hi");
			expect(logs).toEqual([`starting ${join(bin, "chromium")}`]);
			const argv = readFileSync(argsFile, "utf8").trim().split("\n");
			expect(argv).toEqual([
				"--headless=new",
				"--remote-debugging-port=0",
				`--user-data-dir=${join(runDir, "browser-profile")}`,
				"--no-first-run",
				"--no-default-browser-check",
				"about:blank",
			]);
			const pid = Number(readFileSync(pidFile, "utf8"));
			expect(() => process.kill(pid, 0)).not.toThrow();
			await pack.dispose!();
			expect(() => process.kill(pid, 0)).toThrow();
			expect(existsSync(join(runDir, "browser-profile"))).toBe(false);
		} finally {
			await pack.dispose!();
			await server.stop();
		}
	});
	// Vero review: a pipe nobody reads fills up and blocks a chatty headless Chrome (macOS).
	it("keeps draining the browser's stderr after DevTools is ready", async () => {
		const server = new FakeCdpServer((msg) =>
			msg.method === "Target.createTarget" ? { result: { targetId: "T" } } : msg.method === "Target.attachToTarget" ? { result: { sessionId: "S" } } : { result: { result: { value: "hi" } } },
		);
		await server.start();
		const bin = mkdtempSync(join(base, "bin-"));
		const runDir = mkdtempSync(join(base, "run-"));
		const marker = join(runDir, "drained.txt");
		// Announces DevTools, then writes 4 MiB to stderr (far beyond any pipe buffer) before it can mark itself done.
		writeFileSync(
			join(bin, "chromium"),
			`#!/bin/sh\necho "DevTools listening on ${server.wsUrl}" >&2\nsleep 0.2\nhead -c 4194304 /dev/zero >&2\ntouch '${marker}'\nexec sleep 30\n`,
		);
		chmodSync(join(bin, "chromium"), 0o755);
		delete process.env.OCTOPI_BROWSER_CDP_URL;
		process.env.PATH = `${bin}:/usr/bin:/bin`;
		const pack = createBrowserPack();
		try {
			const tools = toolsOf(pack, packCtx({ runDir }));
			expect((await call(tools.get("browser_text"))).content[0]!.text).toBe("hi");
			const deadline = Date.now() + 5_000;
			while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
			expect(existsSync(marker)).toBe(true);
		} finally {
			await pack.dispose!();
			await server.stop();
		}
	});
});
