/**
 * `octopi exec "<prompt>"` (architecture S11): one standalone run in the
 * terminal, no Polvo anywhere. It builds a `RunConfigV1` for the current
 * folder, writes it to a temporary run dir, and runs it through the same
 * `runOnce` as `octopi run`, with a `TtyHost` instead of the JSONL host.
 *
 * Conversations persist in `<agentDir>/exec-sessions`; `--session <id>` and
 * `--continue` resume one, `--fork` copies it first.
 */
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { RunConfigV1 } from "../protocol/run-config.ts";
import { installStdioGuard } from "../runtime/jsonl-host.ts";
import { Redactor } from "../runtime/redact.ts";
import { EXIT, runOnce } from "../runtime/run.ts";
import { terminalPrompt, TtyHost } from "../runtime/tty-host.ts";
import { chooseModel, resolveAgentDir, selectPacks, standalonePolicy, UsageError } from "./standalone.ts";

export const EXEC_USAGE = `usage: octopi exec [options] "<prompt>"

Runs one prompt in the current folder and prints the answer. Reads the
prompt from stdin when none is given and stdin is not a terminal.

options:
  --model <provider/id>    model from \`octopi models\` (default: the first with an API key set)
  --model-config <path>    a model spec JSON file (e.g. a local OpenAI-compatible server)
  --read-only              no edits, no commands
  --autonomy               run approval-gated tools without asking
  --untrusted              no commands, edits or network
  --no-network             no network tools
  --add-dir <dir>          another folder the agent may use (repeatable)
  --pack <id>              enable a pack: desktop, browser (repeatable; default: desktop+browser on macOS, browser elsewhere)
  --no-packs               no packs
  --session <id>           continue that conversation
  --continue               continue the latest conversation in this folder
  --fork                   with --session/--continue: continue in a copy
  --events jsonl           print octopi/1 frames instead of text
  --agent-dir <dir>        octopi's state dir (default: $OCTOPI_AGENT_DIR or ~/.octopi/agent)
`;

const OPTIONS = {
	model: { type: "string" },
	"model-config": { type: "string" },
	"read-only": { type: "boolean" },
	autonomy: { type: "boolean" },
	untrusted: { type: "boolean" },
	"no-network": { type: "boolean" },
	"add-dir": { type: "string", multiple: true },
	pack: { type: "string", multiple: true },
	"no-packs": { type: "boolean" },
	session: { type: "string" },
	continue: { type: "boolean" },
	fork: { type: "boolean" },
	events: { type: "string" },
	"agent-dir": { type: "string" },
	help: { type: "boolean", short: "h" },
} as const;

export async function execCommand(args: string[]): Promise<number> {
	let parsed: ReturnType<typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true; strict: true }>>;
	try {
		parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
	} catch (err) {
		process.stderr.write(`octopi exec: ${(err as Error).message}\n\n${EXEC_USAGE}`);
		return EXIT.config;
	}
	const { values, positionals } = parsed;
	if (values.help) {
		process.stdout.write(EXEC_USAGE);
		return 0;
	}

	let runDir: string | undefined;
	try {
		if (values.events !== undefined && values.events !== "jsonl") throw new UsageError(`--events ${values.events}: only jsonl is supported`);
		if (values.fork && !values.session && !values.continue) throw new UsageError("--fork needs --session <id> or --continue");
		if (values.session && values.continue) throw new UsageError("--session and --continue cannot be combined");
		let text = positionals.join(" ");
		if (text.trim() === "" && !process.stdin.isTTY) text = await readStdin();
		if (text.trim() === "") throw new UsageError("no prompt given");

		const cwd = realpathSync(process.cwd());
		const agentDir = resolveAgentDir(values["agent-dir"]);
		const sessionDir = join(agentDir, "exec-sessions");
		const model = chooseModel(values, process.env, agentDir);
		const packs = selectPacks(values);
		const conversationId = values.session ?? (values.continue ? latestSession(sessionDir, cwd) : null);
		if (values.continue && conversationId === null) process.stderr.write("octopi: no earlier conversation in this folder; starting a new one\n");

		runDir = realpathSync(mkdtempSync(join(tmpdir(), "octopi-exec-")));
		const config: RunConfigV1 = {
			v: 1,
			runId: `exec-${Date.now()}`,
			purpose: "turn",
			cwd,
			prompt: { text, attachments: [] },
			instructions: "",
			skills: [],
			model,
			session: { dir: sessionDir, conversationId, fork: Boolean(values.fork) && conversationId !== null },
			policy: standalonePolicy(cwd, values, [agentDir, runDir]),
			tools: null,
			limits: { timeoutMs: 0, idleTimeoutMs: 0, maxTurns: 200, maxCostMicrousd: 0, killGraceMs: 5_000 },
			priorCostMicrousd: 0,
			hardBudget: false,
			packs: packs.map((id) => ({ id })),
			computer: null,
		};
		const configPath = join(runDir, "octopi-run.json");
		writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
		return await execute(configPath, values.events === "jsonl");
	} catch (err) {
		if (!(err instanceof UsageError)) throw err;
		process.stderr.write(`octopi exec: ${err.message}\n`);
		return EXIT.config;
	} finally {
		if (runDir) rmSync(runDir, { recursive: true, force: true });
	}
}

async function execute(configPath: string, jsonl: boolean): Promise<number> {
	const redactor = new Redactor();
	// stdout carries the answer (or frames) only; anything else pi prints goes to stderr, redacted.
	const guard = installStdioGuard(redactor);
	let host: TtyHost | undefined;
	try {
		host = new TtyHost({
			mode: jsonl ? "jsonl" : "text",
			out: (s) => guard.writeStdout(s),
			err: (s) => process.stderr.write(s),
			redactor,
			...withPrompt(terminalPrompt(() => host?.abort("SIGINT"))),
		});
		const code = await runOnce({ configPath, host, redactor });
		await host.close();
		await new Promise<void>((resolve) => guard.writeStdout("", () => resolve()));
		if (code !== EXIT.ok) return code;
		return host.result?.ok ? 0 : 1;
	} finally {
		guard.restore();
	}
}

function withPrompt(prompt: ReturnType<typeof terminalPrompt>) {
	return prompt ? { prompt } : {};
}

/** The id of the newest conversation in `dir` that was started in `cwd`, or `null`. */
export function latestSession(dir: string, cwd: string): string | null {
	let names: string[];
	try {
		names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
	} catch {
		return null;
	}
	// pi names files `<timestamp>_<id>.jsonl`, so the newest sorts last.
	for (const name of names.sort().reverse()) {
		try {
			const header = JSON.parse(readFileSync(join(dir, name), "utf8").split("\n", 1)[0] ?? "") as { id?: unknown; cwd?: unknown };
			if (header.cwd === cwd && typeof header.id === "string") return header.id;
		} catch {
			// not a session file
		}
	}
	return null;
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}
