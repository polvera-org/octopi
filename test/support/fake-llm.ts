/**
 * Loopback fake of an OpenAI-compatible Chat Completions endpoint.
 *
 * Stands in for Polvo's host-side model proxy: pi is pointed at its `baseUrl`
 * and must carry the per-run token header. Every request is recorded verbatim
 * (headers + parsed body) and answered with a scripted SSE stream, so tests
 * stay deterministic and never reach a real provider.
 */
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ScriptedToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface ScriptedUsage {
	promptTokens: number;
	completionTokens: number;
	cachedTokens?: number;
}

/** One scripted assistant response. */
export type ScriptedReply =
	| { kind: "text"; deltas: string[]; usage?: ScriptedUsage }
	| { kind: "tool_calls"; calls: ScriptedToolCall[]; text?: string; usage?: ScriptedUsage }
	/** Emit `deltas`, then keep the stream open until the client disconnects. */
	| { kind: "hang"; deltas: string[] };

export interface RecordedRequest {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	body: ChatCompletionsBody;
	/** Raw request body bytes as text, for byte-level comparisons. */
	rawBody: string;
	/** Set once the client closed the connection before the stream finished. */
	clientAborted: boolean;
}

export interface ChatMessage {
	role: string;
	content?: unknown;
	tool_calls?: unknown;
	tool_call_id?: string;
}

export interface ChatCompletionsBody {
	model?: string;
	stream?: boolean;
	messages: ChatMessage[];
	tools?: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
	[key: string]: unknown;
}

const DEFAULT_USAGE: ScriptedUsage = { promptTokens: 120, completionTokens: 8, cachedTokens: 0 };

export class FakeLlmServer {
	readonly requests: RecordedRequest[] = [];
	private readonly script: ScriptedReply[] = [];
	private readonly server: Server;
	private readonly waiters: Array<{ count: number; resolve: () => void }> = [];
	private port = 0;

	constructor() {
		this.server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const rawBody = Buffer.concat(chunks).toString("utf8");
				if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }));
					return;
				}
				const record: RecordedRequest = {
					method: req.method,
					path: req.url,
					headers: req.headers,
					body: JSON.parse(rawBody) as ChatCompletionsBody,
					rawBody,
					clientAborted: false,
				};
				this.requests.push(record);
				res.on("close", () => {
					if (!res.writableFinished) record.clientAborted = true;
				});
				const reply = this.script.shift() ?? { kind: "text", deltas: ["ok"] };
				void this.respond(res, record, reply);
				this.notifyWaiters();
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

	/** Base URL pi should use (`.../v1`); pi appends `/chat/completions`. */
	get baseUrl(): string {
		return `http://127.0.0.1:${this.port}/v1`;
	}

	enqueue(...replies: ScriptedReply[]): void {
		this.script.push(...replies);
	}

	/** Resolve once at least `count` requests have been received. */
	waitForRequests(count: number): Promise<void> {
		if (this.requests.length >= count) return Promise.resolve();
		return new Promise((resolve) => this.waiters.push({ count, resolve }));
	}

	private notifyWaiters(): void {
		for (let i = this.waiters.length - 1; i >= 0; i--) {
			const w = this.waiters[i];
			if (w && this.requests.length >= w.count) {
				this.waiters.splice(i, 1);
				w.resolve();
			}
		}
	}

	private async respond(res: ServerResponse, record: RecordedRequest, reply: ScriptedReply): Promise<void> {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
		const model = record.body.model ?? "fake";
		const id = `chatcmpl-${this.requests.length}`;
		const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
		const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
			send({
				id,
				object: "chat.completion.chunk",
				created: 1_700_000_000,
				model,
				choices: [{ index: 0, delta, finish_reason: finishReason }],
			});

		chunk({ role: "assistant", content: "" });

		if (reply.kind === "hang") {
			for (const d of reply.deltas) chunk({ content: d });
			// Leave the stream open; the client is expected to abort it.
			return;
		}

		let finish = "stop";
		if (reply.kind === "text") {
			for (const d of reply.deltas) {
				chunk({ content: d });
				await tick();
			}
		} else {
			if (reply.text) chunk({ content: reply.text });
			reply.calls.forEach((call, index) => {
				chunk({
					tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }],
				});
				const args = JSON.stringify(call.arguments);
				const mid = Math.floor(args.length / 2);
				// Split the arguments to exercise toolcall_delta reassembly.
				chunk({ tool_calls: [{ index, function: { arguments: args.slice(0, mid) } }] });
				chunk({ tool_calls: [{ index, function: { arguments: args.slice(mid) } }] });
			});
			finish = "tool_calls";
		}
		chunk({}, finish);
		const usage = reply.usage ?? DEFAULT_USAGE;
		send({
			id,
			object: "chat.completion.chunk",
			created: 1_700_000_000,
			model,
			choices: [],
			usage: {
				prompt_tokens: usage.promptTokens,
				completion_tokens: usage.completionTokens,
				total_tokens: usage.promptTokens + usage.completionTokens,
				prompt_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
			},
		});
		res.write("data: [DONE]\n\n");
		res.end();
	}
}

function tick(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** Extract the system/developer prompt text from a recorded request. */
export function systemPromptOf(req: RecordedRequest): string {
	const sys = req.body.messages.filter((m) => m.role === "system" || m.role === "developer");
	return sys.map((m) => contentText(m.content)).join("\n---\n");
}

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
			.join("");
	}
	return "";
}
