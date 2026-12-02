/**
 * Tool classification (architecture §3.3, §3.5 `stepKind`): tool name + input →
 * effect, origin, step kind, and the paths the gate must check.
 */
import type { PackTool } from "../packs/interface.ts";
import type { StepKind, ToolOrigin } from "../protocol/types.ts";

export type ToolEffect = "read" | "write" | "exec" | "app" | "net";

export interface PathUse {
	/** As supplied by the model; resolved by the gate. */
	path: string;
	access: "read" | "write";
}

export interface ToolClass {
	effect: ToolEffect;
	origin: ToolOrigin;
	stepKind: StepKind;
	paths: PathUse[];
	/** Pack tools only: allowed under `profile:"untrusted"`. */
	untrustedSafe: boolean;
	/** Pack tools only: `ask` prompts unless the run has autonomy. */
	approval: "never" | "ask";
}

export interface ClassifyContext {
	/** Names registered by the Polvo bridge. */
	appTools: ReadonlySet<string>;
	packTools: ReadonlyMap<string, PackTool>;
}

/** pi's built-in tools and their effects. Bridge tools must never reuse these names. */
export const BUILTIN_TOOL_EFFECTS: Readonly<Record<string, "read" | "write" | "exec">> = {
	read: "read",
	grep: "read",
	find: "read",
	ls: "read",
	edit: "write",
	write: "write",
	bash: "exec",
	powershell: "exec",
};

const BUILTIN_STEP_KIND: Readonly<Record<string, StepKind>> = {
	read: "read",
	grep: "search",
	find: "search",
	ls: "search",
	edit: "edit",
	write: "edit",
	bash: "terminal",
	powershell: "terminal",
};

export function isBuiltinTool(name: string): boolean {
	return Object.hasOwn(BUILTIN_TOOL_EFFECTS, name);
}

/** Classifies a call, or returns `undefined` for an unknown tool (which the gate denies). */
export function classifyTool(name: string, input: unknown, ctx: ClassifyContext): ToolClass | undefined {
	const args = isRecord(input) ? input : {};
	if (isBuiltinTool(name)) {
		const effect = BUILTIN_TOOL_EFFECTS[name]!;
		return { effect, origin: "harness", stepKind: BUILTIN_STEP_KIND[name]!, paths: builtinPaths(name, args), untrustedSafe: false, approval: "never" };
	}
	if (ctx.appTools.has(name)) {
		return { effect: "app", origin: "app", stepKind: "app", paths: [], untrustedSafe: false, approval: "never" };
	}
	const pack = ctx.packTools.get(name);
	if (pack) {
		const { effect, paths, untrustedSafe = false, approval = "never" } = pack.policy;
		const access = effect === "write" ? "write" : "read";
		return {
			effect,
			origin: "harness",
			stepKind: pack.stepKind,
			paths: (paths?.(input) ?? []).map((path) => ({ path, access })),
			untrustedSafe,
			approval,
		};
	}
	return undefined;
}

function builtinPaths(name: string, args: Record<string, unknown>): PathUse[] {
	const path = typeof args.path === "string" ? args.path : undefined;
	switch (name) {
		case "read":
			return [{ path: path ?? "", access: "read" }];
		case "grep":
		case "find":
		case "ls":
			// pi searches the cwd when no path is given.
			return [{ path: path || ".", access: "read" }];
		case "edit":
		case "write":
			return [{ path: path ?? "", access: "write" }];
		default:
			// bash/powershell are not path-parsed: their wall is the OS sandbox (§3.3).
			return [];
	}
}

const SUMMARY_MAX = 160;

/** Short, single-line human summary of a call for the tool row and approval card. */
export function summarizeTool(name: string, input: unknown): string {
	const a = isRecord(input) ? input : {};
	const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : undefined);
	let detail: string | undefined;
	switch (name) {
		case "bash":
		case "powershell":
			detail = str("command");
			break;
		case "read":
		case "edit":
		case "write":
		case "ls":
			detail = str("path");
			break;
		case "grep":
		case "find": {
			const pattern = str("pattern");
			const path = str("path");
			detail = pattern === undefined ? path : path ? `${pattern} in ${path}` : pattern;
			break;
		}
		default:
			detail = Object.keys(a).length > 0 ? JSON.stringify(a) : undefined;
	}
	return clip(detail === undefined ? name : `${name} ${oneLine(detail)}`, SUMMARY_MAX);
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
