#!/usr/bin/env node
/**
 * `octopi` entry point: a thin dispatcher. Each subcommand lives in
 * `src/cli/<name>.ts` and is imported only when used (so `probe` never loads
 * pi). No command, or a first argument that is an option, starts the TUI.
 */
import { octopiVersion } from "./runtime/version.ts";

const USAGE = `usage: octopi [command] [options]

commands:
  tui (default)                           interactive terminal UI (octopi tui --help)
  exec "<prompt>"                         one prompt, answer on stdout (octopi exec --help)
  run --config <path>                     one Polvo run (octopi/1 JSONL on stdin/stdout)
  probe [--json]                          versions: octopi, protocol, pi, node
  models [--json] [--user-models <path>]  the model catalog

options:
  --version                               print the octopi version
  --help                                  print this help
`;

type Command = (args: string[]) => Promise<number>;

const COMMANDS: Record<string, () => Promise<Command>> = {
	tui: async () => (await import("./cli/tui.ts")).tuiCommand,
	exec: async () => (await import("./cli/exec.ts")).execCommand,
	run: async () => (await import("./cli/run.ts")).runCommand,
	probe: async () => (await import("./cli/probe.ts")).probeCommand,
	models: async () => (await import("./cli/models.ts")).modelsCommand,
};

async function main(argv: string[]): Promise<number> {
	const [command, ...args] = argv;
	if (command === "--version" || command === "-v") {
		process.stdout.write(`${octopiVersion()}\n`);
		return 0;
	}
	if (command === "--help" || command === "-h" || command === "help") {
		process.stdout.write(USAGE);
		return 0;
	}
	if (command === undefined || command.startsWith("-")) return (await COMMANDS.tui!())(argv);
	const load = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
	if (!load) {
		process.stderr.write(`octopi: unknown command ${JSON.stringify(command)}\n\n${USAGE}`);
		return 2;
	}
	return (await load())(args);
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err: unknown) => {
		process.stderr.write(`octopi: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
		process.exit(70);
	},
);
