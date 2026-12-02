import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelSpec } from "../../src/protocol/types.ts";
import {
	catalogKey,
	LOCAL_DUMMY_API_KEY,
	literalConfigValue,
	loadModelCatalog,
	ProviderConfigError,
	resolveProviderRegistration,
} from "../../src/providers/resolve.ts";
import { FakeAnthropicServer } from "../integration/fake-anthropic.ts";
import { FakeLlmServer } from "../support/fake-llm.ts";

const RUN_TOKEN = "a".repeat(64);

function spec(over: Partial<ModelSpec> = {}): ModelSpec {
	return {
		provider: "polvo",
		id: "fake-model",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:1/v1",
		auth: { kind: "run-token" },
		contextWindow: 200_000,
		maxTokens: 8_192,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		input: ["text", "image"],
		reasoning: false,
		...over,
	};
}

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "octopi-providers-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Registers the payload in a real pi ModelRuntime (no files, no network) and returns what pi resolves. */
async function throughPi(s: ModelSpec, secrets = { modelToken: RUN_TOKEN as string | null }, env: NodeJS.ProcessEnv = {}) {
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	const reg = resolveProviderRegistration(s, secrets, env);
	runtime.registerProvider(reg.name, reg.config);
	const model = runtime.getModel(s.provider, s.id);
	if (!model) throw new Error("model not registered");
	const registry = new ModelRegistry(runtime);
	return { runtime, registry, model, auth: await registry.getApiKeyAndHeaders(model) };
}

describe("resolveProviderRegistration", () => {
	it("run-token: the token is the apiKey and fills ${token} headers", () => {
		const reg = resolveProviderRegistration(spec({ headers: { "x-polvo-run-token": "${token}", "x-static": "v" } }), { modelToken: RUN_TOKEN }, {});
		expect(reg).toEqual({
			name: "polvo",
			config: {
				name: "polvo",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: RUN_TOKEN,
				headers: { "x-polvo-run-token": RUN_TOKEN, "x-static": "v" },
				models: [
					{
						id: "fake-model",
						name: "fake-model",
						reasoning: false,
						input: ["text", "image"],
						cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			},
		});
	});

	it("substitutes only the literal ${token} placeholder, everywhere it appears", () => {
		const reg = resolveProviderRegistration(spec({ headers: { a: "Bearer ${token}/${token}", b: "${TOKEN} {token} $token" } }), { modelToken: "t1" }, {});
		expect(reg.config.headers?.a).toBe("Bearer t1/t1");
		// `$` is escaped for pi's resolver; pi hands back the literal (checked through pi below).
		expect(reg.config.headers?.b).toBe(literalConfigValue("${TOKEN} {token} $token"));
	});

	it("run-token without a token in the init frame is a config error that names no secret", () => {
		expect(() => resolveProviderRegistration(spec(), { modelToken: null }, {})).toThrow(ProviderConfigError);
		expect(() => resolveProviderRegistration(spec(), { modelToken: "" }, {})).toThrow(/init frame carried none/);
	});

	it("env: reads the key from the named variable, and fails when it is unset", () => {
		const s = spec({ auth: { kind: "env", name: "OCTOPI_TEST_KEY" }, headers: { "x-key": "${token}" } });
		const reg = resolveProviderRegistration(s, { modelToken: RUN_TOKEN }, { OCTOPI_TEST_KEY: "sk-env" });
		expect(reg.config.apiKey).toBe("sk-env");
		expect(reg.config.headers).toEqual({ "x-key": "sk-env" });
		const err = (() => {
			try {
				resolveProviderRegistration(s, { modelToken: RUN_TOKEN }, {});
			} catch (e) {
				return e as Error;
			}
		})();
		expect(err).toBeInstanceOf(ProviderConfigError);
		expect(err?.message).toContain("OCTOPI_TEST_KEY");
		expect(err?.message).not.toContain(RUN_TOKEN);
	});

	it("env defaults to process.env", () => {
		process.env.OCTOPI_TEST_KEY_DEFAULT = "sk-default";
		try {
			expect(resolveProviderRegistration(spec({ auth: { kind: "env", name: "OCTOPI_TEST_KEY_DEFAULT" } }), { modelToken: null }).config.apiKey).toBe("sk-default");
		} finally {
			delete process.env.OCTOPI_TEST_KEY_DEFAULT;
		}
	});

	it("none: sends the dummy key (G20) and ignores any run token", () => {
		const reg = resolveProviderRegistration(spec({ auth: { kind: "none" } }), { modelToken: RUN_TOKEN }, {});
		expect(reg.config.apiKey).toBe(LOCAL_DUMMY_API_KEY);
		expect(JSON.stringify(reg)).not.toContain(RUN_TOKEN);
	});

	it("carries api, compat, reasoning and image input through; omits empty headers", () => {
		const reg = resolveProviderRegistration(
			spec({ api: "anthropic-messages", reasoning: true, input: ["text"], compat: { supportsDeveloperRole: false } }),
			{ modelToken: RUN_TOKEN },
			{},
		);
		expect(reg.config.api).toBe("anthropic-messages");
		expect(reg.config.headers).toBeUndefined();
		expect(reg.config.models?.[0]).toMatchObject({ reasoning: true, input: ["text"], compat: { supportsDeveloperRole: false } });
	});

	it("does not alias the spec's arrays and objects", () => {
		const s = spec();
		const model = resolveProviderRegistration(s, { modelToken: RUN_TOKEN }, {}).config.models?.[0];
		expect(model?.input).not.toBe(s.input);
		expect(model?.cost).not.toBe(s.cost);
	});
});

describe("literalConfigValue", () => {
	it("escapes $ and a leading !", () => {
		expect(literalConfigValue("plain-hex-0123")).toBe("plain-hex-0123");
		expect(literalConfigValue("a$b")).toBe("a$$b");
		expect(literalConfigValue("!cmd")).toBe("$!cmd");
		expect(literalConfigValue("!$X")).toBe("$!$$X");
		expect(literalConfigValue("x!y")).toBe("x!y");
	});
});

describe("registration through pi", () => {
	it("pi resolves the apiKey and headers to the exact literals; no env lookup, no command", async () => {
		const marker = join(dir, "pwned");
		const tricky = `!touch ${marker}`;
		process.env.OCTOPI_SHOULD_NOT_LEAK = "leaked";
		try {
			const { auth } = await throughPi(
				spec({ headers: { "x-polvo-run-token": "${token}", "x-env": "$OCTOPI_SHOULD_NOT_LEAK", "x-braced": "${OCTOPI_SHOULD_NOT_LEAK}", "x-cmd": tricky } }),
				{ modelToken: "tok$OCTOPI_SHOULD_NOT_LEAK" },
			);
			expect(auth).toMatchObject({
				ok: true,
				apiKey: "tok$OCTOPI_SHOULD_NOT_LEAK",
				headers: {
					"x-polvo-run-token": "tok$OCTOPI_SHOULD_NOT_LEAK",
					"x-env": "$OCTOPI_SHOULD_NOT_LEAK",
					"x-braced": "${OCTOPI_SHOULD_NOT_LEAK}",
					"x-cmd": tricky,
				},
			});
			const { auth: cmdKey } = await throughPi(spec({ auth: { kind: "env", name: "K" } }), { modelToken: null }, { K: tricky });
			expect(cmdKey).toMatchObject({ ok: true, apiKey: tricky });
			expect(existsSync(marker)).toBe(false);
		} finally {
			delete process.env.OCTOPI_SHOULD_NOT_LEAK;
		}
	});

	it("pi keeps the cost and context metadata of the model", async () => {
		const { model } = await throughPi(spec());
		expect(model).toMatchObject({ contextWindow: 200_000, maxTokens: 8_192, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, input: ["text", "image"] });
	});

	it("writes no file: no models.json, no token on disk", async () => {
		const sub = mkdtempSync(join(dir, "nodisk-"));
		const runtime = await ModelRuntime.create({ authPath: join(sub, "auth.json"), modelsPath: null, refreshOnCreate: false });
		const reg = resolveProviderRegistration(spec(), { modelToken: RUN_TOKEN }, {});
		runtime.registerProvider(reg.name, reg.config);
		await new ModelRegistry(runtime).getApiKeyAndHeaders(runtime.getModel("polvo", "fake-model")!);
		for (const f of readdirSync(sub)) expect(readFileSync(join(sub, f), "utf8")).not.toContain(RUN_TOKEN);
	});
});

describe("wire auth per dialect (fake endpoints)", () => {
	const user = { role: "user" as const, content: "hi", timestamp: 0 };

	it("openai-completions: Authorization Bearer <run token> plus the ${token} header", async () => {
		const llm = new FakeLlmServer();
		await llm.start();
		try {
			llm.enqueue({ kind: "text", deltas: ["ok"] });
			const { registry, model } = await throughPi(spec({ baseUrl: llm.baseUrl, headers: { "x-polvo-run-token": "${token}" } }));
			const reply = await registry.complete(model, { messages: [user] });
			expect(reply.stopReason).toBe("stop");
			expect(llm.requests[0]?.headers.authorization).toBe(`Bearer ${RUN_TOKEN}`);
			expect(llm.requests[0]?.headers["x-polvo-run-token"]).toBe(RUN_TOKEN);
			expect(llm.requests[0]?.body.model).toBe("fake-model");
		} finally {
			await llm.stop();
		}
	});

	it("openai-completions with auth none: Bearer <dummy key> to a keyless local endpoint", async () => {
		const llm = new FakeLlmServer();
		await llm.start();
		try {
			llm.enqueue({ kind: "text", deltas: ["ok"] });
			const { registry, model } = await throughPi(spec({ provider: "local", baseUrl: llm.baseUrl, auth: { kind: "none" } }), { modelToken: null });
			await registry.complete(model, { messages: [user] });
			expect(llm.requests[0]?.headers.authorization).toBe(`Bearer ${LOCAL_DUMMY_API_KEY}`);
		} finally {
			await llm.stop();
		}
	});

	it("anthropic-messages: x-api-key <run token>, anthropic-version, custom headers, no Authorization", async () => {
		const fake = new FakeAnthropicServer();
		await fake.start();
		try {
			fake.enqueue({ kind: "text", deltas: ["ok"] });
			const { registry, model } = await throughPi(
				spec({ api: "anthropic-messages", baseUrl: fake.baseUrl, id: "claude-test", headers: { "x-polvo-run-token": "${token}" } }),
			);
			const reply = await registry.complete(model, { messages: [user] });
			expect(reply.stopReason).toBe("stop");
			const headers = fake.requests[0]?.headers ?? {};
			expect(headers["x-api-key"]).toBe(RUN_TOKEN);
			expect(headers["anthropic-version"]).toBe("2023-06-01");
			expect(headers["x-polvo-run-token"]).toBe(RUN_TOKEN);
			expect(headers.authorization).toBeUndefined();
			expect(fake.requests[0]?.body.model).toBe("claude-test");
		} finally {
			await fake.stop();
		}
	});
});

describe("loadModelCatalog", () => {
	it("loads a valid default catalog covering every provider family", () => {
		const cat = loadModelCatalog();
		expect(cat.models.length).toBeGreaterThan(0);
		expect(cat.models.map(catalogKey)).toContain(cat.default);
		expect(new Set(cat.models.map((m) => m.api))).toEqual(new Set(["anthropic-messages", "openai-completions", "google-generative-ai"]));
		const local = cat.models.find((m) => m.auth.kind === "none");
		expect(local).toMatchObject({ api: "openai-completions", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
		for (const m of cat.models.filter((x) => x.auth.kind !== "none")) {
			expect(m.cost.input).toBeGreaterThan(0);
			expect(m.cost.output).toBeGreaterThan(m.cost.input);
			expect(m.input).toEqual(["text", "image"]);
			expect(m.maxTokens).toBeLessThan(m.contextWindow);
		}
		expect(new Set(cat.models.map(catalogKey)).size).toBe(cat.models.length);
	});

	it("every default entry registers cleanly with pi (dummy keys for env auth)", async () => {
		const env = { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GEMINI_API_KEY: "k" };
		for (const m of loadModelCatalog().models) {
			const { model } = await throughPi(m, { modelToken: null }, env);
			expect(model).toMatchObject({ id: m.id, api: m.api, contextWindow: m.contextWindow });
		}
	});

	it("returns the defaults when the user file does not exist", () => {
		expect(loadModelCatalog(join(dir, "missing.json"))).toEqual(loadModelCatalog());
	});

	it("merges overrides onto matching entries and appends new ones", () => {
		const file = join(dir, "models.json");
		const custom = spec({ provider: "vllm", id: "my-finetune", baseUrl: "http://127.0.0.1:8001/v1", auth: { kind: "none" }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
		writeFileSync(
			file,
			JSON.stringify({ default: "vllm/my-finetune", models: [{ provider: "anthropic", id: "claude-opus-5-5", baseUrl: "https://proxy.example/v1" }, custom] }),
		);
		const base = loadModelCatalog();
		const cat = loadModelCatalog(file);
		expect(cat.default).toBe("vllm/my-finetune");
		expect(cat.models).toHaveLength(base.models.length + 1);
		const opus = cat.models.find((m) => catalogKey(m) === "anthropic/claude-opus-5-5");
		expect(opus).toEqual({ ...base.models.find((m) => catalogKey(m) === "anthropic/claude-opus-5-5"), baseUrl: "https://proxy.example/v1" });
		expect(cat.models.at(-1)).toEqual(custom);
	});

	it("rejects invalid user files with a config error", () => {
		const cases: unknown[] = [
			[],
			{ extra: 1 },
			{ default: 3 },
			{ models: {} },
			{ models: [{ id: "x" }] },
			{ models: [{ provider: "new", id: "partial", baseUrl: "http://x" }] },
			{ models: [{ provider: "anthropic", id: "claude-opus-5-5", contextWindow: -1 }] },
			{ models: [{ provider: "anthropic", id: "claude-opus-5-5", surprise: true }] },
			{ models: [{ provider: "anthropic", id: "claude-opus-5-5" }, { provider: "anthropic", id: "claude-opus-5-5" }] },
			{ default: "nope/none" },
		];
		for (const [i, body] of cases.entries()) {
			const file = join(dir, `bad-${i}.json`);
			writeFileSync(file, JSON.stringify(body));
			expect(() => loadModelCatalog(file), JSON.stringify(body)).toThrow(ProviderConfigError);
		}
		const notJson = join(dir, "bad.json");
		writeFileSync(notJson, "{");
		expect(() => loadModelCatalog(notJson)).toThrow(/not valid JSON/);
		expect(() => loadModelCatalog(dir)).toThrow(/cannot read/);
	});
});
