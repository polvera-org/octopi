/**
 * Strict-LF JSONL framing for `octopi/1`.
 *
 * - A frame is one JSON value followed by exactly one LF (`\n`). Only LF ends a
 *   line: U+2028/U+2029 are escaped on write and never split on read, and a lone
 *   CR is not a delimiter.
 * - Lines are measured in UTF-8 bytes and capped (8 MiB by default). The decoder
 *   rejects an oversize line once, discards it without buffering it, and
 *   resynchronises at the next LF.
 */

export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export type FrameErrorCode = "oversize" | "invalid_json" | "invalid_utf8" | "unterminated" | "unencodable";

export class FrameError extends Error {
	readonly code: FrameErrorCode;

	constructor(code: FrameErrorCode, message: string) {
		super(message);
		this.name = "FrameError";
		this.code = code;
	}
}

export type DecodeResult = { ok: true; value: unknown } | { ok: false; error: FrameError };

const LF = 0x0a;
const LINE_SEPARATORS = /[\u2028\u2029]/g;

/** Serialises `value` as one frame line (with its LF). Throws `FrameError` when it cannot. */
export function encodeFrame(value: unknown, maxBytes = MAX_FRAME_BYTES): string {
	const json = JSON.stringify(value) as string | undefined;
	if (json === undefined) throw new FrameError("unencodable", "value has no JSON representation");
	const line = json.replace(LINE_SEPARATORS, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));
	const bytes = Buffer.byteLength(line, "utf8");
	if (bytes > maxBytes) throw new FrameError("oversize", `frame is ${bytes} bytes, over the ${maxBytes}-byte cap`);
	return `${line}\n`;
}

/** Incremental reader: feed chunks with `push`, then call `end` at EOF. */
export class JsonlDecoder {
	private readonly maxBytes: number;
	private readonly utf8 = new TextDecoder("utf-8", { fatal: true });
	private pending: Buffer[] = [];
	private pendingBytes = 0;
	/** True while skipping the rest of a line already reported as oversize. */
	private discarding = false;

	constructor(options: { maxBytes?: number } = {}) {
		this.maxBytes = options.maxBytes ?? MAX_FRAME_BYTES;
	}

	push(chunk: Uint8Array | string): DecodeResult[] {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const out: DecodeResult[] = [];
		let start = 0;
		// LF (0x0a) never occurs inside a multi-byte UTF-8 sequence, so splitting bytes is safe.
		for (let lf = buf.indexOf(LF, start); lf !== -1; lf = buf.indexOf(LF, start)) {
			this.append(buf.subarray(start, lf), out);
			this.flushLine(out);
			start = lf + 1;
		}
		this.append(buf.subarray(start), out);
		return out;
	}

	end(): DecodeResult[] {
		const unterminated = this.pendingBytes > 0 && !this.discarding;
		this.reset();
		return unterminated ? [{ ok: false, error: new FrameError("unterminated", "input ended inside a frame (no trailing LF)") }] : [];
	}

	private append(part: Buffer, out: DecodeResult[]): void {
		if (this.discarding || part.length === 0) return;
		if (this.pendingBytes + part.length > this.maxBytes) {
			out.push({ ok: false, error: new FrameError("oversize", `frame exceeds the ${this.maxBytes}-byte cap`) });
			this.pending = [];
			this.pendingBytes = 0;
			this.discarding = true;
			return;
		}
		this.pending.push(part);
		this.pendingBytes += part.length;
	}

	private flushLine(out: DecodeResult[]): void {
		const line = this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending, this.pendingBytes);
		const skip = this.discarding;
		this.reset();
		if (skip) return;
		let text: string;
		try {
			text = this.utf8.decode(line);
		} catch {
			out.push({ ok: false, error: new FrameError("invalid_utf8", "frame is not valid UTF-8") });
			return;
		}
		if (text.trim() === "") return;
		try {
			out.push({ ok: true, value: JSON.parse(text) as unknown });
		} catch (err) {
			out.push({ ok: false, error: new FrameError("invalid_json", `frame is not valid JSON: ${(err as Error).message}`) });
		}
	}

	private reset(): void {
		this.pending = [];
		this.pendingBytes = 0;
		this.discarding = false;
	}
}
