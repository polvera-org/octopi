/**
 * The run's host (architecture §2.1): where frames go, how permission is
 * asked, and where aborts come from. `JsonlHost` is Polvo's stdio host;
 * `TtyHost` (standalone `exec`, M2b) is the terminal one.
 */
import type { PermissionDecision, PermissionRequest } from "../policy/broker.ts";
import type { InboundFrame, OutboundFrame } from "../protocol/types.ts";

export type InitSecrets = Extract<InboundFrame, { type: "init" }>["secrets"];

/** The host could not start the run (no/invalid `init`). The runtime exits 2. */
export class HostInitError extends Error {
	override readonly name = "HostInitError";
}

export interface Host {
	/** Waits for the run's secrets (the `init` frame for `JsonlHost`). Throws `HostInitError`. */
	init(): Promise<InitSecrets>;
	/** Sends one frame. Redaction is the host's job. Never throws. */
	emit(frame: OutboundFrame): void;
	/** Asks the owner. Resolves `cancel` on abort (or `signal`), `deny` when nobody can answer. */
	askPermission(req: PermissionRequest, signal?: AbortSignal): Promise<PermissionDecision>;
	/** Registers an abort listener (abort frame, stdin EOF, SIGTERM). Fires at most once per listener. */
	onAbort(cb: (reason: string) => void): void;
	/** Flushes output and releases the host's resources. */
	close(): Promise<void>;
}
