/**
 * `octopi probe [--json]` (architecture §2.2): what the plugin checks before
 * using this install. Fast: reads versions without loading pi.
 */
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "../protocol/version.ts";
import { piVersion } from "../runtime/pi-loader.ts";
import { octopiVersion } from "../runtime/version.ts";

export interface ProbeInfo {
	version: string;
	protocol: number;
	pi: string;
	node: string;
}

export function probeInfo(): ProbeInfo {
	return { version: octopiVersion(), protocol: PROTOCOL_VERSION, pi: piVersion(), node: process.versions.node };
}

export async function probeCommand(args: string[]): Promise<number> {
	let json: boolean | undefined;
	try {
		json = parseArgs({ args, options: { json: { type: "boolean" } }, strict: true }).values.json;
	} catch (err) {
		process.stderr.write(`octopi probe: ${(err as Error).message}\n`);
		return 2;
	}
	const info = probeInfo();
	process.stdout.write(
		json ? `${JSON.stringify(info)}\n` : `octopi ${info.version}\nprotocol ${info.protocol}\npi ${info.pi}\nnode ${info.node}\n`,
	);
	return 0;
}
