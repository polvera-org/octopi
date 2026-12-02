import { describe, expect, it } from "vitest";
import { parseRunConfig, RunConfigV1Schema, validateRunConfig } from "../../src/protocol/run-config.ts";
import { validConfig } from "../support/run-config.ts";

/** Deep-clones the valid config and applies `mutate` to the clone. */
function variant(mutate: (c: Record<string, any>) => void): unknown {
	const c = structuredClone(validConfig()) as Record<string, any>;
	mutate(c);
	return c;
}

function errorsOf(value: unknown): string[] {
	const r = validateRunConfig(value);
	if (r.ok) throw new Error("expected the config to be rejected");
	return r.errors;
}

describe("validateRunConfig", () => {
	it("accepts a full valid config and returns it typed", () => {
		const r = validateRunConfig(validConfig());
		expect(r).toEqual({ ok: true, config: validConfig() });
	});

	it("accepts the minimal nullable/optional forms", () => {
		const r = validateRunConfig(
			variant((c) => {
				c.purpose = "summary";
				c.prompt = { text: "", attachments: [] };
				c.skills = [];
				c.session = { dir: null, conversationId: null, fork: false };
				c.tools = null;
				delete c.model.headers;
				delete c.model.thinking;
				delete c.model.compat;
				c.model.auth = { kind: "none" };
				c.computer = { box: { any: "thing" }, credential: null };
				c.packs = [{ id: "browser", options: { headless: true } }];
			}),
		);
		expect(r.ok).toBe(true);
	});

	it("accepts env auth with a valid variable name", () => {
		expect(validateRunConfig(variant((c) => (c.model.auth = { kind: "env", name: "OPENAI_API_KEY" }))).ok).toBe(true);
	});

	it("rejects an unknown top-level field", () => {
		expect(errorsOf(variant((c) => (c.extra = 1))).join("\n")).toMatch(/extra/);
	});

	it("rejects unknown nested fields (policy, model, limits)", () => {
		expect(errorsOf(variant((c) => (c.policy.yolo = true))).join("\n")).toMatch(/yolo/);
		expect(errorsOf(variant((c) => (c.model.apiKey = "sk-secret"))).join("\n")).toMatch(/apiKey/);
		expect(errorsOf(variant((c) => (c.limits.maxSeconds = 1))).join("\n")).toMatch(/maxSeconds/);
	});

	it("rejects a missing or wrong `v` with a version message", () => {
		expect(errorsOf(variant((c) => (c.v = 2)))).toEqual(["/v: unsupported run-config version 2 (expected 1)"]);
		expect(errorsOf(variant((c) => delete c.v))).toEqual(["/v: unsupported run-config version undefined (expected 1)"]);
	});

	it("rejects a relative cwd", () => {
		expect(errorsOf(variant((c) => (c.cwd = "work/repo")))).toContain("/cwd: must be an absolute path");
		expect(errorsOf(variant((c) => (c.cwd = "")))).toContain("/cwd: must be an absolute path");
	});

	it("rejects relative policy roots, protected paths, attachments and session dir", () => {
		expect(errorsOf(variant((c) => (c.policy.roots[0].path = "./repo")))).toContain("/policy/roots/0/path: must be an absolute path");
		expect(errorsOf(variant((c) => (c.policy.protectedPaths[1] = "state")))).toContain("/policy/protectedPaths/1: must be an absolute path");
		expect(errorsOf(variant((c) => (c.prompt.attachments[0].path = "shot.png")))).toContain("/prompt/attachments/0/path: must be an absolute path");
		expect(errorsOf(variant((c) => (c.session.dir = "sessions")))).toContain("/session/dir: must be an absolute path");
	});

	it("rejects skill names and file paths that could escape the skill dir", () => {
		expect(errorsOf(variant((c) => (c.skills[0].name = "../x"))).join("\n")).toMatch(/\/skills\/0\/name/);
		expect(errorsOf(variant((c) => (c.skills[0].files[0].path = "../../etc/passwd")))).toContain("/skills/0/files/0/path: must be a relative path inside the skill");
		expect(errorsOf(variant((c) => (c.skills[0].files[0].path = "/etc/passwd")))).toContain("/skills/0/files/0/path: must be a relative path inside the skill");
	});

	it("rejects a malformed conversation id (path traversal guard)", () => {
		expect(errorsOf(variant((c) => (c.session.conversationId = "../../x"))).join("\n")).toMatch(/conversationId/);
	});

	it("rejects bad enums, types and ranges", () => {
		expect(errorsOf(variant((c) => (c.policy.permission = "admin"))).join("\n")).toMatch(/permission/);
		expect(errorsOf(variant((c) => (c.model.api = "openai-responses"))).join("\n")).toMatch(/api/);
		expect(errorsOf(variant((c) => (c.model.auth = { kind: "env" }))).join("\n")).toMatch(/auth/);
		expect(errorsOf(variant((c) => (c.model.auth = { kind: "env", name: "BAD-NAME" }))).join("\n")).toMatch(/auth/);
		expect(errorsOf(variant((c) => (c.model.contextWindow = 0))).join("\n")).toMatch(/contextWindow/);
		expect(errorsOf(variant((c) => (c.limits.maxTurns = 1.5))).join("\n")).toMatch(/maxTurns/);
		expect(errorsOf(variant((c) => (c.model.input = []))).join("\n")).toMatch(/input/);
		expect(errorsOf(variant((c) => (c.model.headers = { a: 1 }))).join("\n")).toMatch(/headers/);
	});

	it("rejects non-objects", () => {
		expect(validateRunConfig(null).ok).toBe(false);
		expect(validateRunConfig([]).ok).toBe(false);
		expect(validateRunConfig("{}").ok).toBe(false);
	});
});

describe("parseRunConfig", () => {
	it("parses and validates JSON text", () => {
		expect(parseRunConfig(JSON.stringify(validConfig())).ok).toBe(true);
	});

	it("reports invalid JSON as an error, not a throw", () => {
		const r = parseRunConfig("{not json");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.errors[0]).toMatch(/^\/: invalid JSON/);
	});
});

describe("RunConfigV1Schema", () => {
	it("is a plain JSON Schema that forbids additional properties at the root", () => {
		const json = JSON.parse(JSON.stringify(RunConfigV1Schema)) as Record<string, unknown>;
		expect(json.type).toBe("object");
		expect(json.additionalProperties).toBe(false);
		expect(json.required).toContain("v");
	});
});
