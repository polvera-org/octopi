/**
 * Loads the pinned pi SDK (P7 latency): pi's bundled entry
 * (`dist/bundle/index.js`, next to the package entry; not in its `exports`)
 * imports ~400 ms faster than the package entry. Falls back to the package
 * entry when the bundle is missing or fails to load. Both expose the same API;
 * only `runtime/` loads pi at run time (everything else imports types only).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type PiSdk = typeof import("@earendil-works/pi-coding-agent");

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

function piEntry(): string {
	return fileURLToPath(import.meta.resolve(PI_PACKAGE));
}

/** `dist/bundle/index.js` of the installed pi. */
export function piBundledEntry(): string {
	return join(dirname(piEntry()), "bundle", "index.js");
}

export async function loadPi(): Promise<PiSdk> {
	const bundled = piBundledEntry();
	if (existsSync(bundled)) {
		try {
			return (await import(pathToFileURL(bundled).href)) as PiSdk;
		} catch {
			// fall through to the package entry
		}
	}
	return import(PI_PACKAGE);
}

/** Installed pi version, read from its `package.json` without loading pi. */
export function piVersion(): string {
	const pkg = JSON.parse(readFileSync(join(dirname(piEntry()), "..", "package.json"), "utf8")) as { version?: unknown };
	return typeof pkg.version === "string" ? pkg.version : "unknown";
}
