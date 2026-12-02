/**
 * Capability packs (architecture §3.8). Frozen in Phase 1 so the policy gate
 * and the classifier share the exact type; implemented in Phase 3.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RunPolicy } from "../protocol/run-config.ts";
import type { StepKind } from "../protocol/types.ts";

export interface OctopiPack {
	/** e.g. "browser". */
	id: string;
	version: string;
	/** Registered through the same `pi.registerTool` path as the bridge. */
	tools(ctx: PackContext): PackTool[];
	/** Rendered as `promptGuidelines`. */
	guidelines?: string[];
	/** Always called on settle/abort. */
	dispose?(): Promise<void>;
}

export interface PackToolPolicy {
	effect: "read" | "write" | "exec" | "net";
	/** Paths the gate must check (resolved against `cwd`). */
	paths?: (input: unknown) => string[];
	/** Default false: denied under `profile:"untrusted"` when the effect is write/exec/net. */
	untrustedSafe?: boolean;
	/** `ask` prompts the owner unless the run has autonomy. Default `never`. */
	approval?: "never" | "ask";
}

export interface PackTool {
	/** pi's `ToolDefinition` is generic over its TypeBox params; packs supply concrete ones. */
	definition: ToolDefinition<any, any, any>;
	policy: PackToolPolicy;
	/** Default "other"; "web" for browsing. */
	stepKind: StepKind;
}

export interface PackContext {
	cwd: string;
	runDir: string;
	policy: RunPolicy;
	options: Record<string, unknown>;
	signal: AbortSignal;
	log(msg: string): void;
}
