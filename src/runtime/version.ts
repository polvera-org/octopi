/**
 * octopi's own version, from the repo/package `package.json` (two levels up
 * from both `src/runtime/` and `dist/runtime/`).
 */
import { readFileSync } from "node:fs";

let cached: string | undefined;

export function octopiVersion(): string {
	if (cached === undefined) {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
		cached = typeof pkg.version === "string" ? pkg.version : "unknown";
	}
	return cached;
}
