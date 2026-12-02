/**
 * Polvo's stdio host (architecture §3.0): `octopi/1` frames in on stdin, out on
 * stdout.
 *
 * - The first inbound line must be `init` (10 s deadline); its secrets are
 *   handed to the runtime and never stored anywhere else.
 * - Afterwards `permission_response` settles a pending request and `abort`
 *   aborts. stdin EOF and SIGTERM/SIGINT are aborts too, and every pending
 *   permission resolves `cancel`.
 * - Every outbound frame is redacted, then strict-LF encoded.
 *
 * `installStdioGuard` makes stdout frames-only for the process: `console.*`
 * goes to stderr, stray `process.stdout.write` calls are diverted to stderr,
 * and everything written to stderr is redacted.
 */
import type { Readable } from "node:stream";
import type { PermissionDecision, PermissionRequest } from "../policy/broker.ts";
import { encodeFrame, FrameError, JsonlDecoder } from "../protocol/codec.ts";
import type { OutboundFrame } from "../protocol/types.ts";
import { type Host, HostInitError, type InitSecrets } from "./host.ts";
import type { Redactor } from "./redact.ts";

export const INIT_TIMEOUT_MS = 10_000;
/** Oversize frames are retried with their long text cut to this many characters (tail kept). */
const SHRUNK_TEXT_CHARS = 1024 * 1024;

export type LineWriter = (line: string, cb?: (err?: Error | null) => void) => boolean;

export interface JsonlHostOptions {
	input: Readable;
	write: LineWriter;
	redactor: Redactor;
	initTimeoutMs?: number;
	/** Listen for SIGTERM/SIGINT (default true). */
	signals?: boolean;
	/** Diagnostics (already redacted by the stdio guard in production). Default: stderr. */
	warn?: (message: string) => void;
}

interface Pending {
	resolve: (d: PermissionDecision) => void;
	cleanup: () => void;
}

export class JsonlHost implements Host {
	private readonly opts: JsonlHostOptions;
	private readonly decoder = new JsonlDecoder();
	private readonly pending = new Map<string, Pending>();
	private readonly abortListeners: Array<(reason: string) => void> = [];
	private abortReason: string | undefined;
	private initState: "waiting" | "done" | "failed" = "waiting";
	private initWaiter: { resolve: (s: InitSecrets) => void; reject: (e: Error) => void } | undefined;
	private initResult: { ok: true; secrets: InitSecrets } | { ok: false; error: HostInitError } | undefined;
	private initTimer: NodeJS.Timeout | undefined;
	private closed = false;
	private readonly onData = (chunk: Buffer | string) => this.handleChunk(chunk);
	private readonly onEnd = () => this.handleEnd();
	private readonly onSignal = (signal: NodeJS.Signals) => this.handleAbortSource(signal);

	constructor(opts: JsonlHostOptions) {
		this.opts = opts;
		opts.input.on("data", this.onData);
		opts.input.on("end", this.onEnd);
		if (opts.signals !== false) {
			process.on("SIGTERM", this.onSignal);
			process.on("SIGINT", this.onSignal);
		}
		this.initTimer = setTimeout(
			() => this.failInit(`no init frame within ${opts.initTimeoutMs ?? INIT_TIMEOUT_MS} ms`),
			opts.initTimeoutMs ?? INIT_TIMEOUT_MS,
		);
	}

	init(): Promise<InitSecrets> {
		if (this.initResult) return this.initResult.ok ? Promise.resolve(this.initResult.secrets) : Promise.reject(this.initResult.error);
		return new Promise((resolve, reject) => (this.initWaiter = { resolve, reject }));
	}

	emit(frame: OutboundFrame): void {
		if (this.closed) return;
		this.opts.write(encodeOutboundFrame(this.opts.redactor.value(frame)));
	}

	askPermission(req: PermissionRequest, signal?: AbortSignal): Promise<PermissionDecision> {
		if (this.abortReason !== undefined || signal?.aborted) return Promise.resolve({ decision: "cancel" });
		if (this.closed) return Promise.resolve({ decision: "deny", note: "the host is gone" });
		return new Promise((resolve) => {
			const onAbort = () => settle({ decision: "cancel" });
			const cleanup = () => signal?.removeEventListener("abort", onAbort);
			const settle = (d: PermissionDecision) => {
				if (!this.pending.delete(req.id)) return;
				cleanup();
				resolve(d);
			};
			this.pending.set(req.id, { resolve: settle, cleanup });
			signal?.addEventListener("abort", onAbort, { once: true });
			this.emit({
				type: "permission_request",
				id: req.id,
				toolCallId: req.toolCallId,
				tool: req.tool,
				summary: req.summary,
				...(req.input === undefined ? {} : { input: req.input }),
				reason: req.reason,
			});
		});
	}

	onAbort(cb: (reason: string) => void): void {
		if (this.abortReason !== undefined) cb(this.abortReason);
		else this.abortListeners.push(cb);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.initTimer);
		this.opts.input.off("data", this.onData);
		this.opts.input.off("end", this.onEnd);
		this.opts.input.pause();
		process.off("SIGTERM", this.onSignal);
		process.off("SIGINT", this.onSignal);
		for (const p of [...this.pending.values()]) p.resolve({ decision: "cancel" });
		await new Promise<void>((resolve) => this.opts.write("", () => resolve()));
	}

	private handleChunk(chunk: Buffer | string): void {
		for (const r of this.decoder.push(chunk)) {
			if (!r.ok) {
				if (this.initState === "waiting") this.failInit(`invalid init line: ${r.error.message}`);
				else this.warn(`ignored an inbound line: ${r.error.message}`);
				continue;
			}
			this.handleFrame(r.value);
		}
	}

	private handleFrame(value: unknown): void {
		if (this.initState === "failed") return;
		if (this.initState === "waiting") {
			const secrets = parseInit(value);
			if (typeof secrets === "string") return this.failInit(secrets);
			this.initState = "done";
			clearTimeout(this.initTimer);
			this.initResult = { ok: true, secrets };
			this.initWaiter?.resolve(secrets);
			return;
		}
		const f = isRecord(value) ? value : {};
		if (f.type === "abort") {
			this.fireAbort(typeof f.reason === "string" && f.reason ? f.reason : "abort");
		} else if (f.type === "permission_response" && typeof f.id === "string" && isDecision(f.decision)) {
			const p = this.pending.get(f.id);
			if (!p) return this.warn(`permission_response for unknown request ${f.id}`);
			p.resolve({ decision: f.decision, ...(typeof f.note === "string" ? { note: f.note } : {}) });
		} else {
			this.warn(`ignored an unexpected inbound frame (type ${JSON.stringify(f.type)})`);
		}
	}

	private handleEnd(): void {
		for (const r of this.decoder.end()) if (!r.ok) this.warn(`ignored an inbound line: ${r.error.message}`);
		if (this.initState === "waiting") this.failInit("stdin closed before the init frame");
		else this.fireAbort("stdin closed");
	}

	private handleAbortSource(signal: string): void {
		if (this.initState === "waiting") this.failInit(`${signal} before the init frame`);
		else this.fireAbort(signal);
	}

	private failInit(message: string): void {
		if (this.initState !== "waiting") return;
		this.initState = "failed";
		clearTimeout(this.initTimer);
		const error = new HostInitError(message);
		this.initResult = { ok: false, error };
		this.initWaiter?.reject(error);
	}

	private fireAbort(reason: string): void {
		if (this.abortReason !== undefined) return;
		this.abortReason = reason;
		for (const p of [...this.pending.values()]) p.resolve({ decision: "cancel" });
		for (const cb of this.abortListeners.splice(0)) cb(reason);
	}

	private warn(message: string): void {
		(this.opts.warn ?? ((m: string) => process.stderr.write(`octopi: ${m}\n`)))(message);
	}
}

/** Returns the init secrets, or a reason the frame is not a valid `init`. */
function parseInit(value: unknown): InitSecrets | string {
	if (!isRecord(value) || value.type !== "init") return "the first frame must be init";
	if (value.v !== 1) return `unsupported init version ${JSON.stringify(value.v)} (expected 1)`;
	const s = value.secrets;
	const tokenOk = (t: unknown) => t === null || typeof t === "string";
	if (!isRecord(s) || !tokenOk(s.modelToken) || !tokenOk(s.mcpToken)) return "init.secrets must carry modelToken and mcpToken (string or null)";
	return { modelToken: (s.modelToken as string | null) || null, mcpToken: (s.mcpToken as string | null) || null };
}

function isDecision(v: unknown): v is PermissionDecision["decision"] {
	return v === "allow" || v === "deny" || v === "cancel";
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * One `octopi/1` line for an (already redacted) outbound frame. A frame too big
 * to encode is retried shrunk, else replaced by a `frame_dropped` warning: emit never throws on size.
 */
export function encodeOutboundFrame(frame: OutboundFrame): string {
	try {
		return encodeFrame(frame);
	} catch (err) {
		if (!(err instanceof FrameError)) throw err;
		try {
			return encodeFrame(shrink(frame));
		} catch {
			return encodeFrame({ type: "log", level: "warn", code: "frame_dropped", message: `a ${frame.type} frame could not be encoded: ${err.message}` });
		}
	}
}

/** Cuts the long free-text parts of a frame (keeping their tail) and drops tool input. */
function shrink(frame: OutboundFrame): OutboundFrame {
	const cut = (s: string) => (s.length > SHRUNK_TEXT_CHARS ? `…[truncated]${s.slice(-SHRUNK_TEXT_CHARS)}` : s);
	const f = { ...frame } as Record<string, unknown>;
	if (typeof f.text === "string") f.text = cut(f.text);
	if (typeof f.message === "string") f.message = cut(f.message);
	if (isRecord(f.output) && typeof f.output.text === "string") f.output = { ...f.output, text: cut(f.output.text) };
	if ("input" in f) delete f.input;
	if (Array.isArray(f.diff)) delete f.diff;
	return f as unknown as OutboundFrame;
}

// ---------------------------------------------------------------------------
// stdout purity
// ---------------------------------------------------------------------------

export interface StdioGuard {
	/** Writes to the real stdout: the host's only way out. */
	writeStdout: LineWriter;
	restore(): void;
}

type WriteFn = typeof process.stdout.write;

/** Makes stdout frames-only and stderr redacted for the whole process. */
export function installStdioGuard(redactor: Redactor): StdioGuard {
	const out = process.stdout;
	const err = process.stderr;
	const origOut = out.write;
	const origErr = err.write;
	const realOut = origOut.bind(out) as (chunk: string, cb?: (e?: Error | null) => void) => boolean;
	const realErr = origErr.bind(err) as (...args: unknown[]) => boolean;
	const saved = { log: console.log, info: console.info, debug: console.debug, trace: console.trace, dir: console.dir };

	const redactedErr = ((chunk: unknown, ...rest: unknown[]) => {
		const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : String(chunk);
		const callback = rest.find((r) => typeof r === "function");
		return callback ? realErr(redactor.text(text), callback) : realErr(redactor.text(text));
	}) as WriteFn;
	err.write = redactedErr;
	// Anything but the host writing to stdout is a bug: keep it out of the frame stream.
	out.write = ((chunk: unknown, ...rest: unknown[]) => (redactedErr as (...a: unknown[]) => boolean)(chunk, ...rest)) as WriteFn;
	console.log = console.error;
	console.info = console.error;
	console.debug = console.error;
	console.trace = (...args: unknown[]) => console.error(...args);
	console.dir = (obj: unknown) => console.error(obj);

	return {
		writeStdout: (line, cb) => realOut(line, cb),
		restore() {
			out.write = origOut;
			err.write = origErr;
			Object.assign(console, saved);
		},
	};
}
