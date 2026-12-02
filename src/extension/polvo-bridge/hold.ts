/**
 * Transparent hold loop (architecture §3.2 point 4; G10).
 *
 * A call that answers `{"status":"pending","handle","note"?}` is resumed with
 * `wait({handle})` until the result is final; each round is reported through
 * `onUpdate`. The model never sees `wait`. The caller's `AbortSignal` goes to
 * every request. Three consecutive transport errors while waiting end the
 * hold (a hung proxy must not pin the run); there is no wall-clock cap here,
 * `limits.timeoutMs` and the host's watchdog govern that.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { BridgeTransportError, type McpCallResult, type PolvoClient, textOf } from "./client.ts";
import { WAIT_TOOL } from "./constants.ts";

export const DEFAULT_HOLD_MAX_ROUNDS = 10_000;
/** Consecutive transport errors inside the hold that end it. */
export const MAX_CONSECUTIVE_TRANSPORT_ERRORS = 3;
/** Text results above this many UTF-8 bytes are cut in the middle. */
export const MAX_RESULT_BYTES = 100 * 1024;

export interface Pending {
	status: "pending";
	handle: string;
	note?: string;
}

export interface AppToolDetails {
	origin: "app";
	tool: string;
	rounds: number;
	handle?: string;
	structured?: unknown;
	truncatedBytes?: number;
}

export interface HoldOptions {
	maxRounds?: number;
	/** Pause before retrying a `wait` after a transport error. Default 250 ms. */
	retryDelayMs?: number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** A hold is a non-error result whose only content is one text block `{"status":"pending","handle":…}`. */
export function pendingOf(result: McpCallResult): Pending | undefined {
	if (result.isError) return undefined;
	const content = result.content ?? [];
	if (content.length !== 1 || content[0]?.type !== "text") return undefined;
	try {
		const parsed: unknown = JSON.parse(textOf(result));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const { status, handle, note } = parsed as Record<string, unknown>;
		if (status !== "pending" || typeof handle !== "string" || handle === "") return undefined;
		return { status, handle, ...(typeof note === "string" && note !== "" ? { note } : {}) };
	} catch {
		return undefined;
	}
}

/** Calls `name`, holding through pending answers. Throws on a tool error (pi then marks the call `isError`). */
export async function callWithHold(
	client: PolvoClient,
	name: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<AppToolDetails> | undefined,
	opts: HoldOptions = {},
): Promise<AgentToolResult<AppToolDetails>> {
	const maxRounds = opts.maxRounds ?? DEFAULT_HOLD_MAX_ROUNDS;
	const retryDelayMs = opts.retryDelayMs ?? 250;
	const pause = opts.sleep ?? ((ms: number, s?: AbortSignal) => sleep(ms, undefined, s ? { signal: s } : undefined));

	let result = await client.callTool(name, params, signal);
	let rounds = 0;
	let handle: string | undefined;
	for (let pending = pendingOf(result); pending !== undefined; pending = pendingOf(result)) {
		rounds++;
		handle = pending.handle;
		if (rounds > maxRounds) throw new Error(`${name} is still pending after ${maxRounds} waits (handle ${handle})`);
		onUpdate?.({
			content: [{ type: "text", text: pending.note ?? "waiting…" }],
			details: { origin: "app", tool: name, rounds, handle },
		});
		result = await waitOnce(client, handle, signal, retryDelayMs, pause);
	}

	if (result.isError) throw new Error(textOf(result) || `${name} failed`);
	const { content, truncatedBytes } = mapContent(result);
	return {
		content,
		details: {
			origin: "app",
			tool: name,
			rounds,
			...(handle === undefined ? {} : { handle }),
			...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
			...(truncatedBytes > 0 ? { truncatedBytes } : {}),
		},
	};
}

async function waitOnce(
	client: PolvoClient,
	handle: string,
	signal: AbortSignal | undefined,
	retryDelayMs: number,
	pause: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<McpCallResult> {
	for (let failures = 0; ; ) {
		try {
			return await client.callTool(WAIT_TOOL, { handle }, signal);
		} catch (err) {
			if (signal?.aborted || !(err instanceof BridgeTransportError)) throw err;
			failures++;
			if (failures >= MAX_CONSECUTIVE_TRANSPORT_ERRORS) {
				throw new Error(`waiting on handle ${handle} failed ${failures} times in a row: ${err.message}`, { cause: err });
			}
			await pause(retryDelayMs, signal);
		}
	}
}

type ToolContent = AgentToolResult<unknown>["content"][number];

/** MCP content → pi content. Unknown block types become their JSON text. Oversized text is cut in the middle. */
export function mapContent(result: McpCallResult, maxBytes = MAX_RESULT_BYTES): { content: ToolContent[]; truncatedBytes: number } {
	const blocks: ToolContent[] = [];
	for (const c of result.content ?? []) {
		if (c.type === "text" && typeof c.text === "string") blocks.push({ type: "text", text: c.text });
		else if (c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string") blocks.push({ type: "image", data: c.data, mimeType: c.mimeType });
		else blocks.push({ type: "text", text: JSON.stringify(c) });
	}
	if (blocks.length === 0 && result.structuredContent !== undefined) blocks.push({ type: "text", text: JSON.stringify(result.structuredContent) });

	const texts = blocks.filter((b): b is Extract<ToolContent, { type: "text" }> => b.type === "text");
	const total = texts.reduce((n, b) => n + Buffer.byteLength(b.text, "utf8"), 0);
	if (total <= maxBytes) return { content: blocks, truncatedBytes: 0 };
	const { text, cut } = truncateMiddle(texts.map((b) => b.text).join("\n"), maxBytes);
	return { content: [{ type: "text", text }, ...blocks.filter((b) => b.type !== "text")], truncatedBytes: cut };
}

/** Keeps the head and tail of `text` within `maxBytes` UTF-8 bytes, with a marker naming what was cut. */
export function truncateMiddle(text: string, maxBytes: number): { text: string; cut: number } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, cut: 0 };
	const markerOf = (n: number) => `\n\n[… ${n} bytes of tool output truncated by octopi …]\n\n`;
	const budget = Math.max(0, maxBytes - Buffer.byteLength(markerOf(buf.length), "utf8"));
	const headBytes = Math.ceil(budget / 2);
	const tailBytes = budget - headBytes;
	const head = buf.subarray(0, headBytes).toString("utf8").replace(/\uFFFD+$/, "");
	const tail = buf.subarray(buf.length - tailBytes).toString("utf8").replace(/^\uFFFD+/, "");
	const cut = buf.length - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
	return { text: `${head}${markerOf(cut)}${tail}`, cut };
}
