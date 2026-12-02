/**
 * `octopi` / `octopi tui`: pi's own interactive TUI, started in this process
 * with `main(argv, { extensionFactories })` (probe P12), plus octopi's
 * permission gate and packs.
 *
 * - State lives in `--agent-dir` (default `$OCTOPI_AGENT_DIR` or
 *   `~/.octopi/agent`), apart from `~/.pi`: `/login` credentials, models and
 *   sessions persist there.
 * - Every tool call goes through the gate; approvals pop up as TUI dialogs
 *   (`ctx.ui.confirm`). Without a UI (`-p`, `--mode json`) they are denied.
 * - octopi's flags are taken out of argv; everything else goes to pi as is
 *   (`--model`, `--continue`, `--resume`, `-p`, …).
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { createPacksExtension } from "../packs/registry.ts";
import type { PermissionBroker } from "../policy/broker.ts";
import { createGate } from "../policy/gate.ts";
import type { RunPolicy } from "../protocol/run-config.ts";
import type { ModelSpec } from "../protocol/types.ts";
import { catalogKey, resolveProviderRegistration } from "../providers/resolve.ts";
import { loadPi } from "../runtime/pi-loader.ts";
import { readModelConfig, resolveAgentDir, selectPacks, standalonePolicy, UsageError } from "./standalone.ts";

export const TUI_USAGE = `usage: octopi [tui] [options] [pi options] [message]

Starts the interactive terminal UI in the current folder.

octopi options:
  --read-only              no edits, no commands
  --autonomy               run approval-gated tools without asking
  --untrusted              no commands, edits or network
  --no-network             no network tools
  --add-dir <dir>          another folder the agent may use (repeatable)
  --pack <id>              enable a pack: desktop, browser (repeatable; default: desktop+browser on macOS, browser elsewhere)
  --no-packs               no packs
  --model-config <path>    a model spec JSON file (e.g. a local OpenAI-compatible server)
  --agent-dir <dir>        state dir (default: $OCTOPI_AGENT_DIR or ~/.octopi/agent)

Common pi options (passed through): --model <provider/id>, --continue, --resume,
-p/--print, --mode json. Log in to a provider with /login inside the TUI.
`;

interface TuiFlags {
	"read-only"?: boolean;
	autonomy?: boolean;
	untrusted?: boolean;
	"no-network"?: boolean;
	"no-packs"?: boolean;
	"add-dir": string[];
	pack: string[];
	"model-config"?: string;
	"agent-dir"?: string;
	help?: boolean;
}

const BOOLEAN_FLAGS = new Set(["read-only", "autonomy", "untrusted", "no-network", "no-packs"]);
const LIST_FLAGS = new Set(["add-dir", "pack"]);
const STRING_FLAGS = new Set(["model-config", "agent-dir"]);

/** Splits argv into octopi's flags and the rest (for pi). `--x=v` and `--x v` both work; `--` ends octopi's flags. */
export function splitTuiArgs(args: string[]): { flags: TuiFlags; rest: string[] } {
	const flags: TuiFlags = { "add-dir": [], pack: [] };
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			rest.push(...args.slice(i + 1));
			break;
		}
		if (arg === "--help" || arg === "-h") {
			flags.help = true;
			continue;
		}
		const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(arg);
		const name = m?.[1];
		if (!name || !(BOOLEAN_FLAGS.has(name) || LIST_FLAGS.has(name) || STRING_FLAGS.has(name))) {
			rest.push(arg);
			continue;
		}
		if (BOOLEAN_FLAGS.has(name)) {
			if (m[2] !== undefined) throw new UsageError(`--${name} takes no value`);
			(flags as unknown as Record<string, boolean>)[name] = true;
			continue;
		}
		const value = m[2] ?? args[++i];
		if (value === undefined || value === "") throw new UsageError(`--${name} needs a value`);
		if (LIST_FLAGS.has(name)) (flags[name as "pack" | "add-dir"] as string[]).push(value);
		else (flags as unknown as Record<string, string>)[name] = value;
	}
	return { flags, rest };
}

export interface TuiSetup {
	argv: string[];
	extension: InlineExtension;
	cleanup(): void;
}

/** Builds pi's argv and the octopi extension for one TUI process. */
export function prepareTui(args: string[], env: NodeJS.ProcessEnv = process.env): TuiSetup {
	const { flags, rest } = splitTuiArgs(args);
	const cwd = realpathSync(process.cwd());
	const packIds = selectPacks(flags);
	const spec = flags["model-config"] ? readModelConfig(flags["model-config"]) : undefined;
	const agentDir = resolveAgentDir(flags["agent-dir"], env);
	const runDir = realpathSync(mkdtempSync(join(tmpdir(), "octopi-tui-")));
	const policy = standalonePolicy(cwd, flags, [agentDir, runDir]);

	const argv = ["--agent-dir", agentDir, ...rest];
	if (spec && !rest.some((a) => a === "--model" || a.startsWith("--model="))) argv.push("--model", catalogKey(spec));

	const extension: InlineExtension = {
		name: "octopi",
		factory: (pi) => installOctopi(pi, { cwd, runDir, policy, packIds, ...(spec ? { spec } : {}), env }),
	};
	return { argv, extension, cleanup: () => rmSync(runDir, { recursive: true, force: true }) };
}

interface InstallOptions {
	cwd: string;
	runDir: string;
	policy: RunPolicy;
	packIds: string[];
	spec?: ModelSpec;
	env: NodeJS.ProcessEnv;
}

/**
 * The octopi extension: model registration, packs, and the gate as the only
 * `tool_call` handler. pi runs it again for every session it opens (`/new`,
 * `/resume`, …), so each run gets its own packs, disposed on `session_shutdown`.
 */
export function installOctopi(pi: ExtensionAPI, o: InstallOptions): void {
	if (o.spec) {
		const reg = resolveProviderRegistration(o.spec, { modelToken: null }, o.env);
		pi.registerProvider(reg.name, reg.config);
	}
	const controller = new AbortController();
	const packs = createPacksExtension({
		packs: o.packIds.map((id) => ({ id })),
		ctx: { cwd: o.cwd, runDir: o.runDir, policy: o.policy, signal: controller.signal, log: () => {} },
	});
	packs.factory(pi);

	let ui: ExtensionContext | undefined;
	const broker: PermissionBroker = {
		async ask(req, signal) {
			if (signal?.aborted) return { decision: "cancel" };
			if (!ui?.hasUI) return { decision: "deny", note: "there is no UI to approve it (pass --autonomy to allow approval-gated tools)" };
			const allowed = await ui.ui.confirm(`Allow ${req.tool}?`, `${req.summary}\n\n${req.reason}.`, signal ? { signal } : undefined);
			if (signal?.aborted) return { decision: "cancel" };
			return allowed ? { decision: "allow" } : { decision: "deny" };
		},
	};
	const gate = createGate({ cwd: o.cwd, policy: o.policy, appTools: new Set(), packTools: packs.tools, broker, emit: () => {} });
	pi.on("tool_call", (event, ctx) => {
		ui = ctx;
		return gate.handler(event, ctx);
	});
	pi.on("session_shutdown", async () => {
		controller.abort();
		await packs.disposeAll();
	});
	// Last resort (pi may exit the process itself): packs kill what they started on process exit.
}

export async function tuiCommand(args: string[]): Promise<number> {
	let setup: TuiSetup;
	try {
		if (splitTuiArgs(args).flags.help) {
			process.stdout.write(TUI_USAGE);
			return 0;
		}
		setup = prepareTui(args);
	} catch (err) {
		if (!(err instanceof UsageError)) throw err;
		process.stderr.write(`octopi: ${err.message}\n\n${TUI_USAGE}`);
		return 2;
	}
	process.once("exit", setup.cleanup);
	const sdk = await loadPi();
	try {
		await sdk.main(setup.argv, { extensionFactories: [setup.extension] });
	} finally {
		setup.cleanup();
	}
	return typeof process.exitCode === "number" ? process.exitCode : 0;
}
