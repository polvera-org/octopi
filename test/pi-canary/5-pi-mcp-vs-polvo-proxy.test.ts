/**
 * Assumption 5: pi's built-in MCP client (Streamable HTTP) works against
 * polvo-bot's `POST /mcp` proxy as-is: bearer header, `405` on the optional
 * GET stream, no `Mcp-Session-Id`, JSON (not SSE) responses.
 */
import { describe, expect, it } from "vitest";
import { contentText } from "../support/fake-llm.ts";
import { DELEGATE_FINAL_TEXT } from "../support/fake-polvo-proxy.ts";
import type { UiRequest } from "../support/pi-rpc.ts";
import { ofType, useSpikeEnv } from "./helpers.ts";

const env = useSpikeEnv();

function writeMcpConfig(server: Record<string, unknown>): void {
	env.sandbox.writeAgentFile("mcp.json", {
		mcpServers: { polvo: { url: env.proxy.url, headers: { Authorization: "Bearer ${POLVO_MCP_TOKEN}" }, ...server } },
	});
}

describe("assumption 5: pi-mcp Streamable HTTP against Polvo POST /mcp", () => {
	it("connects, lists and calls Polvo tools with exposure: direct", async () => {
		writeMcpConfig({ exposure: "direct" });
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "mcp__polvo__search_web", arguments: { query: "octopus" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const pi = env.pi(["-e", "builtin:mcp"], { env: { POLVO_MCP_TOKEN: env.proxy.token } });
		// No sleep needed: the first request already declares the MCP tools.
		await pi.promptAndSettle("search");

		const declared = env.llm.requests[0]?.body.tools?.map((t) => t.function.name);
		expect(declared).toEqual(["read", "bash", "edit", "write", "mcp__polvo__search_web", "mcp__polvo__delegate", "mcp__polvo__wait"]);

		// Exact wire exchange with the proxy.
		const wire = env.proxy.requests.map((r) => [r.method, r.rpcMethod ?? null, r.status]);
		expect(wire).toEqual([
			["POST", "initialize", 200],
			["POST", "notifications/initialized", 202],
			["GET", null, 405], // optional server->client SSE stream; 405 is tolerated
			["POST", "tools/list", 200],
			["POST", "tools/call", 200],
		]);
		const [init, ...rest] = env.proxy.requests;
		// pi asks for a newer protocol than Polvo speaks and accepts the 2025-06-18 fallback.
		expect(init?.body).toMatchObject({
			method: "initialize",
			params: { protocolVersion: "2025-11-25", capabilities: { roots: {} }, clientInfo: { name: "pi", version: "1.7.0" } },
		});
		for (const r of env.proxy.requests) {
			expect(r.headers.authorization).toBe(`Bearer ${env.proxy.token}`);
			expect(r.headers["mcp-session-id"]).toBeUndefined();
		}
		for (const r of rest) expect(r.headers["mcp-protocol-version"]).toBe("2025-06-18");
		expect(env.proxy.requests.find((r) => r.rpcMethod === "tools/call")?.headers.accept).toBe("application/json, text/event-stream");

		expect(env.proxy.toolCalls).toEqual([{ name: "search_web", arguments: { query: "octopus" } }]);
		const end = ofType(pi.records, "tool_execution_end")[0];
		expect(end).toMatchObject({
			toolName: "mcp__polvo__search_web",
			isError: false,
			result: { details: { server: "polvo", tool: "search_web" } },
		});
		expect(contentText(env.llm.requests[1]?.body.messages.at(-1)?.content)).toContain('results for "octopus"');
	});

	it("leaves the hold protocol to the model: delegate returns raw pending JSON", async () => {
		writeMcpConfig({ exposure: "direct" });
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "mcp__polvo__delegate", arguments: { agent: "vero", task: "review" } }] },
			{ kind: "tool_calls", calls: [{ id: "c2", name: "mcp__polvo__wait", arguments: { handle: "h1" } }] },
			{ kind: "tool_calls", calls: [{ id: "c3", name: "mcp__polvo__wait", arguments: { handle: "h1" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const pi = env.pi(["-e", "builtin:mcp"], { env: { POLVO_MCP_TOKEN: env.proxy.token } });
		await pi.promptAndSettle("delegate");

		const texts = ofType(pi.records, "tool_execution_end").map((r) =>
			contentText((r.result as { content: unknown }).content),
		);
		const pending = JSON.stringify({ status: "pending", handle: "h1" });
		expect(texts).toEqual([pending, pending, DELEGATE_FINAL_TEXT]);
		// Three model turns spent on what the native bridge does in one tool call.
		expect(env.llm.requests).toHaveLength(4);
	});

	it("does not declare MCP tools to the model with the default exposure", async () => {
		writeMcpConfig({});
		const pi = env.pi(["-e", "builtin:mcp"], { env: { POLVO_MCP_TOKEN: env.proxy.token } });
		await pi.promptAndSettle("hello");
		expect(env.llm.requests[0]?.body.tools?.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write"]);
	});

	it("ignores mcp.json entirely under --no-extensions unless builtin:mcp is loaded", async () => {
		writeMcpConfig({ exposure: "direct" });
		const pi = env.pi([], { env: { POLVO_MCP_TOKEN: env.proxy.token } });
		await pi.promptAndSettle("hello");
		expect(env.proxy.requests).toEqual([]);
		expect(env.llm.requests[0]?.body.tools?.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write"]);
	});

	it("degrades silently on a bad token: one notify, no Polvo tools, run still completes", async () => {
		writeMcpConfig({ exposure: "direct" });
		const asked: UiRequest[] = [];
		const pi = env.pi(["-e", "builtin:mcp"], {
			env: { POLVO_MCP_TOKEN: "f".repeat(64) },
			onUiRequest: (req) => {
				asked.push(req);
				return undefined;
			},
		});
		await pi.promptAndSettle("hello");

		expect(env.proxy.requests.map((r) => r.status)).toEqual([401]);
		expect(asked).toEqual([
			{
				type: "extension_ui_request",
				id: expect.any(String),
				method: "notify",
				message: "MCP servers need attention:\n  polvo: failed: MCP server requires authentication\nRun /mcp to fix.",
				notifyType: "warning",
			},
		]);
		expect(env.llm.requests[0]?.body.tools?.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write"]);
		expect(ofType(pi.records, "agent_settled")[0]).toEqual({ type: "agent_settled", aborted: false });
	});
});
