/**
 * Fail-fast tool discovery (architecture §3.2 point 1; G16–G19).
 *
 * One bare `tools/list` with up to 3 attempts (250 ms, then 1 s backoff) and a
 * 5 s timeout per attempt. Only transport failures are retried: a 401, a
 * malformed answer or a name collision fails at once. Any failure throws
 * `BridgeDiscoveryError` (the runtime turns it into a fatal frame, exit 3): a run
 * never starts silently without its Polvo tools.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { BridgeTransportError, isRecord, type McpTool, type PolvoClient } from "./client.ts";
import { BUILTIN_TOOL_NAMES, INTERNAL_TOOL_NAMES } from "./constants.ts";

export type DiscoveryFailure = "unreachable" | "unauthorized" | "malformed" | "empty" | "collision";

export class BridgeDiscoveryError extends Error {
	override readonly name = "BridgeDiscoveryError";
	readonly code: DiscoveryFailure;
	constructor(code: DiscoveryFailure, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.code = code;
	}
}

export interface DiscoverOptions {
	/** The run's granted tool names (`RunConfigV1.tools.toolNames`). Non-empty + nothing discovered = failure. */
	expectedToolNames?: readonly string[];
	/** Default 3. */
	attempts?: number;
	/** Delay before attempt 2, 3, …; the last value repeats. Default [250, 1000]. */
	backoffMs?: readonly number[];
	/** Per-attempt timeout. Default 5000. */
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Injectable for tests. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** MCP tool names (the proxy forwards them unprefixed to the model). */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Discovers the run's Polvo tools: validated, internal tools removed, sorted by name. */
export async function discoverTools(client: PolvoClient, opts: DiscoverOptions = {}): Promise<McpTool[]> {
	const attempts = Math.max(1, opts.attempts ?? 3);
	const backoff = opts.backoffMs ?? [250, 1000];
	const timeoutMs = opts.timeoutMs ?? 5000;
	const wait = opts.sleep ?? ((ms: number, signal?: AbortSignal) => sleep(ms, undefined, signal ? { signal } : undefined));

	let raw: unknown;
	for (let attempt = 1; ; attempt++) {
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
		try {
			raw = await client.listTools(signal);
			break;
		} catch (err) {
			if (opts.signal?.aborted) throw err;
			const timedOut = timeout.aborted;
			const retryable = timedOut || err instanceof BridgeTransportError;
			if (!retryable) throw classify(err);
			if (attempt >= attempts) {
				const why = timedOut ? `timed out after ${timeoutMs} ms` : (err as Error).message;
				throw new BridgeDiscoveryError("unreachable", `Polvo tool discovery failed after ${attempts} attempts: ${why}`, { cause: err });
			}
			await wait(backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0, opts.signal);
		}
	}

	const tools = parseTools(raw);
	const collisions = tools.filter((t) => BUILTIN_TOOL_NAMES.has(t.name)).map((t) => t.name);
	if (collisions.length > 0) {
		throw new BridgeDiscoveryError("collision", `Polvo tool name(s) collide with built-in tools: ${collisions.join(", ")}`);
	}
	const exposed = tools.filter((t) => !INTERNAL_TOOL_NAMES.has(t.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	if (exposed.length === 0 && (opts.expectedToolNames?.length ?? 0) > 0) {
		throw new BridgeDiscoveryError("empty", `Polvo returned no tools, but the run expects: ${opts.expectedToolNames!.join(", ")}`);
	}
	return exposed;
}

function classify(err: unknown): BridgeDiscoveryError {
	const status = isRecord(err) && typeof err.status === "number" ? err.status : undefined;
	const message = err instanceof Error ? err.message : String(err);
	if (status === 401 || status === 403) return new BridgeDiscoveryError("unauthorized", `Polvo tool discovery was refused: ${message}`, { cause: err });
	return new BridgeDiscoveryError("malformed", `Polvo tool discovery failed: ${message}`, { cause: err });
}

function parseTools(raw: unknown): McpTool[] {
	const bad = (why: string) => new BridgeDiscoveryError("malformed", `Polvo tools/list answer is malformed: ${why}`);
	if (!isRecord(raw) || !Array.isArray(raw.tools)) throw bad("no tools array");
	const seen = new Set<string>();
	return raw.tools.map((t, i): McpTool => {
		if (!isRecord(t)) throw bad(`tools[${i}] is not an object`);
		const { name, title, description, inputSchema } = t;
		if (typeof name !== "string" || !TOOL_NAME.test(name)) throw bad(`tools[${i}] has an invalid name`);
		if (seen.has(name)) throw bad(`duplicate tool name ${name}`);
		seen.add(name);
		if (description !== undefined && typeof description !== "string") throw bad(`${name}: description is not a string`);
		if (!isRecord(inputSchema)) throw bad(`${name}: inputSchema is not an object`);
		return {
			name,
			...(typeof title === "string" && title.trim() ? { title } : {}),
			...(description === undefined ? {} : { description }),
			inputSchema,
		};
	});
}
