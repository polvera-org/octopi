/**
 * The Polvo tool-proxy mock must be faithful to polvo-bot's `POST /mcp`
 * contract, or assumptions #5 and #6 prove nothing. Pin that contract here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DELEGATE_FINAL_TEXT, FakePolvoProxy } from "./support/fake-polvo-proxy.ts";

const proxy = new FakePolvoProxy();
beforeAll(() => proxy.start());
afterAll(() => proxy.stop());

async function post(body: unknown, token = proxy.token): Promise<Response> {
	return fetch(proxy.url, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
	const res = await post({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } });
	const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
	return body.result.content[0]?.text ?? "";
}

describe("fake Polvo tool proxy contract", () => {
	it("uses a 64-hex bearer token", () => {
		expect(proxy.token).toMatch(/^[0-9a-f]{64}$/);
	});

	it("rejects a missing or wrong bearer token with 401", async () => {
		const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, "0".repeat(64));
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});

	it("answers 405 to any non-POST method, before auth", async () => {
		const res = await fetch(proxy.url, { method: "GET" });
		expect(res.status).toBe(405);
		expect(await res.json()).toEqual({ error: "POST only" });
	});

	it("answers notifications with 202 and an empty body", async () => {
		const res = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
		expect(res.status).toBe(202);
		expect(await res.text()).toBe("");
	});

	it("negotiates protocol versions and never sends Mcp-Session-Id", async () => {
		const known = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
		expect(known.status).toBe(200);
		expect(known.headers.get("content-type")).toBe("application/json");
		expect(known.headers.get("mcp-session-id")).toBeNull();
		expect(await known.json()).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: {
				protocolVersion: "2025-03-26",
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: "polvo", version: "1" },
			},
		});
		const unknown = await post({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } });
		const body = (await unknown.json()) as { result: { protocolVersion: string } };
		expect(body.result.protocolVersion).toBe("2025-06-18");
	});

	it("answers ping and tools/list", async () => {
		const ping = await post({ jsonrpc: "2.0", id: 3, method: "ping" });
		expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
		const list = await post({ jsonrpc: "2.0", id: 4, method: "tools/list" });
		const { result } = (await list.json()) as { result: { tools: Array<{ name: string; inputSchema: unknown }> } };
		expect(result.tools.map((t) => t.name)).toEqual(["search_web", "delegate", "wait"]);
		for (const t of result.tools) expect(t.inputSchema).toMatchObject({ type: "object" });
	});

	it("holds delegate behind wait(handle) until the final result", async () => {
		expect(JSON.parse(await call("delegate", { agent: "a", task: "t" }))).toEqual({ status: "pending", handle: "h1" });
		expect(JSON.parse(await call("wait", { handle: "h1" }))).toEqual({ status: "pending", handle: "h1" });
		expect(await call("wait", { handle: "h1" })).toBe(DELEGATE_FINAL_TEXT);
	});

	it("marks unknown tools as isError", async () => {
		const res = await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope", arguments: {} } });
		const body = (await res.json()) as { result: { isError?: boolean } };
		expect(body.result.isError).toBe(true);
	});
});
