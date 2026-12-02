/**
 * Loopback mock of polvo-bot's tool proxy (`POST /mcp`), reproducing the
 * contract of `packages/engine/src/tools/proxy.ts` as briefed:
 *
 * - `Authorization: Bearer <64-hex>` required, else 401 `{"error":"unauthorized"}`.
 * - Any non-POST method: 405 `{"error":"POST only"}`.
 * - JSON-RPC notifications (no `id` / `id: null`): 202, empty body.
 * - Never sends `Mcp-Session-Id`; always `200 application/json` (never SSE).
 * - `initialize`, `ping`, `tools/list`, `tools/call`.
 * - `delegate` answers `{"status":"pending","handle":"h1"}`; `wait({handle:"h1"})`
 *   answers pending once more, then the final result (hold protocol).
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export interface ProxyTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface RecordedProxyRequest {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	rpcMethod?: string;
	body?: unknown;
	status: number;
}

export interface ToolCallResult {
	content?: Array<Record<string, unknown>>;
	structuredContent?: unknown;
	isError?: boolean;
}

export interface RecordedToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

export const POLVO_TOOLS: ProxyTool[] = [
	{
		name: "search_web",
		description: "Searches the web and returns the top results.",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string", description: "What to search for." } },
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "delegate",
		description: "Hands a task to another agent. Long calls answer {status:'pending',handle}; call wait(handle).",
		inputSchema: {
			type: "object",
			properties: { agent: { type: "string" }, task: { type: "string" } },
			required: ["agent", "task"],
			additionalProperties: false,
		},
	},
	{
		name: "wait",
		description: "Waits for a call that answered {status:'pending',handle}.",
		inputSchema: {
			type: "object",
			properties: { handle: { type: "string" } },
			required: ["handle"],
			additionalProperties: false,
		},
	},
];

export const DELEGATE_FINAL_TEXT = "delegate result: specialist finished the task";

export class FakePolvoProxy {
	readonly token = randomBytes(32).toString("hex");
	readonly requests: RecordedProxyRequest[] = [];
	readonly toolCalls: RecordedToolCall[] = [];
	private readonly server: Server;
	private port = 0;
	/** Number of `wait` calls answered per handle, to script the hold loop. */
	private readonly waitCounts = new Map<string, number>();
	/** How many `wait` calls stay pending before the final result. */
	waitPendingRounds = 1;
	/** Delay before answering each `wait`, like the real proxy holding a call. */
	waitDelayMs = 0;
	/** HTTP statuses answered to the next requests (one per request), before any routing. */
	readonly failWith: number[] = [];
	/** Number of upcoming requests whose connection is destroyed without an answer. */
	dropConnections = 0;
	/** Custom `tools/call` handlers; they take precedence over the built-in tools. */
	readonly handlers = new Map<string, (args: Record<string, unknown>) => ToolCallResult>();
	/** Optional `note` carried by pending answers. */
	pendingNote: string | undefined;
	private readonly tools: unknown[];

	constructor(tools: unknown[] = POLVO_TOOLS) {
		this.tools = tools;
		this.server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const raw = Buffer.concat(chunks).toString("utf8");
				const record: RecordedProxyRequest = {
					method: req.method ?? "",
					path: req.url ?? "",
					headers: req.headers,
					status: 0,
				};
				this.requests.push(record);
				if (this.dropConnections > 0) {
					this.dropConnections--;
					req.socket.destroy();
					return;
				}
				const status = this.failWith.shift();
				if (status !== undefined) {
					record.status = status;
					res.writeHead(status, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: `injected ${status}` }));
					return;
				}
				this.handle(req.method ?? "", req.url ?? "", req.headers, raw, record, res);
			});
		});
	}

	async start(): Promise<void> {
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		this.port = (this.server.address() as AddressInfo).port;
	}

	async stop(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	get url(): string {
		return `http://127.0.0.1:${this.port}/mcp`;
	}

	private handle(
		method: string,
		path: string,
		headers: IncomingHttpHeaders,
		raw: string,
		record: RecordedProxyRequest,
		res: ServerResponse,
	): void {
		const json = (status: number, payload: unknown) => {
			record.status = status;
			if (res.destroyed) return; // client went away during a held call
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(payload));
		};
		if (path.split("?")[0] !== "/mcp") return json(404, { error: "not found" });
		if (method !== "POST") return json(405, { error: "POST only" });
		if (headers.authorization !== `Bearer ${this.token}`) return json(401, { error: "unauthorized" });

		let rpc: JsonRpcRequest;
		try {
			rpc = JSON.parse(raw) as JsonRpcRequest;
		} catch {
			return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
		}
		record.rpcMethod = rpc.method;
		record.body = rpc;

		if (rpc.id === undefined || rpc.id === null) {
			record.status = 202;
			res.writeHead(202);
			res.end();
			return;
		}
		const ok = (result: unknown) => json(200, { jsonrpc: "2.0", id: rpc.id, result });
		const fail = (code: number, message: string) => json(200, { jsonrpc: "2.0", id: rpc.id, error: { code, message } });

		switch (rpc.method) {
			case "initialize": {
				const asked = rpc.params?.protocolVersion;
				const protocolVersion =
					typeof asked === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
						? asked
						: "2025-06-18";
				return ok({
					protocolVersion,
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "polvo", version: "1" },
				});
			}
			case "ping":
				return ok({});
			case "tools/list":
				return ok({ tools: this.tools });
			case "tools/call": {
				const name = String(rpc.params?.name ?? "");
				const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
				this.toolCalls.push({ name, arguments: args });
				const custom = this.handlers.get(name);
				if (custom) return ok(custom(args));
				if (name === "wait" && this.waitDelayMs > 0) {
					setTimeout(() => ok(this.callTool(name, args)), this.waitDelayMs);
					return;
				}
				return ok(this.callTool(name, args));
			}
			default:
				return fail(-32601, `method not found: ${rpc.method}`);
		}
	}

	private callTool(name: string, args: Record<string, unknown>): ToolCallResult {
		const text = (t: string, isError = false) => ({
			content: [{ type: "text" as const, text: t }],
			...(isError ? { isError: true as const } : {}),
		});
		switch (name) {
			case "search_web":
				return text(`results for "${String(args.query)}": example.org/one, example.org/two`);
			case "delegate":
				this.waitCounts.set("h1", 0);
				return text(JSON.stringify(this.pendingOf("h1")));
			case "wait": {
				const handle = String(args.handle);
				const seen = this.waitCounts.get(handle);
				if (seen === undefined) return text(`unknown handle: ${handle}`, true);
				this.waitCounts.set(handle, seen + 1);
				if (seen < this.waitPendingRounds) return text(JSON.stringify(this.pendingOf(handle)));
				this.waitCounts.delete(handle);
				return text(DELEGATE_FINAL_TEXT);
			}
			default:
				return text(`unknown tool: ${name}`, true);
		}
	}

	private pendingOf(handle: string): { status: "pending"; handle: string; note?: string } {
		return { status: "pending", handle, ...(this.pendingNote === undefined ? {} : { note: this.pendingNote }) };
	}
}
