/**
 * Providers (architecture §3.4): `ModelSpec` → pi `registerProvider` payload,
 * and the model catalog behind `octopi models`.
 *
 * Registration is in-process only: no `models.json` is written, so no token
 * touches disk. pi always gets an `apiKey` (G20), which yields
 * `Authorization: Bearer` for OpenAI-compatible APIs and `x-api-key` for
 * Anthropic (P2).
 *
 * pi treats `apiKey` and header values as templates: `$NAME`/`${NAME}` read the
 * environment and a leading `!` runs a shell command. Every value octopi hands
 * over is a resolved literal, so it is escaped first (`literalConfigValue`);
 * a token or a header from a user catalog can therefore never run a command.
 */
import { readFileSync } from "node:fs";
import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import { ModelSpecSchema } from "../protocol/run-config.ts";
import type { ModelSpec } from "../protocol/types.ts";
import defaultCatalog from "./catalog.default.json" with { type: "json" };

/** apiKey for `auth: none` endpoints: pi needs one to build requests (G20); local servers ignore it. */
export const LOCAL_DUMMY_API_KEY = "octopi-local";
/** The only placeholder substituted in `ModelSpec.headers` values. */
export const TOKEN_PLACEHOLDER = "${token}";

/** Invalid provider or model configuration (the runtime exits 4). Messages never contain secrets. */
export class ProviderConfigError extends Error {
	override readonly name = "ProviderConfigError";
}

export interface ProviderSecrets {
	/** `init.secrets.modelToken`. */
	modelToken: string | null;
}

export interface ProviderRegistration {
	/** `spec.provider`: the name to pass to `registerProvider`. */
	name: string;
	config: ProviderConfig;
}

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

/** Builds the `registerProvider(name, config)` arguments for one resolved model. */
export function resolveProviderRegistration(spec: ModelSpec, secrets: ProviderSecrets, env: NodeJS.ProcessEnv = process.env): ProviderRegistration {
	const key = apiKeyOf(spec, secrets, env);
	const headers = Object.fromEntries(
		Object.entries(spec.headers ?? {}).map(([name, value]) => [name, literalConfigValue(value.replaceAll(TOKEN_PLACEHOLDER, key))]),
	);
	const model: ChatModelConfig = {
		id: spec.id,
		name: spec.id,
		reasoning: spec.reasoning,
		input: [...spec.input],
		cost: { ...spec.cost },
		contextWindow: spec.contextWindow,
		maxTokens: spec.maxTokens,
		...(spec.compat === undefined ? {} : { compat: { ...spec.compat } as ChatModelConfig["compat"] }),
	};
	return {
		name: spec.provider,
		config: {
			name: spec.provider,
			api: spec.api,
			baseUrl: spec.baseUrl,
			apiKey: literalConfigValue(key),
			...(Object.keys(headers).length > 0 ? { headers } : {}),
			models: [model],
		},
	};
}

function apiKeyOf(spec: ModelSpec, secrets: ProviderSecrets, env: NodeJS.ProcessEnv): string {
	const where = `model ${spec.provider}/${spec.id}`;
	switch (spec.auth.kind) {
		case "run-token":
			if (!secrets.modelToken) throw new ProviderConfigError(`${where} uses the run token, but the init frame carried none`);
			return secrets.modelToken;
		case "env": {
			const value = env[spec.auth.name];
			if (!value) throw new ProviderConfigError(`${where} reads its API key from ${spec.auth.name}, which is not set`);
			return value;
		}
		case "none":
			return LOCAL_DUMMY_API_KEY;
	}
}

/** Escapes a literal so pi's config-value resolver returns it unchanged (`$` → `$$`, leading `!` → `$!`). */
export function literalConfigValue(value: string): string {
	const escaped = value.replace(/\$/g, () => "$$");
	return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface ModelCatalog {
	/** `"<provider>/<id>"` of the default model. */
	default: string;
	models: ModelSpec[];
}

const checkSpec = Compile(ModelSpecSchema);

export function catalogKey(spec: Pick<ModelSpec, "provider" | "id">): string {
	return `${spec.provider}/${spec.id}`;
}

/**
 * The default catalog merged with the owner's `models.json` (§3.4), when given.
 *
 * The user file is `{ "default"?: "<provider>/<id>", "models"?: [...] }`. An entry
 * whose provider and id match a default model overrides that model's top-level
 * fields; any other entry is added and must be a complete `ModelSpec`. A
 * missing file means no overrides; an unreadable or invalid one is an error.
 */
export function loadModelCatalog(userModelsPath?: string): ModelCatalog {
	const base = parseCatalog(defaultCatalog, "catalog.default.json");
	if (userModelsPath === undefined) return base;

	let text: string;
	try {
		text = readFileSync(userModelsPath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return base;
		throw new ProviderConfigError(`cannot read ${userModelsPath}: ${(err as Error).message}`);
	}
	let user: unknown;
	try {
		user = JSON.parse(text);
	} catch (err) {
		throw new ProviderConfigError(`${userModelsPath} is not valid JSON: ${(err as Error).message}`);
	}
	return mergeCatalog(base, user, userModelsPath);
}

function parseCatalog(raw: unknown, source: string): ModelCatalog {
	if (!isRecord(raw) || typeof raw.default !== "string" || !Array.isArray(raw.models)) {
		throw new ProviderConfigError(`${source}: expected { default, models[] }`);
	}
	const models = raw.models.map((m, i) => validSpec(m, `${source} models[${i}]`));
	return withDefault(models, raw.default, source);
}

function mergeCatalog(base: ModelCatalog, user: unknown, source: string): ModelCatalog {
	if (!isRecord(user)) throw new ProviderConfigError(`${source}: expected an object`);
	const extra = Object.keys(user).filter((k) => k !== "default" && k !== "models");
	if (extra.length > 0) throw new ProviderConfigError(`${source}: unknown field(s) ${extra.join(", ")}`);
	if (user.default !== undefined && typeof user.default !== "string") throw new ProviderConfigError(`${source}: default must be a string`);
	if (user.models !== undefined && !Array.isArray(user.models)) throw new ProviderConfigError(`${source}: models must be an array`);

	const merged = new Map(base.models.map((m) => [catalogKey(m), m]));
	const seen = new Set<string>();
	for (const [i, entry] of ((user.models as unknown[] | undefined) ?? []).entries()) {
		const where = `${source} models[${i}]`;
		if (!isRecord(entry) || typeof entry.provider !== "string" || typeof entry.id !== "string") {
			throw new ProviderConfigError(`${where}: provider and id are required`);
		}
		const key = `${entry.provider}/${entry.id}`;
		if (seen.has(key)) throw new ProviderConfigError(`${where}: ${key} appears twice`);
		seen.add(key);
		const previous = merged.get(key);
		merged.set(key, validSpec(previous ? { ...previous, ...entry } : entry, where));
	}
	return withDefault([...merged.values()], (user.default as string | undefined) ?? base.default, source);
}

function withDefault(models: ModelSpec[], def: string, source: string): ModelCatalog {
	if (!models.some((m) => catalogKey(m) === def)) throw new ProviderConfigError(`${source}: default ${def} is not in the catalog`);
	return { default: def, models };
}

function validSpec(value: unknown, where: string): ModelSpec {
	if (checkSpec.Check(value)) return value as ModelSpec;
	const first = [...checkSpec.Errors(value)][0];
	const detail = first ? `${first.instancePath || "/"} ${first.message}` : "invalid";
	throw new ProviderConfigError(`${where}: not a valid model spec (${detail})`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
