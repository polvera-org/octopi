/**
 * P7 latency probe child: the cold-start path of a future `octopi run`
 * process. Imports the pi SDK (package entry or pi's bundled entry), builds an
 * isolated session with `createAgentSession`, prints
 * `READY <importMs> <createMs>` and exits. The parent measures spawn → READY,
 * comparable to spawn → first RPC response.
 *
 * argv[2]: JSON `{ baseUrl, entry: "package" | "bundle" }`.
 */
import { openSdkSession, PI_BUNDLED_SDK, type PiSdkModule, SdkSandbox } from "../sdk-support.ts";

const cfg = JSON.parse(process.argv[2] ?? "{}") as { baseUrl: string; entry: "package" | "bundle" };
const t0 = performance.now();
const sdk = (cfg.entry === "bundle" ? await import(PI_BUNDLED_SDK) : await import("@earendil-works/pi-coding-agent")) as PiSdkModule;
const importMs = performance.now() - t0;
const sandbox = new SdkSandbox();
try {
	const opened = await openSdkSession(sandbox, { provider: { baseUrl: cfg.baseUrl } }, [], sdk);
	process.stdout.write(`READY ${importMs.toFixed(1)} ${opened.startupMs.toFixed(1)}\n`);
	opened.dispose();
} finally {
	sandbox.dispose();
}
