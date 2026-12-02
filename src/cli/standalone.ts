/**
 * What `octopi exec` and `octopi tui` share: the agent dir, the policy flags,
 * the pack selection, and the model choice for standalone use (no Polvo).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Compile } from "typebox/compile";
import { defaultPackIds, listPackIds } from "../packs/registry.ts";
import type { RunPolicy } from "../protocol/run-config.ts";
import { ModelSpecSchema } from "../protocol/run-config.ts";
import type { ModelSpec } from "../protocol/types.ts";
import { catalogKey, loadModelCatalog, type ModelCatalog, ProviderConfigError } from "../providers/resolve.ts";

/** A bad flag or flag combination (exit 2). */
export class UsageError extends Error {
	override readonly name = "UsageError";
}

/** `--agent-dir`, else `OCTOPI_AGENT_DIR`, else `~/.octopi/agent` (kept apart from `~/.pi`). Created if missing. */
export function resolveAgentDir(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	const dir = resolve(flag ?? env.OCTOPI_AGENT_DIR ?? join(homedir(), ".octopi", "agent"));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return realpathSync(dir);
}

export interface PolicyFlags {
	"read-only"?: boolean;
	autonomy?: boolean;
	untrusted?: boolean;
	"no-network"?: boolean;
	"add-dir"?: string[];
}

/** The run policy: the cwd and every `--add-dir` are read-write roots; octopi's own dirs are protected. */
export function standalonePolicy(cwd: string, flags: PolicyFlags, protectedPaths: string[]): RunPolicy {
	const roots = [cwd, ...(flags["add-dir"] ?? []).map((d) => existingDir(d))];
	return {
		permission: flags["read-only"] ? "read" : "edit",
		profile: flags.untrusted ? "untrusted" : "standard",
		network: !flags["no-network"],
		autonomy: Boolean(flags.autonomy),
		roots: [...new Set(roots)].map((path) => ({ path, access: "rw" as const })),
		protectedPaths,
	};
}

function existingDir(dir: string): string {
	const abs = resolve(dir);
	if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new UsageError(`--add-dir ${dir}: not a directory`);
	return realpathSync(abs);
}

/** `--pack` ids (validated, deduplicated), none with `--no-packs`, else the platform default. */
export function selectPacks(flags: { pack?: string[]; "no-packs"?: boolean }, platform: NodeJS.Platform = process.platform): string[] {
	if (flags["no-packs"]) {
		if (flags.pack?.length) throw new UsageError("--pack and --no-packs cannot be combined");
		return [];
	}
	if (!flags.pack?.length) return defaultPackIds(platform);
	const known = listPackIds();
	for (const id of flags.pack) if (!known.includes(id)) throw new UsageError(`unknown pack ${JSON.stringify(id)} (available: ${known.join(", ")})`);
	return [...new Set(flags.pack)];
}

const checkSpec = Compile(ModelSpecSchema);

/** A `ModelSpec` JSON file (`--model-config`). */
export function readModelConfig(path: string): ModelSpec {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch (err) {
		throw new UsageError(`--model-config ${path}: ${(err as Error).message}`);
	}
	if (!checkSpec.Check(value)) {
		const first = [...checkSpec.Errors(value)][0];
		throw new UsageError(`--model-config ${path}: not a valid model spec (${first ? `${first.instancePath || "/"} ${first.message}` : "invalid"})`);
	}
	return value as ModelSpec;
}

/** The API-key variables a standalone run looks for, in order. */
export const STANDARD_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"] as const;

/** An OpenRouter model (`openrouter/<vendor>/<model>`), which the catalog does not list. */
export function openRouterSpec(id: string): ModelSpec {
	return {
		provider: "openrouter",
		id,
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		auth: { kind: "env", name: "OPENROUTER_API_KEY" },
		contextWindow: 200_000,
		maxTokens: 32_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		input: ["text", "image"],
		reasoning: false,
	};
}

/**
 * The model for a standalone run: `--model-config`, else `--model` from the
 * catalog, else the catalog default when it is usable (its key is set, or it
 * needs none), else the first catalog model whose API key is in the environment.
 * The catalog is the default one merged with `<agentDir>/models.json`, when given.
 */
export function chooseModel(flags: { model?: string; "model-config"?: string }, env: NodeJS.ProcessEnv = process.env, agentDir?: string): ModelSpec {
	if (flags["model-config"]) {
		const spec = readModelConfig(flags["model-config"]);
		if (flags.model && flags.model !== catalogKey(spec)) {
			throw new UsageError(`--model ${flags.model} does not match the model in --model-config (${catalogKey(spec)})`);
		}
		return spec;
	}
	const catalog = standaloneCatalog(agentDir);
	if (flags.model) {
		const found = catalog.models.find((m) => catalogKey(m) === flags.model);
		if (found) return found;
		if (flags.model.startsWith("openrouter/") && flags.model.length > "openrouter/".length) return openRouterSpec(flags.model.slice("openrouter/".length));
		throw new UsageError(`unknown model ${flags.model} (see octopi models; OpenRouter models are openrouter/<vendor>/<model>)`);
	}
	const hasKey = (m: ModelSpec) => m.auth.kind === "env" && Boolean(env[m.auth.name]);
	const def = catalog.models.find((m) => catalogKey(m) === catalog.default);
	const pick = def && (hasKey(def) || def.auth.kind === "none") ? def : catalog.models.find(hasKey);
	if (pick) return pick;
	if (env.OPENROUTER_API_KEY) throw new UsageError("OPENROUTER_API_KEY is set: choose a model with --model openrouter/<vendor>/<model>");
	throw new UsageError(`no model available: set one of ${STANDARD_KEYS.join(", ")}, or pass --model-config <file>`);
}

function standaloneCatalog(agentDir: string | undefined): ModelCatalog {
	try {
		return loadModelCatalog(agentDir === undefined ? undefined : join(agentDir, "models.json"));
	} catch (err) {
		if (err instanceof ProviderConfigError) throw new UsageError(err.message);
		throw err;
	}
}
