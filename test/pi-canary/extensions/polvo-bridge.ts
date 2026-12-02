/**
 * polvo-bridge (Phase 0 prototype).
 *
 * 1. Native Polvo tools: discovers the run's tools with `tools/list` over a
 *    direct `fetch()` to Polvo's loopback `POST /mcp`, and registers each one
 *    with `pi.registerTool` under its own unprefixed name. Calls that answer
 *    `{"status":"pending","handle":"..."}` are held transparently: the bridge
 *    calls `wait({handle})` until the result is final, reporting each round via
 *    `onUpdate`. `wait` itself is not exposed to the model.
 * 2. Permission gate: a `tool_call` hook asks the host with `ctx.ui.confirm()`
 *    (an RPC `extension_ui_request`) before tools named in
 *    `OCTOPI_CONFIRM_TOOLS` run, and blocks them when the host declines.
 *
 * 3. Model proxy: when `OCTOPI_MODEL_PROXY_URL` is set, registers a `polvo`
 *    provider pointing at it, carrying the run token as API key and header.
 *
 * Configuration (environment, set per run by the host):
 * - `OCTOPI_MODEL_PROXY_URL`, `OCTOPI_MODEL_PROXY_TOKEN`, `OCTOPI_MODEL_ID`.
 * - `POLVO_MCP_URL`, `POLVO_MCP_TOKEN`: the tool proxy and its run token.
 * - `OCTOPI_CONFIRM_TOOLS`: comma-separated tool names that need approval.
 * - `OCTOPI_WAIT_MAX_ROUNDS`: cap on `wait` rounds per call (default 120).
 */
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface McpTool {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

interface McpCallResult {
	content?: Array<{ type: string; text?: string }>;
	isError?: boolean;
}

interface Pending {
	status: "pending";
	handle: string;
}

/** Tools the bridge handles itself and never exposes to the model. */
const INTERNAL_TOOLS = new Set(["wait"]);

export class PolvoProxyClient {
	private nextId = 0;
	private readonly url: string;
	private readonly token: string;

	constructor(url: string, token: string) {
		this.url = url;
		this.token = token;
	}

	async rpc<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
		const response = await fetch(this.url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${this.token}`,
				"content-type": "application/json",
				accept: "application/json",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: ++this.nextId, method, params }),
			signal,
		});
		if (!response.ok) throw new Error(`polvo proxy ${method}: HTTP ${response.status} ${await response.text()}`);
		const body = (await response.json()) as { result?: T; error?: { code: number; message: string } };
		if (body.error) throw new Error(`polvo proxy ${method}: ${body.error.message} (${body.error.code})`);
		return body.result as T;
	}

	listTools(signal?: AbortSignal): Promise<{ tools: McpTool[] }> {
		return this.rpc("tools/list", {}, signal);
	}

	callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
		return this.rpc("tools/call", { name, arguments: args }, signal);
	}
}

export function textOf(result: McpCallResult): string {
	return (result.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

/** A result is a hold when its only text block is `{"status":"pending","handle":"..."}`. */
export function pendingOf(result: McpCallResult): Pending | undefined {
	if (result.isError) return undefined;
	try {
		const parsed = JSON.parse(textOf(result)) as Partial<Pending>;
		if (parsed.status === "pending" && typeof parsed.handle === "string") return parsed as Pending;
	} catch {
		// Not JSON: a final text result.
	}
	return undefined;
}

export default async function polvoBridge(pi: ExtensionAPI): Promise<void> {
	const confirmTools = new Set(
		(process.env.OCTOPI_CONFIRM_TOOLS ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);

	if (confirmTools.size > 0) {
		pi.on("tool_call", async (event, ctx) => {
			if (!confirmTools.has(event.toolName)) return undefined;
			if (!ctx.hasUI) return { block: true, reason: `${event.toolName} needs approval and no host UI is attached` };
			const ok = await ctx.ui.confirm(`Allow ${event.toolName}?`, JSON.stringify(event.input));
			return ok ? undefined : { block: true, reason: `${event.toolName} was declined by the owner` };
		});
	}

	const modelProxyUrl = process.env.OCTOPI_MODEL_PROXY_URL;
	const modelProxyToken = process.env.OCTOPI_MODEL_PROXY_TOKEN;
	if (modelProxyUrl && modelProxyToken) {
		// Per-run model proxy: the child only ever holds the run token, never a provider key.
		pi.registerProvider("polvo", {
			name: "Polvo model proxy",
			baseUrl: modelProxyUrl,
			apiKey: modelProxyToken,
			api: "openai-completions",
			headers: { "X-Polvo-Run-Token": modelProxyToken },
			models: [
				{
					id: process.env.OCTOPI_MODEL_ID ?? "default",
					name: "Polvo proxied model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 8_192,
				},
			],
		});
	}

	const url = process.env.POLVO_MCP_URL;
	const token = process.env.POLVO_MCP_TOKEN;
	if (!url || !token) return;

	const client = new PolvoProxyClient(url, token);
	const maxRounds = Number(process.env.OCTOPI_WAIT_MAX_ROUNDS ?? 120);

	// Discover in the (async) factory: pi awaits it before startup, so the tools
	// are declared to the model from the very first request.
	const { tools } = await client.listTools();
	for (const tool of tools) {
		if (INTERNAL_TOOLS.has(tool.name)) continue;
		pi.registerTool({
			name: tool.name,
			label: tool.name,
			description: tool.description ?? tool.name,
			parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema ?? { type: "object", properties: {} }),
			async execute(_toolCallId, params, signal, onUpdate): Promise<AgentToolResult<Record<string, unknown>>> {
				let result = await client.callTool(tool.name, params, signal);
				let rounds = 0;
				for (let pending = pendingOf(result); pending; pending = pendingOf(result)) {
					if (rounds >= maxRounds) {
						return {
							content: [{ type: "text", text: `${tool.name} still pending after ${rounds} waits (handle ${pending.handle})` }],
							details: { origin: "app", handle: pending.handle, rounds },
							isError: true,
						};
					}
					rounds++;
					onUpdate?.({
						content: [{ type: "text", text: `waiting on ${tool.name} (round ${rounds})` }],
						details: { origin: "app", handle: pending.handle, rounds },
					});
					result = await client.callTool("wait", { handle: pending.handle }, signal);
				}
				return {
					content: [{ type: "text", text: textOf(result) }],
					details: { origin: "app", rounds },
					...(result.isError ? { isError: true } : {}),
				};
			},
		});
	}
}
