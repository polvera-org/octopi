/**
 * The decision matrix (architecture §3.3). Pure: the gate resolves paths and
 * hands in facts; first matching row wins.
 */
import type { RunPolicy } from "../protocol/run-config.ts";
import type { ToolEffect } from "./classify.ts";

export interface DecisionFacts {
	tool: string;
	/** `undefined` for an unknown tool. */
	effect: ToolEffect | undefined;
	untrustedSafe: boolean;
	approval: "never" | "ask";
	/** A write path resolves into a `protectedPaths` entry. */
	protectedWrite: string | undefined;
	/** A write path could not be resolved, so it cannot be proven outside `protectedPaths`. */
	unresolvedWrite: string | undefined;
	/** A path resolves outside every root (or could not be resolved). */
	outsideRoots: string | undefined;
	/** A write path resolves into an `ro` root. */
	readOnlyRootWrite: string | undefined;
}

export type Verdict = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "ask"; reason: string };

const UNTRUSTED_DENIED: ReadonlySet<ToolEffect> = new Set(["exec", "write", "net"]);

export function decide(policy: Pick<RunPolicy, "permission" | "profile" | "network" | "autonomy">, f: DecisionFacts): Verdict {
	if (f.effect === undefined) return { kind: "deny", reason: `unknown tool: ${f.tool} is not available in this run` };
	if (f.protectedWrite !== undefined) return { kind: "deny", reason: `protected path: ${f.tool} may not modify ${f.protectedWrite}` };
	if (f.unresolvedWrite !== undefined) {
		return { kind: "deny", reason: `unresolvable path: ${f.tool} may not modify ${f.unresolvedWrite} (it cannot be resolved)` };
	}
	if ((f.effect === "exec" || f.effect === "write") && policy.permission === "read") {
		return { kind: "deny", reason: `read-only run: ${f.tool} is not allowed` };
	}
	if (policy.profile === "untrusted" && UNTRUSTED_DENIED.has(f.effect) && !f.untrustedSafe) {
		return { kind: "deny", reason: `untrusted run: ${f.tool} is not allowed` };
	}
	if (f.effect === "net" && !policy.network) return { kind: "deny", reason: `network is disabled for this run: ${f.tool} is not allowed` };
	const pathIssue =
		f.outsideRoots !== undefined
			? `${f.outsideRoots} is outside the run's folders`
			: f.readOnlyRootWrite !== undefined
				? `${f.readOnlyRootWrite} is read-only`
				: undefined;
	if (pathIssue !== undefined) {
		if (policy.profile === "untrusted") return { kind: "deny", reason: `untrusted run: ${pathIssue}` };
		return policy.autonomy ? { kind: "allow" } : { kind: "ask", reason: pathIssue };
	}
	if (f.effect === "app") return { kind: "allow" };
	if (f.approval === "ask" && !policy.autonomy) return { kind: "ask", reason: `${f.tool} needs approval` };
	return { kind: "allow" };
}
