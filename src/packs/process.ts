/**
 * Running external programs for packs: argv arrays only (never a shell), an
 * optional stdin payload, abort and timeout. Packs take a `CommandRunner` so
 * their tests never start a real program.
 */
import { spawn } from "node:child_process";

export interface CommandResult {
	stdout: Buffer;
	stderr: string;
	code: number;
}

export interface RunCommandOptions {
	/** Written to the program's stdin, which is then closed. */
	input?: string;
	signal?: AbortSignal;
	/** Default 30 s. */
	timeoutMs?: number;
}

/** Runs `cmd` with `args`; resolves with the exit code (non-zero is not an error), rejects when it cannot start, times out or is aborted. */
export type CommandRunner = (cmd: string, args: readonly string[], opts?: RunCommandOptions) => Promise<CommandResult>;

/** Output above this size is cut (the run keeps going). */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export const runCommand: CommandRunner = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) => {
		if (opts.signal?.aborted) return reject(new Error(`${cmd} was cancelled`));
		const child = spawn(cmd, [...args], { stdio: ["pipe", "pipe", "pipe"], shell: false });
		const out: Buffer[] = [];
		let outBytes = 0;
		let err = "";
		let failure: Error | undefined;
		const stop = (why: Error) => {
			failure ??= why;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(() => stop(new Error(`${cmd} timed out after ${opts.timeoutMs ?? 30_000} ms`)), opts.timeoutMs ?? 30_000);
		const onAbort = () => stop(new Error(`${cmd} was cancelled`));
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (c: Buffer) => {
			if (outBytes >= MAX_OUTPUT_BYTES) return;
			out.push(c);
			outBytes += c.length;
		});
		child.stderr.on("data", (c: Buffer) => {
			if (err.length < 64 * 1024) err += c.toString("utf8");
		});
		child.stdin.on("error", () => {}); // the program may exit without reading stdin
		child.stdin.end(opts.input ?? "");
		child.on("error", (e) => {
			failure ??= (e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`${cmd} was not found`) : e;
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			if (failure) reject(failure);
			else resolve({ stdout: Buffer.concat(out), stderr: err, code: code ?? 1 });
		});
	});

/** Cuts `text` to at most `maxBytes` UTF-8 bytes, saying so. */
export function boundText(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	// Drop a trailing partial character.
	return `${buf.subarray(0, maxBytes).toString("utf8").replace(/�$/, "")}\n[truncated: ${buf.length} bytes, showing the first ${maxBytes}]`;
}
