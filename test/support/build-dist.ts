/**
 * Vitest global setup: integration tests spawn the real `dist/cli.js`, so the
 * build must match `src/` before any test runs (a stale `dist/` would make a
 * green run meaningless).
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function setup(): void {
	const root = fileURLToPath(new URL("../..", import.meta.url));
	const r = spawnSync("node_modules/.bin/tsc", ["-p", "tsconfig.build.json"], { cwd: root, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`build failed before tests:\n${r.stdout}${r.stderr}${r.error ? String(r.error) : ""}`);
	const chmod = spawnSync("chmod", ["+x", "dist/cli.js"], { cwd: root, encoding: "utf8" });
	if (chmod.status !== 0) throw new Error(`chmod dist/cli.js failed: ${chmod.stderr}`);
}
