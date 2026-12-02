/**
 * Stateless JSON-RPC client for the Polvo tool proxy (`POST /mcp`, §3.2).
 *
 * Bare requests (no `initialize`, no session id): the proxy is stateless. The
 * Bearer token is held in this object only, never read from or written to
 * `process.env`. Every request forwards the caller's `AbortSignal` (G10: an
 * ignored signal makes `abort` hang).
 */

export interface McpTool {
	name: string;
	title?: string;
	description?: string;
	inputSchema: Record<string, unknown>;
}

export type McpContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: string; [key: string]: unknown };

export interface McpCallResult {
	content?: McpContent[];
	structuredContent?: unknown;
	isError?: boolean;
}

/** The request never got a usable HTTP answer (network failure, timeout, 5xx). Worth retrying. */
export class BridgeTransportError extends Error {
	override readonly name = "BridgeTransportError";
}

/** The proxy answered, but refused or replied with something that is not a valid result. Not retried. */
export class BridgeProtocolError extends Error {
	override readonly name = "BridgeProtocolError";
	readonly status: number | undefined;
	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

export interface PolvoClientOptions {
	url: string;
	token: string;
	/** Injectable for tests; defaults to the global `fetch`. */
	fetch?: typeof fetch;
}

export class PolvoClient {
	readonly #url: string;
	readonly #token: string;
	readonly #fetch: typeof fetch;
	#nextId = 0;

	constructor(opts: PolvoClientOptions) {
		this.#url = opts.url;
		this.#token = opts.token;
		this.#fetch = opts.fetch ?? fetch;
	}

	/** One JSON-RPC call. Throws `BridgeTransportError`, `BridgeProtocolError`, or the signal's abort reason. */
	async rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		let response: Response;
		try {
			response = await this.#fetch(this.#url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${this.#token}`,
					"content-type": "application/json",
					accept: "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#nextId, method, params }),
				...(signal ? { signal } : {}),
			});
		} catch (err) {
			throw rethrowAbort(err, signal) ?? new BridgeTransportError(`polvo ${method}: ${errorText(err)}`, { cause: err });
		}

		let raw: string;
		try {
			raw = await response.text();
		} catch (err) {
			throw rethrowAbort(err, signal) ?? new BridgeTransportError(`polvo ${method}: reading the response failed: ${errorText(err)}`, { cause: err });
		}
		if (response.status >= 500) throw new BridgeTransportError(`polvo ${method}: HTTP ${response.status}`);
		if (!response.ok) throw new BridgeProtocolError(`polvo ${method}: HTTP ${response.status}${response.status === 401 ? " (unauthorized)" : ""}`, response.status);

		let body: unknown;
		try {
			body = JSON.parse(raw);
		} catch {
			throw new BridgeProtocolError(`polvo ${method}: response is not JSON`, response.status);
		}
		if (!isRecord(body)) throw new BridgeProtocolError(`polvo ${method}: response is not a JSON-RPC object`, response.status);
		if (isRecord(body.error)) {
			const { code, message } = body.error;
			throw new BridgeProtocolError(`polvo ${method}: ${String(message ?? "error")} (${String(code ?? "?")})`, response.status);
		}
		if (!("result" in body)) throw new BridgeProtocolError(`polvo ${method}: response has no result`, response.status);
		return body.result;
	}

	async listTools(signal?: AbortSignal): Promise<unknown> {
		return this.rpc("tools/list", {}, signal);
	}

	async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
		const result = await this.rpc("tools/call", { name, arguments: args }, signal);
		if (!isRecord(result)) throw new BridgeProtocolError(`polvo tools/call ${name}: result is not an object`);
		if (result.content !== undefined && !Array.isArray(result.content)) {
			throw new BridgeProtocolError(`polvo tools/call ${name}: result content is not an array`);
		}
		return result as McpCallResult;
	}
}

/** All text blocks of a result, concatenated. */
export function textOf(result: McpCallResult): string {
	return (result.content ?? []).map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

/** When the caller aborted, the abort reason wins over whatever `fetch` threw. */
function rethrowAbort(err: unknown, signal: AbortSignal | undefined): unknown {
	if (signal?.aborted) return signal.reason ?? err;
	return undefined;
}

function errorText(err: unknown): string {
	if (err instanceof Error) {
		const cause = err.cause instanceof Error ? `: ${err.cause.message}` : "";
		return `${err.message}${cause}`;
	}
	return String(err);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
