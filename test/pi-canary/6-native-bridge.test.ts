/**
 * Assumption 6: the polvo-bridge extension can expose Polvo's tools natively
 * with `pi.registerTool` over a direct `fetch()` to `POST /mcp`: discovered
 * from `tools/list`, declared under unprefixed names with Polvo's own JSON
 * Schemas, and with the `wait(handle)` hold resolved inside a single call.
 */
import { describe, expect, it } from "vitest";
import { contentText } from "../support/fake-llm.ts";
import { DELEGATE_FINAL_TEXT, POLVO_TOOLS } from "../support/fake-polvo-proxy.ts";
import { BRIDGE_EXTENSION } from "../support/pi-rpc.ts";
import { ofType, useSpikeEnv } from "./helpers.ts";

const env = useSpikeEnv();

function bridgeEnv(extra: Record<string, string> = {}): Record<string, string> {
	return { POLVO_MCP_URL: env.proxy.url, POLVO_MCP_TOKEN: env.proxy.token, ...extra };
}

describe("assumption 6: native pi.registerTool bridge over Polvo POST /mcp", () => {
	it("discovers tools at startup and declares them unprefixed with Polvo's schemas", async () => {
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "search_web", arguments: { query: "octopus" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const pi = env.pi(["-e", BRIDGE_EXTENSION], { env: bridgeEnv() });
		await pi.promptAndSettle("search");

		// Discovery is a single stateless tools/list (no initialize handshake needed).
		expect(env.proxy.requests[0]).toMatchObject({ method: "POST", rpcMethod: "tools/list", status: 200 });
		expect(env.proxy.requests.every((r) => r.headers.authorization === `Bearer ${env.proxy.token}`)).toBe(true);

		const declared = env.llm.requests[0]?.body.tools ?? [];
		expect(declared.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write", "search_web", "delegate"]);
		for (const name of ["search_web", "delegate"]) {
			const polvo = POLVO_TOOLS.find((t) => t.name === name);
			const sent = declared.find((t) => t.function.name === name);
			expect(sent?.function.parameters).toEqual(polvo?.inputSchema);
			expect(sent?.function.description).toBe(polvo?.description);
		}

		expect(env.proxy.toolCalls).toEqual([{ name: "search_web", arguments: { query: "octopus" } }]);
		expect(ofType(pi.records, "tool_execution_end")[0]).toMatchObject({
			toolName: "search_web",
			isError: false,
			result: { details: { origin: "app", rounds: 0 } },
		});
		expect(contentText(env.llm.requests[1]?.body.messages.at(-1)?.content)).toContain('results for "octopus"');
	});

	it("holds delegate transparently through wait(handle), reporting progress with onUpdate", async () => {
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "review" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const pi = env.pi(["-e", BRIDGE_EXTENSION], { env: bridgeEnv() });
		await pi.promptAndSettle("delegate");

		expect(env.proxy.toolCalls).toEqual([
			{ name: "delegate", arguments: { agent: "vero", task: "review" } },
			{ name: "wait", arguments: { handle: "h1" } },
			{ name: "wait", arguments: { handle: "h1" } },
		]);
		expect(ofType(pi.records, "tool_execution_update")).toEqual([1, 2].map((round) => ({
			type: "tool_execution_update",
			toolCallId: "d1",
			toolName: "delegate",
			args: { agent: "vero", task: "review" },
			partialResult: {
				content: [{ type: "text", text: `waiting on delegate (round ${round})` }],
				details: { origin: "app", handle: "h1", rounds: round },
			},
		})));
		expect(ofType(pi.records, "tool_execution_end")[0]).toMatchObject({
			toolName: "delegate",
			isError: false,
			result: { content: [{ type: "text", text: DELEGATE_FINAL_TEXT }], details: { origin: "app", rounds: 2 } },
		});
		// The model never sees the pending JSON: one call, one final result, two provider requests.
		expect(env.llm.requests).toHaveLength(2);
		expect(contentText(env.llm.requests[1]?.body.messages.at(-1)?.content)).toBe(DELEGATE_FINAL_TEXT);
		expect(JSON.stringify(env.llm.requests[1]?.body.messages)).not.toContain('"pending"');
	});

	it("gives up with an error result after OCTOPI_WAIT_MAX_ROUNDS", async () => {
		env.proxy.waitPendingRounds = 5;
		env.llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "review" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		const pi = env.pi(["-e", BRIDGE_EXTENSION], { env: bridgeEnv({ OCTOPI_WAIT_MAX_ROUNDS: "2" }) });
		await pi.promptAndSettle("delegate");

		expect(env.proxy.toolCalls.map((c) => c.name)).toEqual(["delegate", "wait", "wait"]);
		expect(ofType(pi.records, "tool_execution_end")[0]).toMatchObject({
			toolName: "delegate",
			isError: true,
			result: { content: [{ type: "text", text: "delegate still pending after 2 waits (handle h1)" }] },
		});
	});

	it("cancels a held call on abort", async () => {
		env.proxy.waitPendingRounds = 1_000;
		env.proxy.waitDelayMs = 200;
		env.llm.enqueue({ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "x" } }] });
		const pi = env.pi(["-e", BRIDGE_EXTENSION], { env: bridgeEnv() });

		await pi.send({ type: "prompt", message: "delegate" });
		await pi.waitFor((r) => r.type === "tool_execution_update");
		await pi.send({ type: "abort" });
		expect(ofType(pi.records, "agent_settled")[0]).toEqual({ type: "agent_settled", aborted: true });
		expect(ofType(pi.records, "tool_execution_end")[0]).toMatchObject({ toolName: "delegate", isError: true });
		// The hold loop stopped: no further waits after the abort.
		const waits = env.proxy.toolCalls.length;
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(env.proxy.toolCalls.length).toBe(waits);
		expect(env.llm.requests).toHaveLength(1);
	});

	it("fails fast at startup when the proxy is unreachable (pi exits 1)", async () => {
		const pi = env.pi(["-e", BRIDGE_EXTENSION], {
			env: { POLVO_MCP_URL: "http://127.0.0.1:9/mcp", POLVO_MCP_TOKEN: env.proxy.token },
		});
		expect(await pi.close(10_000)).toBe(1);
		expect(pi.stderr).toContain("Failed to load extension");
		expect(pi.stderr).toContain("fetch failed");
		expect(env.llm.requests).toEqual([]);
	});
});
