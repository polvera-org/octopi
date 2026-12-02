/**
 * Assumption 2: pi can be pointed at Polvo's host-side model proxy: requests
 * go to our loopback `baseUrl` and carry the per-run token, either through a
 * per-run `models.json` (in an isolated `--agent-dir`) or through
 * `pi.registerProvider` in the polvo-bridge extension.
 */
import { describe, expect, it } from "vitest";
import { BRIDGE_EXTENSION, ISOLATION_FLAGS, PiRpc } from "../spike/rpc-harness.ts";
import { RUN_TOKEN, useSpikeEnv } from "./helpers.ts";

const env = useSpikeEnv();

describe("assumption 2: model proxy / custom provider", () => {
	it("routes through models.json baseUrl with the run token as bearer and custom header", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["hi"] });
		const pi = env.pi();
		await pi.promptAndSettle("hello");

		expect(env.llm.requests).toHaveLength(1);
		const [req] = env.llm.requests;
		expect(req?.path).toBe("/v1/chat/completions");
		expect(req?.headers.authorization).toBe(`Bearer ${RUN_TOKEN}`);
		expect(req?.headers["x-polvo-run-token"]).toBe(RUN_TOKEN);
		expect(req?.headers["user-agent"]).toBe(`pi/1.7.0 (${process.platform}; node/${process.version}; ${process.arch})`);
		expect(req?.body).toMatchObject({
			model: "fake-model",
			stream: true,
			stream_options: { include_usage: true },
			store: false,
			max_completion_tokens: 8_192,
		});

		const state = await pi.send({ type: "get_state" });
		expect(state.data).toMatchObject({ model: { provider: "polvo-proxy", id: "fake-model", baseUrl: env.llm.baseUrl } });
	});

	it("routes through a provider registered by the polvo-bridge extension", async () => {
		env.llm.enqueue({ kind: "text", deltas: ["hi"] });
		const runToken = "bridge-run-token-42";
		const pi = new PiRpc({
			sandbox: env.sandbox,
			args: [...ISOLATION_FLAGS, "-e", BRIDGE_EXTENSION, "--model", "polvo/octo-1"],
			env: { OCTOPI_MODEL_PROXY_URL: env.llm.baseUrl, OCTOPI_MODEL_PROXY_TOKEN: runToken, OCTOPI_MODEL_ID: "octo-1" },
		});
		try {
			await pi.promptAndSettle("hello");
			const [req] = env.llm.requests;
			expect(req?.headers.authorization).toBe(`Bearer ${runToken}`);
			expect(req?.headers["x-polvo-run-token"]).toBe(runToken);
			expect(req?.body.model).toBe("octo-1");
			const state = await pi.send({ type: "get_state" });
			expect(state.data).toMatchObject({ model: { provider: "polvo", id: "octo-1", baseUrl: env.llm.baseUrl } });
		} finally {
			await pi.close();
		}
	});
});
