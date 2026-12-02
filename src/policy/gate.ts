/**
 * The permission gate: the run's only `tool_call` handler (architecture §3.3).
 *
 * For every call, in order: classify → announce the start (`gate_start`, so the
 * approval card sits under an existing row; G11) → decide → ask the broker if
 * needed → for an allowed `write`, capture the previous file content (≤ 256 KB)
 * before pi executes → report the verdict (`gate_verdict`). Denied or cancelled
 * calls return pi's `{ block: true, reason }`; the reason is kept in `blocked`
 * and in the verdict event so the mapper can emit `blocked: { reason }`.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { PackTool } from "../packs/interface.ts";
import type { RunPolicy } from "../protocol/run-config.ts";
import type { StepKind, ToolOrigin } from "../protocol/types.ts";
import type { PermissionBroker } from "./broker.ts";
import { classifyTool, summarizeTool } from "./classify.ts";
import { type DecisionFacts, decide } from "./matrix.ts";
import { isWithin, normalizePaths, normalizeRoots, realPath, resolveReadToolPath, resolveToolPath, rootFor } from "./paths.ts";

/** Previous content above this size is not captured (the diff omits `oldText`). */
export const MAX_CAPTURE_BYTES = 256 * 1024;

export type GateEvent =
	| {
			type: "gate_start";
			toolCallId: string;
			toolName: string;
			origin: ToolOrigin;
			stepKind: StepKind;
			summary: string;
			/** Snapshot of the call input as the gate saw it (pi's normalised form). */
			input: unknown;
	  }
	| { type: "gate_verdict"; toolCallId: string; allowed: true; /** `write` only: previous content, when captured. */ oldText?: string }
	| { type: "gate_verdict"; toolCallId: string; allowed: false; reason: string };

export interface GateOptions {
	cwd: string;
	policy: RunPolicy;
	/** Names registered by the Polvo bridge. */
	appTools: ReadonlySet<string>;
	packTools?: ReadonlyMap<string, PackTool>;
	/** `<runDir>/skills`: reads under it get `stepKind:"skill"`. */
	skillsDir?: string;
	broker: PermissionBroker;
	emit(event: GateEvent): void;
	/** `~` for path resolution; defaults to the OS home. */
	home?: string;
	newRequestId?(): string;
}

export type ToolCallHandler = (event: ToolCallEvent, ctx?: { signal?: AbortSignal }) => Promise<ToolCallEventResult | undefined>;

export interface Gate {
	handler: ToolCallHandler;
	/** `toolCallId → reason` for every call the gate denied or that was cancelled. */
	blocked: ReadonlyMap<string, string>;
	install(pi: Pick<ExtensionAPI, "on">): void;
}

export function createGate(opts: GateOptions): Gate {
	const roots = normalizeRoots(opts.policy.roots);
	const protectedPaths = normalizePaths(opts.policy.protectedPaths);
	const skillsDir = opts.skillsDir === undefined ? undefined : (realPath(opts.skillsDir) ?? undefined);
	const packTools = opts.packTools ?? new Map<string, PackTool>();
	const newId = opts.newRequestId ?? randomUUID;
	const blocked = new Map<string, string>();

	const block = (toolCallId: string, reason: string): ToolCallEventResult => {
		blocked.set(toolCallId, reason);
		opts.emit({ type: "gate_verdict", toolCallId, allowed: false, reason });
		return { block: true, reason };
	};

	const handler: ToolCallHandler = async (event, ctx) => {
		const { toolCallId, toolName } = event;
		const input: unknown = event.input;
		const cls = classifyTool(toolName, input, { appTools: opts.appTools, packTools });

		const facts: DecisionFacts = {
			tool: toolName,
			effect: cls?.effect,
			untrustedSafe: cls?.untrustedSafe ?? false,
			approval: cls?.approval ?? "never",
			protectedWrite: undefined,
			unresolvedWrite: undefined,
			outsideRoots: undefined,
			readOnlyRootWrite: undefined,
		};
		let stepKind: StepKind = cls?.stepKind ?? "other";
		let writeTarget: string | undefined;
		for (const use of cls?.paths ?? []) {
			const abs = use.access === "read" ? resolveReadToolPath(use.path, opts.cwd, opts.home) : resolveToolPath(use.path, opts.cwd, opts.home);
			const real = abs === null ? null : realPath(abs);
			if (use.access === "write" && abs !== null) writeTarget = abs;
			if (real === null) {
				if (use.access === "write") facts.unresolvedWrite ??= use.path;
				facts.outsideRoots ??= use.path;
				continue;
			}
			if (use.access === "write" && protectedPaths.some((p) => isWithin(p, real))) facts.protectedWrite ??= use.path;
			const root = rootFor(roots, real);
			if (root === undefined) facts.outsideRoots ??= use.path;
			else if (use.access === "write" && root.access === "ro") facts.readOnlyRootWrite ??= use.path;
			if (toolName === "read" && skillsDir !== undefined && isWithin(skillsDir, real)) stepKind = "skill";
		}

		const summary = summarizeTool(toolName, input);
		opts.emit({
			type: "gate_start",
			toolCallId,
			toolName,
			origin: cls?.origin ?? "harness",
			stepKind,
			summary,
			input: snapshot(input),
		});

		const verdict = decide(opts.policy, facts);
		if (verdict.kind === "deny") return block(toolCallId, verdict.reason);
		if (verdict.kind === "ask") {
			let answer: Awaited<ReturnType<PermissionBroker["ask"]>>;
			try {
				answer = await opts.broker.ask({ id: newId(), toolCallId, tool: toolName, summary, input, reason: verdict.reason }, ctx?.signal);
			} catch (err) {
				return block(toolCallId, `${toolName} could not be approved: ${(err as Error).message}`);
			}
			if (answer.decision === "cancel") return block(toolCallId, `${toolName} was cancelled`);
			if (answer.decision !== "allow") {
				return block(toolCallId, `${toolName} was declined by the owner${answer.note ? `: ${answer.note}` : ""}`);
			}
		}

		const oldText = toolName === "write" && writeTarget !== undefined ? capturePrevious(writeTarget) : undefined;
		opts.emit({ type: "gate_verdict", toolCallId, allowed: true, ...(oldText === undefined ? {} : { oldText }) });
		return undefined;
	};

	return {
		handler,
		blocked,
		install(pi) {
			pi.on("tool_call", (event, ctx) => handler(event, ctx));
		},
	};
}

/** The file's current text if it is a regular file of at most `MAX_CAPTURE_BYTES`; else `undefined`. */
export function capturePrevious(path: string): string | undefined {
	try {
		const st = statSync(path);
		if (!st.isFile() || st.size > MAX_CAPTURE_BYTES) return undefined;
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function snapshot(input: unknown): unknown {
	try {
		return structuredClone(input);
	} catch {
		return undefined;
	}
}
