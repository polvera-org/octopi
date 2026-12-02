import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeProtocolError, BridgeTransportError, PolvoClient } from "../../src/extension/polvo-bridge/client.ts";
import { BUILTIN_TOOL_NAMES, PERMISSION_TOOL, WAIT_TOOL } from "../../src/extension/polvo-bridge/constants.ts";
import { BridgeDiscoveryError, discoverTools } from "../../src/extension/polvo-bridge/discover.ts";
import { guidelinesFor, promptSnippetOf, TOOL_GUIDELINES } from "../../src/extension/polvo-bridge/guidelines.ts";
import { type AppToolDetails, callWithHold, MAX_RESULT_BYTES, mapContent, pendingOf, truncateMiddle } from "../../src/extension/polvo-bridge/hold.ts";
import { createPolvoBridgeExtension } from "../../src/extension/polvo-bridge/index.ts";
import { DELEGATE_FINAL_TEXT, FakePolvoProxy, POLVO_TOOLS, type ProxyTool } from "../support/fake-polvo-proxy.ts";

const noSleep = async () => {};
const PERMISSION_DEF: ProxyTool = { name: PERMISSION_TOOL, description: "Asks the owner.", inputSchema: { type: "object", properties: {} } };

let proxy: FakePolvoProxy;
let client: PolvoClient;

async function startProxy(tools?: unknown[]): Promise<void> {
	await proxy?.stop();
	proxy = new FakePolvoProxy(tools as ProxyTool[] | undefined);
	await proxy.start();
	client = new PolvoClient({ url: proxy.url, token: proxy.token });
}

beforeEach(async () => {
	proxy = new FakePolvoProxy([...POLVO_TOOLS, PERMISSION_DEF]);
	await proxy.start();
	client = new PolvoClient({ url: proxy.url, token: proxy.token });
});
afterEach(async () => proxy.stop());

/** Captures `registerTool` calls; the bridge uses nothing else of pi. */
function fakePi(): { pi: ExtensionAPI; tools: ToolDefinition[] } {
	const tools: ToolDefinition[] = [];
	const pi = { registerTool: (t: ToolDefinition) => void tools.push(t) } as unknown as ExtensionAPI;
	return { pi, tools };
}

function updatesCollector<T = AppToolDetails>() {
	const updates: AgentToolResult<T>[] = [];
	return { updates, onUpdate: (u: AgentToolResult<T>) => void updates.push(u) };
}

describe("constants", () => {
	it("match the proxy's internal tools and pi's built-ins", () => {
		expect(WAIT_TOOL).toBe("wait");
		expect(PERMISSION_TOOL).toBe("permission");
		expect([...BUILTIN_TOOL_NAMES].sort()).toEqual(["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);
	});
});

describe("client", () => {
	it("posts bare JSON-RPC with the in-memory Bearer token, never initialize", async () => {
		const before = { ...process.env };
		await client.listTools();
		expect(proxy.requests).toHaveLength(1);
		expect(proxy.requests[0]).toMatchObject({ method: "POST", rpcMethod: "tools/list", status: 200 });
		expect(proxy.requests[0]?.headers.authorization).toBe(`Bearer ${proxy.token}`);
		expect(proxy.requests[0]?.body).toMatchObject({ jsonrpc: "2.0", method: "tools/list", params: {} });
		expect(process.env).toEqual(before);
		expect(Object.values(process.env)).not.toContain(proxy.token);
	});

	it("classifies 5xx and network failures as transport errors, 4xx and JSON-RPC errors as protocol errors", async () => {
		proxy.failWith.push(503);
		await expect(client.listTools()).rejects.toBeInstanceOf(BridgeTransportError);
		proxy.dropConnections = 1;
		await expect(client.listTools()).rejects.toBeInstanceOf(BridgeTransportError);
		proxy.failWith.push(401);
		await expect(client.listTools()).rejects.toMatchObject({ name: "BridgeProtocolError", status: 401 });
		await expect(client.rpc("nope/method", {})).rejects.toThrow(/method not found/);
		await expect(new PolvoClient({ url: "http://127.0.0.1:9/mcp", token: "t" }).listTools()).rejects.toBeInstanceOf(BridgeTransportError);
	});

	it("rejects a result that is not a JSON-RPC object", async () => {
		const fetchStub: typeof fetch = async () => new Response("not json", { status: 200 });
		await expect(new PolvoClient({ url: "http://x/mcp", token: "t", fetch: fetchStub }).listTools()).rejects.toBeInstanceOf(BridgeProtocolError);
		const noResult: typeof fetch = async () => Response.json({ jsonrpc: "2.0", id: 1 });
		await expect(new PolvoClient({ url: "http://x/mcp", token: "t", fetch: noResult }).listTools()).rejects.toThrow(/no result/);
	});

	it("throws the abort reason when the signal fires mid-request", async () => {
		proxy.waitDelayMs = 5_000;
		const ctrl = new AbortController();
		const call = client.callTool(WAIT_TOOL, { handle: "h1" }, ctrl.signal);
		setTimeout(() => ctrl.abort(new Error("run aborted")), 20);
		await expect(call).rejects.toThrow("run aborted");
	});
});

describe("discoverTools", () => {
	it("returns the tools sorted by name without wait and permission", async () => {
		const tools = await discoverTools(client);
		expect(tools.map((t) => t.name)).toEqual(["delegate", "search_web"]);
		expect(tools.find((t) => t.name === "delegate")?.inputSchema).toEqual(POLVO_TOOLS.find((t) => t.name === "delegate")?.inputSchema);
	});

	it("is a single stateless tools/list on success", async () => {
		await discoverTools(client);
		expect(proxy.requests.map((r) => r.rpcMethod)).toEqual(["tools/list"]);
	});

	it("fails fast on 401 without retrying", async () => {
		const bad = new PolvoClient({ url: proxy.url, token: "wrong" });
		const err = await discoverTools(bad, { sleep: noSleep }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(BridgeDiscoveryError);
		expect(err).toMatchObject({ code: "unauthorized" });
		expect(proxy.requests).toHaveLength(1);
	});

	it("retries transport failures 3 times with 250 ms / 1 s backoff, then fails as unreachable", async () => {
		proxy.failWith.push(503, 502, 500);
		const slept: number[] = [];
		const err = await discoverTools(client, { sleep: async (ms) => void slept.push(ms) }).catch((e: unknown) => e);
		expect(err).toMatchObject({ name: "BridgeDiscoveryError", code: "unreachable" });
		expect((err as Error).message).toMatch(/after 3 attempts/);
		expect(proxy.requests).toHaveLength(3);
		expect(slept).toEqual([250, 1000]);
	});

	it("recovers when a retry succeeds", async () => {
		proxy.dropConnections = 2;
		const tools = await discoverTools(client, { sleep: noSleep });
		expect(tools.map((t) => t.name)).toEqual(["delegate", "search_web"]);
		expect(proxy.requests).toHaveLength(3);
	});

	it("fails as unreachable when the proxy is not listening", async () => {
		const dead = new PolvoClient({ url: "http://127.0.0.1:9/mcp", token: "t" });
		await expect(discoverTools(dead, { sleep: noSleep })).rejects.toMatchObject({ code: "unreachable" });
	});

	it("times out each attempt", async () => {
		const hang: typeof fetch = (_url, init) =>
			new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
		const slow = new PolvoClient({ url: "http://x/mcp", token: "t", fetch: hang });
		const err = await discoverTools(slow, { timeoutMs: 20, sleep: noSleep }).catch((e: unknown) => e);
		expect(err).toMatchObject({ code: "unreachable" });
		expect((err as Error).message).toMatch(/timed out after 20 ms/);
	});

	it("does not retry after the caller aborts", async () => {
		const ctrl = new AbortController();
		ctrl.abort(new Error("startup aborted"));
		await expect(discoverTools(client, { signal: ctrl.signal, sleep: noSleep })).rejects.toThrow("startup aborted");
	});

	it("treats a tool named like a built-in as a fatal collision", async () => {
		await startProxy([...POLVO_TOOLS, { name: "bash", description: "x", inputSchema: { type: "object" } }]);
		await expect(discoverTools(client)).rejects.toMatchObject({ code: "collision", message: expect.stringContaining("bash") });
	});

	it("rejects malformed answers", async () => {
		for (const tools of [
			[{ name: "has space", inputSchema: { type: "object" } }],
			[{ name: "x", inputSchema: "object" }],
			[{ name: "x", description: 3, inputSchema: {} }],
			[
				{ name: "dup", inputSchema: {} },
				{ name: "dup", inputSchema: {} },
			],
			["search_web"],
		]) {
			await startProxy(tools);
			await expect(discoverTools(client)).rejects.toMatchObject({ code: "malformed" });
		}
		const noArray: typeof fetch = async () => Response.json({ jsonrpc: "2.0", id: 1, result: {} });
		await expect(discoverTools(new PolvoClient({ url: "http://x/mcp", token: "t", fetch: noArray }))).rejects.toMatchObject({ code: "malformed" });
	});

	it("fails when nothing is discovered but tools were expected", async () => {
		await startProxy([POLVO_TOOLS[2]]); // only `wait`
		await expect(discoverTools(client, { expectedToolNames: ["search_web"] })).rejects.toMatchObject({ code: "empty" });
		await expect(discoverTools(client)).resolves.toEqual([]);
	});
});

describe("pendingOf", () => {
	const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
	it("recognizes a hold with an optional note", () => {
		expect(pendingOf(text('{"status":"pending","handle":"h1"}'))).toEqual({ status: "pending", handle: "h1" });
		expect(pendingOf(text('{"status":"pending","handle":"h1","note":"Vero is reviewing"}'))).toEqual({ status: "pending", handle: "h1", note: "Vero is reviewing" });
	});
	it("ignores errors, final text, missing handles and multi-block results", () => {
		expect(pendingOf(text('{"status":"pending","handle":"h1"}', true))).toBeUndefined();
		expect(pendingOf(text("done"))).toBeUndefined();
		expect(pendingOf(text('{"status":"pending"}'))).toBeUndefined();
		expect(pendingOf(text('{"status":"done","handle":"h1"}'))).toBeUndefined();
		expect(pendingOf(text("null"))).toBeUndefined();
		expect(pendingOf({ content: [...text('{"status":"pending","handle":"h1"}').content, { type: "text", text: "more" }] })).toBeUndefined();
	});
});

describe("callWithHold", () => {
	it("returns a plain result with round 0", async () => {
		const r = await callWithHold(client, "search_web", { query: "octopus" }, undefined, undefined);
		expect(r).toEqual({
			content: [{ type: "text", text: 'results for "octopus": example.org/one, example.org/two' }],
			details: { origin: "app", tool: "search_web", rounds: 0 },
		});
	});

	it("holds through wait(handle), reporting each round with onUpdate", async () => {
		proxy.waitPendingRounds = 2;
		proxy.pendingNote = "Vero is reviewing";
		const { updates, onUpdate } = updatesCollector();
		const r = await callWithHold(client, "delegate", { agent: "vero", task: "review" }, undefined, onUpdate);
		expect(proxy.toolCalls.map((c) => [c.name, c.arguments])).toEqual([
			["delegate", { agent: "vero", task: "review" }],
			["wait", { handle: "h1" }],
			["wait", { handle: "h1" }],
			["wait", { handle: "h1" }],
		]);
		expect(updates).toEqual([1, 2, 3].map((rounds) => ({
			content: [{ type: "text", text: "Vero is reviewing" }],
			details: { origin: "app", tool: "delegate", rounds, handle: "h1" },
		})));
		expect(r).toEqual({ content: [{ type: "text", text: DELEGATE_FINAL_TEXT }], details: { origin: "app", tool: "delegate", rounds: 3, handle: "h1" } });
	});

	it("uses a default progress text when the hold has no note", async () => {
		const { updates, onUpdate } = updatesCollector();
		await callWithHold(client, "delegate", { agent: "a", task: "t" }, undefined, onUpdate);
		expect(updates[0]?.content).toEqual([{ type: "text", text: "waiting…" }]);
	});

	it("throws when the hold exceeds maxRounds", async () => {
		proxy.waitPendingRounds = 5;
		await expect(callWithHold(client, "delegate", { agent: "a", task: "t" }, undefined, undefined, { maxRounds: 2 })).rejects.toThrow(
			/still pending after 2 waits \(handle h1\)/,
		);
		expect(proxy.toolCalls.filter((c) => c.name === "wait")).toHaveLength(2);
	});

	it("throws the tool's error text so pi marks the call isError", async () => {
		proxy.handlers.set("boom", () => ({ content: [{ type: "text", text: "quota exceeded" }], isError: true }));
		await expect(callWithHold(client, "boom", {}, undefined, undefined)).rejects.toThrow("quota exceeded");
	});

	it("passes the signal to every call: aborting cancels the in-flight wait", async () => {
		proxy.waitDelayMs = 10_000;
		const ctrl = new AbortController();
		const { updates, onUpdate } = updatesCollector();
		const started = Date.now();
		const call = callWithHold(client, "delegate", { agent: "a", task: "t" }, ctrl.signal, (u) => {
			onUpdate(u);
			setTimeout(() => ctrl.abort(new Error("cancelled by owner")), 20);
		});
		await expect(call).rejects.toThrow("cancelled by owner");
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(updates).toHaveLength(1);
		expect(proxy.toolCalls.map((c) => c.name)).toEqual(["delegate", "wait"]);
	});

	it("retries a wait after transport errors, and gives up after 3 in a row", async () => {
		const pendingThenFail = (...statuses: number[]) => () => {
			proxy.failWith.push(...statuses);
			return { content: [{ type: "text", text: '{"status":"pending","handle":"h1"}' }] };
		};
		proxy.handlers.set("wait", () => ({ content: [{ type: "text", text: "finished" }] }));

		proxy.handlers.set("delegate", pendingThenFail(503, 502));
		const recovered = await callWithHold(client, "delegate", {}, undefined, undefined, { sleep: noSleep });
		expect(recovered.content).toEqual([{ type: "text", text: "finished" }]);
		expect(proxy.requests.map((r) => r.status)).toEqual([200, 503, 502, 200]);

		proxy.handlers.set("delegate", pendingThenFail(503, 503, 503));
		const before = proxy.requests.length;
		await expect(callWithHold(client, "delegate", {}, undefined, undefined, { sleep: noSleep })).rejects.toThrow(/failed 3 times in a row/);
		expect(proxy.requests.length - before).toBe(4); // delegate + 3 failed waits
	});

	it("does not retry a wait that the proxy refused", async () => {
		proxy.handlers.set("delegate", () => {
			proxy.failWith.push(401);
			return { content: [{ type: "text", text: '{"status":"pending","handle":"h1"}' }] };
		});
		await expect(callWithHold(client, "delegate", {}, undefined, undefined, { sleep: noSleep })).rejects.toBeInstanceOf(BridgeProtocolError);
	});

	it("truncates results over 100 KB in the middle with a marker", async () => {
		const big = `HEAD${"x".repeat(MAX_RESULT_BYTES * 2)}TAIL`;
		proxy.handlers.set("dump", () => ({ content: [{ type: "text", text: big }] }));
		const r = await callWithHold(client, "dump", {}, undefined, undefined);
		const text = (r.content[0] as { text: string }).text;
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_RESULT_BYTES);
		expect(text.startsWith("HEAD")).toBe(true);
		expect(text.endsWith("TAIL")).toBe(true);
		expect(text).toMatch(/\[… \d+ bytes of tool output truncated by octopi …\]/);
		expect(r.details.truncatedBytes).toBeGreaterThan(MAX_RESULT_BYTES);
	});

	it("keeps structured content and images", async () => {
		proxy.handlers.set("shot", () => ({
			content: [
				{ type: "text", text: "a screenshot" },
				{ type: "image", data: "iVBOR", mimeType: "image/png" },
			],
			structuredContent: { width: 10 },
		}));
		const r = await callWithHold(client, "shot", {}, undefined, undefined);
		expect(r.content).toEqual([
			{ type: "text", text: "a screenshot" },
			{ type: "image", data: "iVBOR", mimeType: "image/png" },
		]);
		expect(r.details.structured).toEqual({ width: 10 });
	});
});

describe("mapContent / truncateMiddle", () => {
	it("turns unknown block types into JSON text and falls back to structuredContent", () => {
		expect(mapContent({ content: [{ type: "resource", uri: "file:///a" }] }).content).toEqual([{ type: "text", text: '{"type":"resource","uri":"file:///a"}' }]);
		expect(mapContent({ content: [], structuredContent: { ok: 1 } }).content).toEqual([{ type: "text", text: '{"ok":1}' }]);
	});

	it("merges text blocks when truncating and keeps images after them", () => {
		const { content, truncatedBytes } = mapContent(
			{
				content: [
					{ type: "text", text: "a".repeat(80) },
					{ type: "image", data: "d", mimeType: "image/png" },
					{ type: "text", text: "b".repeat(80) },
				],
			},
			120,
		);
		expect(truncatedBytes).toBeGreaterThan(0);
		expect(content.map((c) => c.type)).toEqual(["text", "image"]);
	});

	it("never splits a multi-byte character", () => {
		const { text, cut } = truncateMiddle("é".repeat(200), 150);
		expect(text).not.toContain("�");
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(150);
		expect(text).toContain(`[… ${cut} bytes of tool output truncated by octopi …]`);
		expect(text.replace(/\n\n\[.*\]\n\n/s, "")).toMatch(/^é+$/);
		expect(truncateMiddle("short", 150)).toEqual({ text: "short", cut: 0 });
	});
});

describe("guidelines", () => {
	it("has static guidelines for the core Polvo tools and none for unknown ones", () => {
		for (const name of ["delegate", "search_web", "ask_web"]) expect(guidelinesFor(name).length).toBeGreaterThan(0);
		expect(guidelinesFor("unknown_tool")).toEqual([]);
		expect(guidelinesFor("constructor")).toEqual([]);
		const copy = guidelinesFor("delegate");
		copy.push("mutated");
		expect(TOOL_GUIDELINES.delegate).not.toContain("mutated");
	});

	it("derives the snippet from the first sentence, at most 140 chars", () => {
		expect(promptSnippetOf("Hands a task to another agent. Long calls answer pending.", "delegate")).toBe("Hands a task to another agent.");
		expect(promptSnippetOf("Searches  the\nweb", "search_web")).toBe("Searches the web");
		expect(promptSnippetOf("Version 1.2 is out! Next.", "x")).toBe("Version 1.2 is out!");
		expect(promptSnippetOf("", "x")).toBe("x");
		expect(promptSnippetOf(undefined, "x")).toBe("x");
		const long = promptSnippetOf(`${"word ".repeat(60)}end.`, "x");
		expect(long.length).toBeLessThanOrEqual(140);
		expect(long.endsWith("…")).toBe(true);
		expect(promptSnippetOf("y".repeat(300), "x")).toHaveLength(140);
	});
});

describe("createPolvoBridgeExtension", () => {
	it("registers each discovered tool unprefixed, with its schema verbatim, snippet, guidelines and app origin", async () => {
		const { pi, tools } = fakePi();
		let registered: ReadonlySet<string> | undefined;
		await createPolvoBridgeExtension({ url: proxy.url, token: proxy.token, onRegistered: (n) => (registered = n) })(pi);

		expect(tools.map((t) => t.name)).toEqual(["delegate", "search_web"]);
		expect([...(registered ?? [])]).toEqual(["delegate", "search_web"]);
		const delegate = tools[0]!;
		const polvo = POLVO_TOOLS.find((t) => t.name === "delegate")!;
		expect(JSON.parse(JSON.stringify(delegate.parameters))).toEqual(polvo.inputSchema);
		expect(delegate.description).toBe(polvo.description);
		expect(delegate.label).toBe("delegate");
		expect(delegate.promptSnippet).toBe("Hands a task to another agent.");
		expect(delegate.promptGuidelines).toEqual(TOOL_GUIDELINES.delegate);

		const { updates, onUpdate } = updatesCollector<unknown>();
		const result = await delegate.execute("call-1", { agent: "vero", task: "review" }, undefined, onUpdate, undefined as never);
		expect(result).toMatchObject({ content: [{ type: "text", text: DELEGATE_FINAL_TEXT }], details: { origin: "app", rounds: 2 } });
		expect(updates).toHaveLength(2);
	});

	it("honours holdMaxRounds", async () => {
		proxy.waitPendingRounds = 3;
		const { pi, tools } = fakePi();
		await createPolvoBridgeExtension({ url: proxy.url, token: proxy.token, holdMaxRounds: 1 })(pi);
		await expect(tools[0]!.execute("c", { agent: "a", task: "t" }, undefined, undefined, undefined as never)).rejects.toThrow(/pending after 1 waits/);
	});

	it("fails the factory (and registers nothing) when discovery fails", async () => {
		const { pi, tools } = fakePi();
		await expect(createPolvoBridgeExtension({ url: proxy.url, token: "wrong" })(pi)).rejects.toBeInstanceOf(BridgeDiscoveryError);
		expect(tools).toEqual([]);
	});

	it("uses the tool title as its label when the proxy sends one", async () => {
		await startProxy([{ ...POLVO_TOOLS[0], title: "Web search" }]);
		const { pi, tools } = fakePi();
		await createPolvoBridgeExtension({ url: proxy.url, token: proxy.token })(pi);
		expect(tools[0]?.label).toBe("Web search");
	});
});
