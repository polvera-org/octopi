/**
 * Drives a real `pi --mode rpc` child process over strict-LF JSONL.
 *
 * Isolation: every run gets its own HOME, `--agent-dir` and `--session-dir`
 * under a temp root, a minimal environment (no inherited provider keys), and
 * `PI_OFFLINE=1`, so nothing from a user `~/.pi` or the network leaks in.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Absolute path to the pinned pi CLI entry (`bin.pi` = `dist/bundle/cli.js`).
 * The package `exports` only `.` and `./rpc-entry`, so resolve `.` (`dist/index.js`)
 * and step to the bundle next to it.
 */
export const PI_CLI = join(
	dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
	"bundle/cli.js",
);

/** The Phase 0 env-driven bridge, loaded into `pi --mode rpc` via `-e` by the pi-canary tests. */
export const BRIDGE_EXTENSION = join(dirname(fileURLToPath(import.meta.url)), "../pi-canary/extensions/polvo-bridge.ts");

export type RpcRecord = { type: string; [key: string]: unknown };

export interface RpcResponseRecord extends RpcRecord {
	type: "response";
	id?: string;
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
}

export interface UiRequest extends RpcRecord {
	type: "extension_ui_request";
	id: string;
	method: string;
}

export type UiResponder = (req: UiRequest) => Record<string, unknown> | undefined;

/** A temp sandbox: HOME, agent dir, session dir and a workdir for one test. */
export class Sandbox {
	readonly root = mkdtempSync(join(tmpdir(), "octopi-spike-"));
	readonly home = join(this.root, "home");
	readonly agentDir = join(this.root, "agent");
	readonly sessionDir = join(this.root, "sessions");
	readonly workdir = join(this.root, "work");

	constructor() {
		for (const d of [this.home, this.agentDir, this.sessionDir, this.workdir]) mkdirSync(d, { recursive: true });
	}

	writeAgentFile(name: string, content: unknown): void {
		writeFileSync(join(this.agentDir, name), typeof content === "string" ? content : JSON.stringify(content, null, 2));
	}

	dispose(): void {
		rmSync(this.root, { recursive: true, force: true });
	}
}

export interface PiOptions {
	sandbox: Sandbox;
	args: string[];
	env?: Record<string, string>;
	/** Working directory for pi; defaults to `sandbox.workdir`. */
	cwd?: string;
	onUiRequest?: UiResponder;
}

/** Flags that strip every discovery source a user install could bleed in. */
export const ISOLATION_FLAGS = [
	"--offline",
	"--no-extensions",
	"--no-skills",
	"--no-prompt-templates",
	"--no-themes",
	"--no-context-files",
	"--no-approve",
] as const;

export class PiRpc {
	readonly records: RpcRecord[] = [];
	readonly rawLines: string[] = [];
	stderr = "";
	private readonly child: ChildProcessWithoutNullStreams;
	private buffer = "";
	private nextId = 0;
	private readonly pending = new Map<string, (r: RpcResponseRecord) => void>();
	private readonly listeners = new Set<() => void>();
	private exited: Promise<number | null>;
	private readonly opts: PiOptions;

	constructor(opts: PiOptions) {
		this.opts = opts;
		const { sandbox } = opts;
		this.child = spawn(
			process.execPath,
			[PI_CLI, "--mode", "rpc", "--agent-dir", sandbox.agentDir, "--session-dir", sandbox.sessionDir, ...opts.args],
			{
				cwd: opts.cwd ?? sandbox.workdir,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: sandbox.home,
					PI_OFFLINE: "1",
					PI_SKIP_VERSION_CHECK: "1",
					...opts.env,
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => {
			this.stderr += chunk;
		});
		this.exited = new Promise((resolve) => this.child.on("exit", (code) => resolve(code)));
	}

	/** Split strictly on LF (not readline: U+2028/U+2029 are valid inside JSON strings). */
	private onStdout(chunk: string): void {
		this.buffer += chunk;
		let nl = this.buffer.indexOf("\n");
		while (nl !== -1) {
			let line = this.buffer.slice(0, nl);
			this.buffer = this.buffer.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line.length > 0) this.onLine(line);
			nl = this.buffer.indexOf("\n");
		}
	}

	private onLine(line: string): void {
		this.rawLines.push(line);
		const record = JSON.parse(line) as RpcRecord;
		this.records.push(record);
		if (record.type === "response" && typeof record.id === "string") {
			const resolve = this.pending.get(record.id);
			if (resolve) {
				this.pending.delete(record.id);
				resolve(record as RpcResponseRecord);
			}
		}
		if (record.type === "extension_ui_request" && this.opts.onUiRequest) {
			const reply = this.opts.onUiRequest(record as UiRequest);
			if (reply) this.write({ type: "extension_ui_response", id: record.id, ...reply });
		}
		for (const l of this.listeners) l();
	}

	write(record: Record<string, unknown>): void {
		this.child.stdin.write(`${JSON.stringify(record)}\n`);
	}

	/** Send a command and resolve with its correlated `response` record. */
	send(command: Record<string, unknown>, timeoutMs = 15_000): Promise<RpcResponseRecord> {
		const id = `req-${++this.nextId}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`timeout waiting for response to ${String(command.type)}\nstderr:\n${this.stderr}`));
			}, timeoutMs);
			this.pending.set(id, (r) => {
				clearTimeout(timer);
				resolve(r);
			});
			this.write({ id, ...command });
		});
	}

	/** Resolve with the first record (from `fromIndex`) matching `predicate`. */
	waitFor(predicate: (r: RpcRecord) => boolean, timeoutMs = 15_000, fromIndex = 0): Promise<RpcRecord> {
		return new Promise((resolve, reject) => {
			const check = () => {
				const hit = this.records.slice(fromIndex).find(predicate);
				if (hit) {
					this.listeners.delete(check);
					clearTimeout(timer);
					resolve(hit);
				}
			};
			const timer = setTimeout(() => {
				this.listeners.delete(check);
				reject(
					new Error(
						`timeout waiting for record\nlast records:\n${this.rawLines.slice(-8).join("\n")}\nstderr:\n${this.stderr}`,
					),
				);
			}, timeoutMs);
			this.listeners.add(check);
			check();
		});
	}

	/** Send `prompt` and wait for the run to settle; returns the records of this run. */
	async promptAndSettle(message: string, timeoutMs = 20_000): Promise<RpcRecord[]> {
		const start = this.records.length;
		const res = await this.send({ type: "prompt", message });
		if (!res.success) throw new Error(`prompt rejected: ${res.error}`);
		await this.waitFor((r) => r.type === "agent_settled", timeoutMs, start);
		return this.records.slice(start);
	}

	/** Orderly shutdown: close stdin, then SIGKILL if it does not exit in time. */
	async close(graceMs = 5_000): Promise<number | null> {
		if (this.child.exitCode !== null) return this.child.exitCode;
		this.child.stdin.end();
		const timer = setTimeout(() => this.child.kill("SIGKILL"), graceMs);
		const code = await this.exited;
		clearTimeout(timer);
		return code;
	}
}

/** Write a per-run `models.json` pointing the `polvo` provider at a fake model proxy. */
export function writeModelProxyConfig(sandbox: Sandbox, baseUrl: string): void {
	sandbox.writeAgentFile("models.json", {
		providers: {
			"polvo-proxy": {
				baseUrl,
				api: "openai-completions",
				apiKey: "$OCTOPI_MODEL_PROXY_TOKEN",
				headers: { "X-Polvo-Run-Token": "$OCTOPI_MODEL_PROXY_TOKEN" },
				models: [
					{
						id: "fake-model",
						name: "Fake Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			},
		},
	});
}

export const MODEL_ARGS = ["--model", "polvo-proxy/fake-model"] as const;
