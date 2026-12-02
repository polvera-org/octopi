/**
 * How the gate asks the owner (architecture §3.3). `JsonlHost` implements it
 * with `permission_request`/`permission_response` frames, `TtyHost` on the TTY.
 * No host, or stdin EOF, must resolve `deny`; abort must resolve `cancel`.
 */

export interface PermissionRequest {
	/** Unique per request (the frame `id`). */
	id: string;
	toolCallId: string;
	tool: string;
	summary: string;
	input?: unknown;
	/** Why the gate is asking. */
	reason: string;
}

export interface PermissionDecision {
	decision: "allow" | "deny" | "cancel";
	note?: string;
}

export interface PermissionBroker {
	ask(request: PermissionRequest, signal?: AbortSignal): Promise<PermissionDecision>;
}

/** A broker for runs with no way to ask: every request is denied. */
export const denyAllBroker: PermissionBroker = {
	ask: async () => ({ decision: "deny", note: "no host is attached to approve it" }),
};
