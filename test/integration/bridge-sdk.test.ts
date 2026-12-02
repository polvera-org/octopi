/**
 * S4 against the real pi SDK: the spike's assumption-6 checks (canary 6)
 * re-run with `src/extension/polvo-bridge/` loaded as an inline factory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPolvoBridgeExtension } from "../../src/extension/polvo-bridge/index.ts";
import { contentText, FakeLlmServer, systemPromptOf } from "../support/fake-llm.ts";
import { DELEGATE_FINAL_TEXT, FakePolvoProxy, POLVO_TOOLS } from "../support/fake-polvo-proxy.ts";
import { eventsOf, type OpenedSession, openSdkSession, SdkSandbox } from "./sdk-support.ts";

let sandbox: SdkSandbox;
let llm: FakeLlmServer;
let proxy: FakePolvoProxy;
let opened: OpenedSession | undefined;
let savedHome: string | undefined;

beforeEach(async () => {
	sandbox = new SdkSandbox();
	savedHome = process.env.HOME;
	process.env.HOME = sandbox.home;
	llm = new FakeLlmServer();
	proxy = new FakePolvoProxy();
	await Promise.all([llm.start(), proxy.start()]);
});

afterEach(async () => {
	opened?.dispose();
	opened = undefined;
	process.env.HOME = savedHome;
	await Promise.all([llm.stop(), proxy.stop()]);
	sandbox.dispose();
});

async function open(onRegistered?: (names: ReadonlySet<string>) => void): Promise<OpenedSession> {
	const factory = createPolvoBridgeExtension({ url: proxy.url, token: proxy.token, ...(onRegistered ? { onRegistered } : {}) });
	opened = await openSdkSession(sandbox, { provider: { baseUrl: llm.baseUrl }, extensions: [{ name: "polvo-bridge", factory }] });
	return opened;
}

describe("polvo bridge in a real pi session", () => {
	it("declares Polvo tools unprefixed with their schemas, renders snippets, and holds delegate through wait", async () => {
		llm.enqueue(
			{ kind: "tool_calls", calls: [{ id: "c1", name: "search_web", arguments: { query: "octopus" } }] },
			{ kind: "tool_calls", calls: [{ id: "d1", name: "delegate", arguments: { agent: "vero", task: "review" } }] },
			{ kind: "text", deltas: ["done"] },
		);
		let registered: string[] = [];
		const s = await open((names) => (registered = [...names]));
		expect(s.extensionErrors).toEqual([]);
		expect(registered).toEqual(["delegate", "search_web"]);
		const run = await s.run("search then delegate");

		expect(proxy.requests[0]).toMatchObject({ rpcMethod: "tools/list", status: 200 });
		expect(proxy.requests.filter((r) => r.rpcMethod === "initialize")).toEqual([]);
		expect(proxy.requests.every((r) => r.headers.authorization === `Bearer ${proxy.token}`)).toBe(true);

		const declared = llm.requests[0]?.body.tools ?? [];
		expect(declared.map((t) => t.function.name)).toEqual(["read", "bash", "edit", "write", "delegate", "search_web"]);
		for (const name of ["search_web", "delegate"]) {
			const polvo = POLVO_TOOLS.find((t) => t.name === name);
			const sent = declared.find((t) => t.function.name === name);
			expect(sent?.function.parameters).toEqual(polvo?.inputSchema);
			expect(sent?.function.description).toBe(polvo?.description);
		}
		const system = systemPromptOf(llm.requests[0]!);
		expect(system).toContain("Hands a task to another agent.");
		expect(system).toContain("Use delegate to hand a well-scoped task to another agent");

		expect(proxy.toolCalls.map((c) => c.name)).toEqual(["search_web", "delegate", "wait", "wait"]);
		expect(eventsOf(run, "tool_execution_update")).toHaveLength(2);
		const ends = eventsOf(run, "tool_execution_end");
		expect(ends.map((e) => [e.toolName, e.isError, e.result.details])).toEqual([
			["search_web", false, { origin: "app", tool: "search_web", rounds: 0 }],
			["delegate", false, { origin: "app", tool: "delegate", rounds: 2, handle: "h1" }],
		]);
		expect(contentText(llm.requests[2]?.body.messages.at(-1)?.content)).toBe(DELEGATE_FINAL_TEXT);
	});

	it("a failed discovery surfaces as an extension error and registers no Polvo tool", async () => {
		const factory = createPolvoBridgeExtension({ url: proxy.url, token: "wrong" });
		opened = await openSdkSession(sandbox, { provider: { baseUrl: llm.baseUrl }, extensions: [{ name: "polvo-bridge", factory }] });
		expect(opened.extensionErrors).toHaveLength(1);
		expect(opened.extensionErrors[0]?.error).toMatch(/refused|unauthorized/i);
	});
});
