/**
 * `RunConfigV1` (architecture §3.1): the run-config file the plugin writes to
 * `<runDir>/octopi-run.json`. Validated strictly at the edge: unknown fields,
 * a `v` other than 1, and relative paths are all rejected (exit 2).
 */
import { isAbsolute } from "node:path";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { ModelSpec } from "./types.ts";

const strict = { additionalProperties: false } as const;
const Str = Type.String();
const NonEmpty = Type.String({ minLength: 1 });
const Count = Type.Integer({ minimum: 0 });
const Rate = Type.Number({ minimum: 0 });

export const ModelSpecSchema = Type.Object(
	{
		provider: NonEmpty,
		id: NonEmpty,
		api: Type.Union([Type.Literal("openai-completions"), Type.Literal("anthropic-messages"), Type.Literal("google-generative-ai")]),
		baseUrl: NonEmpty,
		auth: Type.Union([
			Type.Object({ kind: Type.Literal("run-token") }, strict),
			Type.Object({ kind: Type.Literal("env"), name: Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }) }, strict),
			Type.Object({ kind: Type.Literal("none") }, strict),
		]),
		headers: Type.Optional(Type.Record(Type.String(), Str)),
		contextWindow: Type.Integer({ minimum: 1 }),
		maxTokens: Type.Integer({ minimum: 1 }),
		cost: Type.Object({ input: Rate, output: Rate, cacheRead: Rate, cacheWrite: Rate }, strict),
		input: Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]), { minItems: 1, uniqueItems: true }),
		reasoning: Type.Boolean(),
		thinking: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")])),
		compat: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	},
	strict,
);

const RootSchema = Type.Object({ path: Str, access: Type.Union([Type.Literal("rw"), Type.Literal("ro")]) }, strict);

export const PolicySchema = Type.Object(
	{
		permission: Type.Union([Type.Literal("edit"), Type.Literal("read")]),
		profile: Type.Union([Type.Literal("standard"), Type.Literal("untrusted")]),
		network: Type.Boolean(),
		autonomy: Type.Boolean(),
		roots: Type.Array(RootSchema),
		protectedPaths: Type.Array(Str),
	},
	strict,
);

const SkillSchema = Type.Object(
	{
		name: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" }),
		description: Str,
		body: Str,
		files: Type.Optional(
			Type.Array(
				Type.Object(
					{ path: NonEmpty, content: Str, encoding: Type.Optional(Type.Union([Type.Literal("utf8"), Type.Literal("base64")])) },
					strict,
				),
			),
		),
	},
	strict,
);

export const RunConfigV1Schema = Type.Object(
	{
		v: Type.Literal(1),
		runId: NonEmpty,
		purpose: Type.Union([Type.Literal("turn"), Type.Literal("summary")]),
		cwd: Str,
		prompt: Type.Object(
			{
				text: Str,
				context: Type.Optional(Str),
				attachments: Type.Array(Type.Object({ path: Str, mime: NonEmpty }, strict)),
			},
			strict,
		),
		instructions: Str,
		skills: Type.Array(SkillSchema),
		model: ModelSpecSchema,
		session: Type.Object(
			{
				dir: Type.Union([Str, Type.Null()]),
				conversationId: Type.Union([Type.String({ pattern: "^[0-9a-f-]{36}$" }), Type.Null()]),
				fork: Type.Boolean(),
			},
			strict,
		),
		policy: PolicySchema,
		tools: Type.Union([Type.Object({ url: NonEmpty, toolNames: Type.Optional(Type.Array(NonEmpty)) }, strict), Type.Null()]),
		limits: Type.Object(
			{ timeoutMs: Count, idleTimeoutMs: Count, maxTurns: Type.Integer({ minimum: 1 }), maxCostMicrousd: Count, killGraceMs: Count },
			strict,
		),
		priorCostMicrousd: Count,
		hardBudget: Type.Boolean(),
		packs: Type.Array(Type.Object({ id: NonEmpty, options: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }, strict)),
		computer: Type.Union([Type.Object({ box: Type.Unknown(), credential: Type.Unknown() }, strict), Type.Null()]),
	},
	strict,
);

export type RunConfigV1 = Static<typeof RunConfigV1Schema>;
export type RunPolicy = RunConfigV1["policy"];

// Compile-time guard: the hand-written `ModelSpec` (types.ts) and the schema must agree exactly.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const modelSpecMatchesSchema: Same<ModelSpec, Static<typeof ModelSpecSchema>> = true;
void modelSpecMatchesSchema;

export type RunConfigResult = { ok: true; config: RunConfigV1 } | { ok: false; errors: string[] };

const checker = Compile(RunConfigV1Schema);

export function validateRunConfig(value: unknown): RunConfigResult {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const v = (value as { v?: unknown }).v;
		if (v !== 1) return { ok: false, errors: [`/v: unsupported run-config version ${String(v)} (expected 1)`] };
	}
	if (!checker.Check(value)) return { ok: false, errors: schemaErrors(value) };
	const errors = pathErrors(value);
	return errors.length > 0 ? { ok: false, errors } : { ok: true, config: value };
}

export function parseRunConfig(text: string): RunConfigResult {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (err) {
		return { ok: false, errors: [`/: invalid JSON: ${(err as Error).message}`] };
	}
	return validateRunConfig(value);
}

function schemaErrors(value: unknown): string[] {
	const out = new Set<string>();
	for (const e of checker.Errors(value)) {
		// `additionalProperties:false` reports each extra key twice; keep the one that names it.
		if (e.keyword === "boolean") continue;
		const extra = e.keyword === "additionalProperties" ? ` (${(e.params as { additionalProperties: string[] }).additionalProperties.join(", ")})` : "";
		out.add(`${e.instancePath || "/"}: ${e.message}${extra}`);
	}
	return [...out];
}

/** Checks the schema cannot express: absolute paths, and skill files that stay inside their skill dir. */
function pathErrors(c: RunConfigV1): string[] {
	const errors: string[] = [];
	const absolute = (path: string, at: string) => {
		if (!isAbsolute(path)) errors.push(`${at}: must be an absolute path`);
	};
	absolute(c.cwd, "/cwd");
	c.prompt.attachments.forEach((a, i) => absolute(a.path, `/prompt/attachments/${i}/path`));
	if (c.session.dir !== null) absolute(c.session.dir, "/session/dir");
	c.policy.roots.forEach((r, i) => absolute(r.path, `/policy/roots/${i}/path`));
	c.policy.protectedPaths.forEach((p, i) => absolute(p, `/policy/protectedPaths/${i}`));
	c.skills.forEach((s, i) =>
		s.files?.forEach((f, j) => {
			if (isAbsolute(f.path) || f.path.split(/[\\/]/).some((seg) => seg === ".." || seg === "")) {
				errors.push(`/skills/${i}/files/${j}/path: must be a relative path inside the skill`);
			}
		}),
	);
	return errors;
}
