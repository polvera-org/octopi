/**
 * Native Polvo tool bridge (architecture §3.2): a pi extension factory that
 * discovers the run's Polvo tools at startup and registers each one under its
 * own unprefixed name, with the proxy's `inputSchema` verbatim. Calls go
 * straight to the tool proxy over `POST /mcp`; pending answers are held
 * transparently (`hold.ts`).
 *
 * Layering: imports only pi's extension types (and TypeBox to carry the raw
 * schema); never `createAgentSession`.
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type McpTool, PolvoClient } from "./client.ts";
import { discoverTools } from "./discover.ts";
import { type AppToolDetails, callWithHold } from "./hold.ts";
import { guidelinesFor, promptSnippetOf } from "./guidelines.ts";

export { BridgeProtocolError, BridgeTransportError, type McpTool, PolvoClient } from "./client.ts";
export { BUILTIN_TOOL_NAMES, PERMISSION_TOOL, WAIT_TOOL } from "./constants.ts";
export { BridgeDiscoveryError, type DiscoveryFailure, discoverTools } from "./discover.ts";
export { type AppToolDetails, DEFAULT_HOLD_MAX_ROUNDS, pendingOf } from "./hold.ts";
export { guidelinesFor, promptSnippetOf, TOOL_GUIDELINES } from "./guidelines.ts";

export interface PolvoBridgeOptions {
	/** The tool proxy endpoint, `RunConfigV1.tools.url`. */
	url: string;
	/** The run's MCP token from the `init` frame. Held in memory only. */
	token: string;
	/** `RunConfigV1.tools.toolNames`: when non-empty, an empty discovery is fatal. */
	expectedToolNames?: readonly string[];
	/** Cap on `wait` rounds per call. Default 10 000. */
	holdMaxRounds?: number;
	/** Receives the registered names (sorted) once registration is complete: the gate's and mapper's `appTools`. */
	onRegistered?: (names: ReadonlySet<string>) => void;
	/** Cancels discovery (e.g. the run was aborted during startup). */
	signal?: AbortSignal;
	/** Injectable for tests. */
	fetch?: typeof fetch;
}

/** Builds the bridge factory. The factory throws `BridgeDiscoveryError` when discovery fails, which fails startup. */
export function createPolvoBridgeExtension(opts: PolvoBridgeOptions): ExtensionFactory {
	const client = new PolvoClient({ url: opts.url, token: opts.token, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
	return async (pi: ExtensionAPI) => {
		const tools = await discoverTools(client, {
			...(opts.expectedToolNames ? { expectedToolNames: opts.expectedToolNames } : {}),
			...(opts.signal ? { signal: opts.signal } : {}),
		});
		for (const tool of tools) registerAppTool(pi, client, tool, opts.holdMaxRounds);
		opts.onRegistered?.(new Set(tools.map((t) => t.name)));
	};
}

function registerAppTool(pi: Pick<ExtensionAPI, "registerTool">, client: PolvoClient, tool: McpTool, holdMaxRounds: number | undefined): void {
	const description = tool.description ?? "";
	pi.registerTool({
		name: tool.name,
		label: tool.title ?? tool.name,
		description: description || tool.name,
		promptSnippet: promptSnippetOf(description, tool.name),
		promptGuidelines: guidelinesFor(tool.name),
		parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
		execute: (_toolCallId, params, signal, onUpdate) =>
			callWithHold(client, tool.name, params, signal, onUpdate, holdMaxRounds === undefined ? {} : { maxRounds: holdMaxRounds }),
	});
}
