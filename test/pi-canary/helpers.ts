import { afterEach, beforeEach } from "vitest";
import { FakeLlmServer } from "../support/fake-llm.ts";
import { FakePolvoProxy } from "../support/fake-polvo-proxy.ts";
import {
	ISOLATION_FLAGS,
	MODEL_ARGS,
	type PiOptions,
	PiRpc,
	type RpcRecord,
	Sandbox,
	writeModelProxyConfig,
} from "../support/pi-rpc.ts";

export const RUN_TOKEN = "run-token-0123456789abcdef";

export interface SpikeEnv {
	llm: FakeLlmServer;
	proxy: FakePolvoProxy;
	sandbox: Sandbox;
	/** Spawn `pi --mode rpc` isolated in the sandbox, routed to the fake model proxy. */
	pi(args?: string[], opts?: Omit<PiOptions, "sandbox" | "args">): PiRpc;
}

/**
 * Per-test fakes and sandbox, torn down afterwards (children closed, servers
 * stopped, temp dirs removed). Returns a live view filled in by `beforeEach`.
 */
export function useSpikeEnv(): SpikeEnv {
	const children: PiRpc[] = [];
	const env = {} as SpikeEnv;
	beforeEach(async () => {
		env.llm = new FakeLlmServer();
		env.proxy = new FakePolvoProxy();
		env.sandbox = new Sandbox();
		await Promise.all([env.llm.start(), env.proxy.start()]);
		writeModelProxyConfig(env.sandbox, env.llm.baseUrl);
		env.pi = (args = [], opts = {}) => {
			const child = new PiRpc({
				sandbox: env.sandbox,
				args: [...ISOLATION_FLAGS, ...MODEL_ARGS, ...args],
				...opts,
				env: { OCTOPI_MODEL_PROXY_TOKEN: RUN_TOKEN, ...opts.env },
			});
			children.push(child);
			return child;
		};
	});
	afterEach(async () => {
		await Promise.all(children.splice(0).map((c) => c.close()));
		await Promise.all([env.llm.stop(), env.proxy.stop()]);
		env.sandbox.dispose();
	});
	return env;
}

export function ofType(records: RpcRecord[], type: string): RpcRecord[] {
	return records.filter((r) => r.type === type);
}

export interface AssistantEvent {
	type: string;
	contentIndex?: number;
	delta?: string;
	content?: string;
	id?: string;
	toolName?: string;
	toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
}

export function assistantEvents(records: RpcRecord[]): AssistantEvent[] {
	return ofType(records, "message_update").map((r) => r.assistantMessageEvent as AssistantEvent);
}

export interface WireMessage {
	role: string;
	content: unknown;
	stopReason?: string;
	usage?: Usage;
	errorMessage?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

/** `message_end` records for assistant messages, in order. */
export function assistantMessages(records: RpcRecord[]): WireMessage[] {
	return ofType(records, "message_end")
		.map((r) => r.message as WireMessage)
		.filter((m) => m.role === "assistant");
}
