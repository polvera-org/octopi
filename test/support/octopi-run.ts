/**
 * Drives the real `node dist/cli.js run --config <file>` as a child process,
 * the way `@polvo/plugin-octopi` will: a run dir holding the config, an `init`
 * frame first on stdin, frames read from stdout.
 *
 * The child's environment is built from scratch (no inheritance), like the
 * plugin's `LaunchSpec`: HOME, PATH, TMPDIR, PI_* only.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunConfigV1 } from "../../src/protocol/run-config.ts";
import type { InboundFrame, OutboundFrame } from "../../src/protocol/types.ts";

export const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
export const MODEL_TOKEN = "octopi-model-token-5f0c1e2d3a4b59687766554433221100";

/** Temp layout of one Polvo run: HOME, runDir (config, agent, skills, tmp), stateDir sessions, workdirs. */
export class RunSandbox {
	readonly root = mkdtempSync(join(tmpdir(), "octopi-run-"));
	readonly home = join(this.root, "home");
	readonly runDir = join(this.root, "run");
	readonly runTmp = join(this.runDir, "tmp");
	readonly stateDir = join(this.root, "state");
	readonly sessionDir = join(this.stateDir, "octopi", "sessions");
	readonly workdir = join(this.root, "work");
	/** A second workdir (resume from another cwd). */
	readonly workdir2 = join(this.root, "work-2");
	/** Not in any root. */
	readonly outside = join(this.root, "outside");
	readonly configPath = join(this.runDir, "octopi-run.json");

	constructor() {
		for (const d of [this.home, this.runTmp, this.sessionDir, this.workdir, this.workdir2, this.outside]) mkdirSync(d, { recursive: true });
	}

	/** A complete config for this sandbox; `tools: null` unless a proxy URL is given. */
	config(llmBaseUrl: string, toolsUrl: string | null = null): RunConfigV1 {
		return {
			v: 1,
			runId: "run-1",
			purpose: "turn",
			cwd: this.workdir,
			prompt: { text: "hello", attachments: [] },
			instructions: "You are octopi, a careful engineer.",
			skills: [],
			model: {
				provider: "polvo",
				id: "fake-model",
				api: "openai-completions",
				baseUrl: llmBaseUrl,
				auth: { kind: "run-token" },
				headers: { "x-polvo-run-token": "${token}" },
				contextWindow: 200_000,
				maxTokens: 8_192,
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				input: ["text"],
				reasoning: false,
			},
			session: { dir: this.sessionDir, conversationId: null, fork: false },
			policy: {
				permission: "edit",
				profile: "standard",
				network: true,
				autonomy: false,
				roots: [
					{ path: this.workdir, access: "rw" },
					{ path: this.workdir2, access: "rw" },
				],
				protectedPaths: [this.runDir, this.stateDir],
			},
			tools: toolsUrl === null ? null : { url: toolsUrl },
			limits: { timeoutMs: 600_000, idleTimeoutMs: 120_000, maxTurns: 50, maxCostMicrousd: 5_000_000, killGraceMs: 5_000 },
			priorCostMicrousd: 0,
			hardBudget: false,
			packs: [],
			computer: null,
		};
	}

	writeConfig(cfg: RunConfigV1 | string): void {
		writeFileSync(this.configPath, typeof cfg === "string" ? cfg : JSON.stringify(cfg), { mode: 0o600 });
	}

	sessionFiles(): string[] {
		return readdirSync(this.sessionDir).filter((n) => n.endsWith(".jsonl")).sort();
	}

	/** Every file under the sandbox, relative to its root. */
	files(): string[] {
		return (readdirSync(this.root, { recursive: true, withFileTypes: true }) as Array<{ isFile(): boolean; parentPath: string; name: string }>)
			.filter((e) => e.isFile())
			.map((e) => relative(this.root, join(e.parentPath, e.name)))
			.sort();
	}

	/** Concatenated bytes of every file (secret scans). */
	allFileText(): string {
		return this.files()
			.map((f) => readFileSync(join(this.root, f), "utf8"))
			.join("\n");
	}

	dispose(): void {
		rmSync(this.root, { recursive: true, force: true });
	}
}

export interface SpawnOptions {
	/** `null`: send no init frame. Default: init with `MODEL_TOKEN` and `mcpToken`. */
	init?: InboundFrame | null;
	mcpToken?: string | null;
	/** Close stdin right after init. */
	closeStdin?: boolean;
	/** Answers permission requests automatically. */
	onPermission?: (req: Extract<OutboundFrame, { type: "permission_request" }>) => "allow" | "deny" | "cancel" | undefined;
}

export interface RunOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	frames: OutboundFrame[];
	stdout: string;
	stderr: string;
}

export class OctopiProcess {
	readonly child: ChildProcessWithoutNullStreams;
	readonly frames: OutboundFrame[] = [];
	stdout = "";
	stderr = "";
	readonly exited: Promise<RunOutcome>;
	private buffered = "";
	private readonly waiters: Array<{ pred: (f: OutboundFrame) => boolean; resolve: (f: OutboundFrame) => void }> = [];

	constructor(sandbox: RunSandbox, opts: SpawnOptions = {}) {
		this.child = spawn(process.execPath, [CLI, "run", "--config", sandbox.configPath], {
			cwd: sandbox.workdir,
			env: {
				HOME: sandbox.home,
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				TMPDIR: sandbox.runTmp,
				PI_CODING_AGENT_DIR: join(sandbox.runDir, "agent"),
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child.stdout.setEncoding("utf8");
		this.child.stderr.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk, opts));
		this.child.stderr.on("data", (chunk: string) => (this.stderr += chunk));
		this.child.stdin.on("error", () => {}); // the child may exit before we write
		this.exited = new Promise((resolve) =>
			this.child.on("close", (code, signal) => resolve({ code, signal, frames: this.frames, stdout: this.stdout, stderr: this.stderr })),
		);
		const init = opts.init === undefined ? { type: "init" as const, v: 1 as const, secrets: { modelToken: MODEL_TOKEN, mcpToken: opts.mcpToken ?? null } } : opts.init;
		if (init !== null) this.send(init);
		if (opts.closeStdin) this.child.stdin.end();
	}

	send(frame: InboundFrame | Record<string, unknown>): void {
		if (!this.child.stdin.writable) return;
		this.child.stdin.write(`${JSON.stringify(frame)}\n`);
	}

	closeStdin(): void {
		this.child.stdin.end();
	}

	waitFor(pred: (f: OutboundFrame) => boolean, timeoutMs = 15_000): Promise<OutboundFrame> {
		const hit = this.frames.find(pred);
		if (hit) return Promise.resolve(hit);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no matching frame within ${timeoutMs} ms; got ${this.frames.map((f) => f.type).join(",")}\nstderr: ${this.stderr}`)), timeoutMs);
			this.waiters.push({
				pred,
				resolve: (f) => {
					clearTimeout(timer);
					resolve(f);
				},
			});
		});
	}

	private onStdout(chunk: string, opts: SpawnOptions): void {
		this.stdout += chunk;
		this.buffered += chunk;
		for (let nl = this.buffered.indexOf("\n"); nl !== -1; nl = this.buffered.indexOf("\n")) {
			const line = this.buffered.slice(0, nl);
			this.buffered = this.buffered.slice(nl + 1);
			let frame: OutboundFrame;
			try {
				frame = JSON.parse(line) as OutboundFrame;
			} catch {
				continue; // stdout purity is asserted on `stdout` as a whole
			}
			this.frames.push(frame);
			if (frame.type === "permission_request" && opts.onPermission) {
				const decision = opts.onPermission(frame);
				if (decision) this.send({ type: "permission_response", id: frame.id, decision });
			}
			for (let i = this.waiters.length - 1; i >= 0; i--) {
				const w = this.waiters[i]!;
				if (w.pred(frame)) {
					this.waiters.splice(i, 1);
					w.resolve(frame);
				}
			}
		}
	}
}

/** Spawns a run and waits for it to exit. */
export async function runOctopi(sandbox: RunSandbox, opts: SpawnOptions = {}): Promise<RunOutcome> {
	return new OctopiProcess(sandbox, opts).exited;
}

/** Asserts the octopi/1 stdout contract and returns its frames: every line is one JSON object, LF-terminated. */
export function parseStdout(stdout: string): OutboundFrame[] {
	if (stdout !== "" && !stdout.endsWith("\n")) throw new Error("stdout does not end with LF");
	return stdout
		.split("\n")
		.slice(0, -1)
		.map((line, i) => {
			const v = JSON.parse(line) as unknown;
			if (typeof v !== "object" || v === null || typeof (v as { type?: unknown }).type !== "string") throw new Error(`stdout line ${i} is not a frame: ${line}`);
			return v as OutboundFrame;
		});
}

/** Frame types in order, with `usage`/`cost`/`context` dropped and consecutive `text` frames merged. */
export function shape(frames: OutboundFrame[]): string[] {
	const out: string[] = [];
	for (const f of frames) {
		if (f.type === "usage" || f.type === "cost" || f.type === "context") continue;
		const label = f.type === "tool" ? `tool:${f.phase}${f.phase === "start" ? `:${f.name}` : ""}` : f.type === "log" ? `log:${f.code ?? ""}` : f.type;
		if (label === "text" && out.at(-1) === "text") continue;
		if (label === "tool:update" && out.at(-1) === "tool:update") continue;
		out.push(label);
	}
	return out;
}

export function textOf(frames: OutboundFrame[]): string {
	return frames.map((f) => (f.type === "text" ? f.text : "")).join("");
}

export function resultOf(frames: OutboundFrame[]): Extract<OutboundFrame, { type: "result" }> | undefined {
	const last = frames.at(-1);
	return last?.type === "result" ? last : undefined;
}

/** A port nothing listens on. */
export async function closedPort(): Promise<number> {
	const { createServer } = await import("node:net");
	const srv = createServer();
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const port = (srv.address() as { port: number }).port;
	await new Promise<void>((r) => srv.close(() => r()));
	return port;
}
