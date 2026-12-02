/**
 * The terminal host (architecture §2.1, S11) behind `octopi exec`.
 *
 * - `text` mode: assistant text streams to stdout; one compact status line per
 *   tool (and every error) goes to stderr, so `octopi exec … > out.txt`
 *   captures the answer alone.
 * - `jsonl` mode: every frame goes to stdout as `octopi/1` JSONL, exactly what
 *   `octopi run` would emit (for scripts and evals).
 *
 * Approvals are asked on the terminal (`[y/N]`, default no) when there is one;
 * without a terminal they are denied, so unattended runs need `--autonomy`.
 * SIGINT/SIGTERM abort the run; a second SIGINT exits at once.
 */
import { createInterface } from "node:readline";
import type { PermissionDecision, PermissionRequest } from "../policy/broker.ts";
import type { OutboundFrame } from "../protocol/types.ts";
import type { Host, InitSecrets } from "./host.ts";
import { encodeOutboundFrame } from "./jsonl-host.ts";
import type { Redactor } from "./redact.ts";

export type TtyPrompt = (question: string, signal: AbortSignal) => Promise<string | undefined>;

export interface TtyHostOptions {
	mode: "text" | "jsonl";
	/** The answer stream (stdout). */
	out: (s: string) => void;
	/** Status lines (stderr). */
	err: (s: string) => void;
	redactor: Redactor;
	/** Asks one question on the terminal; `undefined` when there is no terminal (approvals are then denied). */
	prompt?: TtyPrompt;
	/** Listen for SIGINT/SIGTERM (default true). */
	signals?: boolean;
	/** Run secrets for `init`; standalone runs have none. */
	secrets?: InitSecrets;
}

export const NO_TERMINAL_NOTE = "there is no terminal to approve it (pass --autonomy to allow approval-gated tools)";

export class TtyHost implements Host {
	private readonly opts: TtyHostOptions;
	private readonly abortListeners: Array<(reason: string) => void> = [];
	private abortReason: string | undefined;
	private readonly abortController = new AbortController();
	private midLine = false;
	private queue: Promise<unknown> = Promise.resolve();
	private closed = false;
	private sigints = 0;
	/** The run's `result` frame, once seen. */
	result: Extract<OutboundFrame, { type: "result" }> | undefined;
	/** The conversation id, once announced. */
	conversationId: string | undefined;
	private costMicrousd = 0;
	private readonly onSignal = (signal: NodeJS.Signals) => {
		if (signal === "SIGINT" && ++this.sigints > 1) process.exit(130);
		this.abort(signal);
	};

	constructor(opts: TtyHostOptions) {
		this.opts = opts;
		if (opts.signals !== false) {
			process.on("SIGINT", this.onSignal);
			process.on("SIGTERM", this.onSignal);
		}
	}

	async init(): Promise<InitSecrets> {
		return this.opts.secrets ?? { modelToken: null, mcpToken: null };
	}

	emit(frame: OutboundFrame): void {
		if (this.closed) return;
		const safe = this.opts.redactor.value(frame);
		if (safe.type === "result") this.result = safe;
		if (safe.type === "conversation") this.conversationId = safe.id;
		if (safe.type === "cost") this.costMicrousd += safe.microusd;
		if (this.opts.mode === "jsonl") {
			this.opts.out(encodeOutboundFrame(safe));
			return;
		}
		switch (safe.type) {
			case "text":
				if (safe.text === "") return;
				this.opts.out(safe.text);
				this.midLine = !safe.text.endsWith("\n");
				return;
			case "tool":
				if (safe.phase === "start") this.status(`→ ${safe.summary}`);
				else if (safe.phase === "end" && safe.blocked) this.status(`  ✗ blocked: ${safe.blocked.reason}`);
				else if (safe.phase === "end" && !safe.ok) this.status(`  ✗ ${firstLine(safe.output.text) || "failed"}`);
				return;
			case "error":
				this.status(`octopi: ${safe.fatal ? "error" : "warning"}: ${safe.message}`);
				return;
			case "log":
				if (safe.level === "warn") this.status(`octopi: ${safe.message}`);
				return;
			case "compacted":
				this.status("octopi: the conversation was compacted");
				return;
			case "result": {
				this.endLine();
				const cost = this.costMicrousd > 0 ? ` · $${(this.costMicrousd / 1e6).toFixed(4)}` : "";
				const session = this.conversationId ? ` · session ${this.conversationId}` : "";
				const how = safe.ok ? "done" : `stopped: ${safe.stopReason}`;
				this.opts.err(`[${how} · ${safe.numTurns} turn${safe.numTurns === 1 ? "" : "s"}${cost}${session}]\n`);
				return;
			}
			default:
				return;
		}
	}

	askPermission(req: PermissionRequest, signal?: AbortSignal): Promise<PermissionDecision> {
		if (this.abortReason !== undefined || signal?.aborted) return Promise.resolve({ decision: "cancel" });
		const prompt = this.opts.prompt;
		if (!prompt || this.closed) return Promise.resolve({ decision: "deny", note: NO_TERMINAL_NOTE });
		// One question at a time: parallel tool calls queue up.
		const next = this.queue.then(async (): Promise<PermissionDecision> => {
			if (this.abortReason !== undefined || signal?.aborted) return { decision: "cancel" };
			const both = signal ? AbortSignal.any([signal, this.abortController.signal]) : this.abortController.signal;
			this.endLine();
			const question = this.opts.redactor.text(`? ${req.summary}\n  ${req.reason}. Allow? [y/N] `);
			let answer: string | undefined;
			try {
				answer = await prompt(question, both);
			} catch {
				return { decision: "cancel" };
			}
			if (both.aborted) return { decision: "cancel" };
			if (answer === undefined) return { decision: "deny", note: NO_TERMINAL_NOTE };
			return /^\s*y(es)?\s*$/i.test(answer) ? { decision: "allow" } : { decision: "deny" };
		});
		this.queue = next.catch(() => {});
		return next;
	}

	onAbort(cb: (reason: string) => void): void {
		if (this.abortReason !== undefined) cb(this.abortReason);
		else this.abortListeners.push(cb);
	}

	abort(reason: string): void {
		if (this.abortReason !== undefined) return;
		this.abortReason = reason;
		this.abortController.abort();
		for (const cb of this.abortListeners.splice(0)) cb(reason);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		process.off("SIGINT", this.onSignal);
		process.off("SIGTERM", this.onSignal);
		this.endLine();
	}

	private status(line: string): void {
		this.endLine();
		this.opts.err(`${line}\n`);
	}

	private endLine(): void {
		if (!this.midLine) return;
		this.midLine = false;
		this.opts.out("\n");
	}
}

function firstLine(s: string): string {
	const line = s.trim().split("\n", 1)[0] ?? "";
	return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * A `TtyPrompt` on the process's terminal, or `undefined` when stdin or stderr
 * is not a TTY. Ctrl-C at the question aborts the run (`onInterrupt`).
 */
export function terminalPrompt(onInterrupt: () => void): TtyPrompt | undefined {
	if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
	return (question, signal) =>
		new Promise((resolve) => {
			const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
			let settled = false;
			const finish = (answer: string | undefined) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				rl.close();
				process.stdin.pause();
				resolve(answer);
			};
			const onAbort = () => finish(undefined);
			signal.addEventListener("abort", onAbort, { once: true });
			rl.on("SIGINT", () => {
				process.stderr.write("\n");
				finish(undefined);
				onInterrupt();
			});
			rl.on("close", () => finish(undefined));
			rl.question(question, (answer) => finish(answer));
		});
}
