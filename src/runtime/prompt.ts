/**
 * System prompt composition (architecture §3.6 "Prompt cache", P1, P6, P10).
 *
 * A `before_agent_start` handler turns pi's structured prompt into
 * `instructions` + `<skills>` + `<cwd>` + `<tools>` + `<rules>`:
 *
 * - the preamble is `instructions` (pi's own preamble and docs section go);
 * - `<cwd>` is pinned to `PROMPT_CWD`, so the prompt is byte-identical across
 *   workdirs (tools still run in the real cwd; relative paths resolve there);
 * - skills are listed sorted by name at their stable alias path, never at the
 *   per-run `<runDir>/skills` path;
 * - `<tools>` (one line per tool with a `promptSnippet`) and `<rules>` (tool and
 *   prompt guidelines) are rendered here, because pi omits them under a custom
 *   preamble.
 *
 * `purpose: "summary"` forces the prompt to `instructions` alone.
 *
 * Drift: the first run stores `sha256` of the composed prompt and of the tool
 * declarations in a `custom` session entry; a later run that composes
 * something else reports it (`onDrift`, logged as `prompt_drift`) and stores
 * the new hashes. History is never rewritten.
 */
import { createHash } from "node:crypto";
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext, ExtensionFactory, Skill } from "@earendil-works/pi-coding-agent";
import type { MaterializedSkill } from "./skills.ts";

/** What `<cwd>` always says. */
export const PROMPT_CWD = ".";
/** Preamble used when `instructions` is empty (pi would otherwise put its own back). */
export const DEFAULT_PREAMBLE = "You are a coding agent. Help the user inspect files, run commands, and change code in their workspace.";
/** `customType` of the session entry holding the prompt hashes. */
export const PROMPT_HASH_ENTRY = "octopi.prompt";

export interface PromptHashes {
	prompt: string;
	tools: string;
}

export interface PromptOptions {
	purpose: "turn" | "summary";
	instructions: string;
	skills: readonly MaterializedSkill[];
	/** Called when the composed prompt or tool declarations differ from the session's stored hashes. */
	onDrift?(previous: PromptHashes, current: PromptHashes): void;
	/** Called with every composed prompt (tests, diagnostics). */
	onComposed?(systemPrompt: string, hashes: PromptHashes): void;
	/** pi swallows handler errors; this receives them so the runtime can fail the run. */
	onError?(err: unknown): void;
}

type PromptOptionsOf = BeforeAgentStartEvent["systemPromptOptions"];

export function createPromptExtension(opts: PromptOptions): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on("before_agent_start", async (event, ctx) => {
			try {
				if (opts.purpose === "summary") return { systemPrompt: opts.instructions };
				composeSections(event.systemPromptOptions, opts, pi.getActiveTools());
				const systemPrompt = event.systemPrompt;
				const hashes = { prompt: sha256(systemPrompt), tools: sha256(JSON.stringify(toolDeclarations(pi))) };
				opts.onComposed?.(systemPrompt, hashes);
				trackDrift(pi, ctx, hashes, opts);
				return undefined;
			} catch (err) {
				opts.onError?.(err);
				throw err;
			}
		});
	};
}

/** Mutates pi's prompt options in place (pi re-renders `event.systemPrompt` from them). */
export function composeSections(o: PromptOptionsOf, opts: Pick<PromptOptions, "instructions" | "skills">, activeTools: readonly string[] = o.selectedTools): void {
	// pi declares the live loadout (it overwrites an unedited `selectedTools` with it after the handlers).
	const declared = activeTools.filter((name) => !o.hiddenTools.includes(name));
	const tools = declared.filter((name) => o.toolSnippets[name]).map((name) => `- ${name}: ${o.toolSnippets[name]}`);
	const rules = [...new Set([...declared.flatMap((name) => o.toolGuidelines[name] ?? []), ...o.promptGuidelines].map((r) => r.trim()).filter(Boolean))];

	o.customPrompt = opts.instructions.trim() === "" ? DEFAULT_PREAMBLE : opts.instructions;
	o.appendSystemPrompt = "";
	o.contextFiles = [];
	o.cwd = PROMPT_CWD;
	o.skills = opts.skills.map(toPiSkill);
	const sections: Record<string, string> = {};
	if (tools.length > 0) sections.tools = tools.join("\n");
	if (rules.length > 0) sections.rules = rules.map((r) => `- ${r}`).join("\n");
	o.sections = sections;
}

function toPiSkill(s: MaterializedSkill): Skill {
	const baseDir = s.aliasPath.slice(0, -"/SKILL.md".length);
	return {
		name: s.name,
		description: s.description,
		filePath: s.aliasPath,
		baseDir,
		sourceInfo: { path: s.aliasPath, source: "octopi", scope: "temporary", origin: "top-level", baseDir },
		disableModelInvocation: false,
	};
}

/** The declared tools in declaration order: what the model's tool block is built from. */
function toolDeclarations(pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">): unknown[] {
	const all = new Map(pi.getAllTools().map((t) => [t.name, t]));
	return pi.getActiveTools().map((name) => {
		const t = all.get(name);
		return [name, t?.description ?? "", t?.parameters ?? null];
	});
}

function trackDrift(pi: Pick<ExtensionAPI, "appendEntry">, ctx: ExtensionContext, current: PromptHashes, opts: PromptOptions): void {
	const previous = lastStoredHashes(ctx);
	if (previous && previous.prompt === current.prompt && previous.tools === current.tools) return;
	if (previous) opts.onDrift?.(previous, current);
	pi.appendEntry(PROMPT_HASH_ENTRY, current);
}

function lastStoredHashes(ctx: ExtensionContext): PromptHashes | undefined {
	const entries = ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i]!;
		if (e.type !== "custom" || e.customType !== PROMPT_HASH_ENTRY) continue;
		const data = e.data as Partial<PromptHashes> | undefined;
		if (typeof data?.prompt === "string" && typeof data.tools === "string") return { prompt: data.prompt, tools: data.tools };
	}
	return undefined;
}

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}
