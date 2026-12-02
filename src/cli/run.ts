/**
 * `octopi run --config <path>`: one Polvo run over stdio (architecture §3.0).
 * stdout carries `octopi/1` frames only (the stdio guard is installed first).
 */
import { parseArgs } from "node:util";
import { encodeFrame } from "../protocol/codec.ts";
import { installStdioGuard, JsonlHost } from "../runtime/jsonl-host.ts";
import { Redactor } from "../runtime/redact.ts";
import { EXIT, runOnce } from "../runtime/run.ts";

export async function runCommand(args: string[]): Promise<number> {
	const redactor = new Redactor();
	const guard = installStdioGuard(redactor);
	let configPath: string | undefined;
	try {
		configPath = parseArgs({ args, options: { config: { type: "string" } }, strict: true }).values.config;
	} catch (err) {
		process.stderr.write(`octopi run: ${(err as Error).message}\n`);
	}
	if (!configPath) {
		guard.writeStdout(encodeFrame({ type: "error", message: "usage: octopi run --config <path>", fatal: true }));
		return EXIT.config;
	}

	const host = new JsonlHost({ input: process.stdin, write: guard.writeStdout, redactor });
	const code = await runOnce({ configPath, host, redactor });
	await host.close();
	process.stdin.destroy();
	return code;
}
