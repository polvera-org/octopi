/**
 * Loopback fake of an Anthropic-compatible `POST /v1/messages` endpoint
 * (P2 probe fixture; S5 moves it into `test/support/fake-llm.ts`).
 *
 * Records headers and body of every request and answers with a scripted
 * Anthropic SSE stream (`event:` + `data:` lines): `message_start` carrying
 * input/cache usage, text or `tool_use` content blocks, `message_delta` with
 * the stop reason and output usage, `message_stop`.
 */
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface AnthropicUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export type AnthropicReply =
	| { kind: "text"; deltas: string[]; usage?: AnthropicUsage }
	| { kind: "tool_use"; id: string; name: string; input: Record<string, unknown>; usage?: AnthropicUsage };

export interface AnthropicRequest {
	path: string;
	headers: IncomingHttpHeaders;
	body: { model?: string; system?: unknown; messages: Array<{ role: string; content: unknown }>; tools?: unknown[]; stream?: boolean; [k: string]: unknown };
}

const DEFAULT_USAGE: AnthropicUsage = { input: 50, output: 7, cacheRead: 1_000, cacheWrite: 200 };

export class FakeAnthropicServer {
	readonly requests: AnthropicRequest[] = [];
	private readonly script: AnthropicReply[] = [];
	private readonly server: Server;
	private port = 0;

	constructor() {
		this.server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${req.url}` } }));
					return;
				}
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AnthropicRequest["body"];
				this.requests.push({ path: req.url, headers: req.headers, body });
				this.respond(res, body.model ?? "fake", this.script.shift() ?? { kind: "text", deltas: ["ok"] });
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

	/** Base URL without `/v1`: the Anthropic SDK appends `/v1/messages`. */
	get baseUrl(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	enqueue(...replies: AnthropicReply[]): void {
		this.script.push(...replies);
	}

	private respond(res: ServerResponse, model: string, reply: AnthropicReply): void {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const send = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
		const usage = reply.usage ?? DEFAULT_USAGE;
		send("message_start", {
			message: {
				id: `msg_${this.requests.length}`,
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: usage.input,
					output_tokens: 1,
					cache_read_input_tokens: usage.cacheRead,
					cache_creation_input_tokens: usage.cacheWrite,
				},
			},
		});
		send("ping", {});
		let stopReason = "end_turn";
		if (reply.kind === "text") {
			send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			for (const d of reply.deltas) send("content_block_delta", { index: 0, delta: { type: "text_delta", text: d } });
			send("content_block_stop", { index: 0 });
		} else {
			const json = JSON.stringify(reply.input);
			const mid = Math.floor(json.length / 2);
			send("content_block_start", { index: 0, content_block: { type: "tool_use", id: reply.id, name: reply.name, input: {} } });
			send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: json.slice(0, mid) } });
			send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: json.slice(mid) } });
			send("content_block_stop", { index: 0 });
			stopReason = "tool_use";
		}
		send("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output } });
		send("message_stop", {});
		res.end();
	}
}
