/**
 * S0 probe support: builds pi sessions in-process through the SDK
 * (`createAgentSession`) the way `octopi run` will (Shape B):
 *
 * - inline extension factories only, no filesystem discovery of extensions,
 *   skills, prompt templates, themes, context files or SYSTEM.md;
 * - in-memory settings; model/provider registered on a `ModelRuntime` in
 *   memory (no `models.json`), with the agent dir inside the run dir;
 * - an injected `PermissionBroker` instead of `ctx.ui`.
 *
 * Every pi session event is recorded on one ordered `timeline` together with
 * the frames the probe gate emits, so ordering can be asserted.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
// Type-only: the SDK module is injected (or imported lazily) so a cold-start
// probe can load either the package entry or pi's bundled entry.
import type * as PiSdk from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, ExtensionAPI, InlineExtension, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { pendingOf, PolvoProxyClient, textOf } from "../pi-canary/extensions/polvo-bridge.ts";

export type PiSdkModule = typeof PiSdk;

/**
 * pi's own bundled SDK entry (`dist/bundle/index.js`): same 157 exports as the
 * package entry, but one file plus chunks instead of ~270 modules. Not listed
 * in the package `exports`, so it is resolved next to `dist/index.js`.
 */
export const PI_BUNDLED_SDK = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/index.js");

export const MODEL_TOKEN = "octopi-model-token-0123456789abcdef";

type Settings = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

/** Temp layout of one run: HOME, runDir (agent dir, skills, tmp), session dir, workdir. */
export class SdkSandbox {
	readonly root = mkdtempSync(join(tmpdir(), "octopi-s0-"));
	readonly home = join(this.root, "home");
	readonly runDir = join(this.root, "run");
	readonly agentDir = join(this.runDir, "agent");
	readonly runTmp = join(this.runDir, "tmp");
	readonly sessionDir = join(this.root, "state", "octopi", "sessions");
	readonly workdir = join(this.root, "work");

	constructor() {
		for (const d of [this.home, this.agentDir, this.runTmp, this.sessionDir, this.workdir]) mkdirSync(d, { recursive: true });
	}

	/** Every file under the sandbox root, relative to it (directories excluded). */
	files(): string[] {
		return (readdirSync(this.root, { recursive: true, withFileTypes: true }) as Array<{ isFile(): boolean; parentPath: string; name: string }>)
			.filter((e) => e.isFile())
			.map((e) => relative(this.root, join(e.parentPath, e.name)))
			.sort();
	}

	dispose(): void {
		rmSync(this.root, { recursive: true, force: true });
	}
}

/** What the probe gate emits; mirrors the `tool start` frame of §3.3. */
export interface ProbeFrame {
	type: "frame";
	frame: { type: "tool"; phase: "start"; callId: string; name: string } | { type: "permission_request"; toolCallId: string; tool: string };
}

export type TimelineEntry = AgentSessionEvent | ProbeFrame | { type: "probe"; note: string; data?: unknown };

export type Decision = "allow" | "deny" | "cancel";

/** The octopi-side permission seam (§3.3): no dependency on pi's UI context. */
export interface PermissionBroker {
	ask(req: { toolCallId: string; tool: string; input: unknown }): Promise<Decision>;
}

export interface GateOptions {
	broker: PermissionBroker;
	/** Tools that need a decision; others are allowed without asking. */
	askFor: ReadonlySet<string>;
	timeline: TimelineEntry[];
	/** Called in the hook before returning; lets tests observe pre-execution state. */
	onGate?: (toolName: string, input: unknown) => void;
}

/** Probe version of `src/policy/gate.ts`: emits `tool start`, asks the broker, blocks on deny/cancel. */
export function gateExtension(opts: GateOptions): InlineExtension {
	return {
		name: "octopi-gate",
		factory: (pi: ExtensionAPI) => {
			pi.on("tool_call", async (event, ctx) => {
				opts.timeline.push({ type: "probe", note: "gate_enter", data: { toolCallId: event.toolCallId, hasUI: ctx.hasUI } });
				opts.timeline.push({ type: "frame", frame: { type: "tool", phase: "start", callId: event.toolCallId, name: event.toolName } });
				opts.onGate?.(event.toolName, event.input);
				if (!opts.askFor.has(event.toolName)) return undefined;
				opts.timeline.push({ type: "frame", frame: { type: "permission_request", toolCallId: event.toolCallId, tool: event.toolName } });
				const decision = await opts.broker.ask({ toolCallId: event.toolCallId, tool: event.toolName, input: event.input });
				if (decision === "allow") return undefined;
				return { block: true, reason: decision === "deny" ? `${event.toolName} was declined by the owner` : `${event.toolName} was cancelled` };
			});
		},
	};
}

/** Probe version of the native Polvo bridge, configured by arguments instead of env. */
export function bridgeExtension(cfg: { url: string; token: string; maxRounds?: number }): InlineExtension {
	return {
		name: "polvo-bridge",
		factory: async (pi: ExtensionAPI) => {
			const client = new PolvoProxyClient(cfg.url, cfg.token);
			const maxRounds = cfg.maxRounds ?? 120;
			const { tools } = await client.listTools();
			for (const tool of tools) {
				if (tool.name === "wait") continue;
				pi.registerTool({
					name: tool.name,
					label: tool.name,
					description: tool.description ?? tool.name,
					promptSnippet: (tool.description ?? tool.name).split(". ")[0],
					parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema ?? { type: "object", properties: {} }),
					async execute(_id, params, signal, onUpdate) {
						let result = await client.callTool(tool.name, params, signal);
						let rounds = 0;
						for (let pending = pendingOf(result); pending; pending = pendingOf(result)) {
							if (rounds >= maxRounds) throw new Error(`${tool.name} still pending after ${rounds} waits`);
							rounds++;
							onUpdate?.({ content: [{ type: "text", text: `waiting on ${tool.name} (round ${rounds})` }], details: { origin: "app", handle: pending.handle, rounds } });
							result = await client.callTool("wait", { handle: pending.handle }, signal);
						}
						if (result.isError) throw new Error(textOf(result));
						return { content: [{ type: "text", text: textOf(result) }], details: { origin: "app", rounds } };
					},
				});
			}
		},
	};
}

export interface ProviderSpec {
	baseUrl: string;
	api?: "openai-completions" | "anthropic-messages";
	apiKey?: string;
	headers?: Record<string, string>;
	model?: { id?: string; input?: Array<"text" | "image">; contextWindow?: number; maxTokens?: number };
}

export interface OpenSessionOptions {
	provider: ProviderSpec;
	cwd?: string;
	extensions?: InlineExtension[];
	settings?: Settings;
	/** `memory` (default: file in sandbox.sessionDir), `open` an existing file, or `fork` it into a new file. */
	session?: { kind: "file" } | { kind: "memory" } | { kind: "open"; path: string } | { kind: "fork"; path: string };
	/** Extra skill dirs/files (e.g. `<runDir>/skills`); discovery stays off. */
	skillPaths?: string[];
	/** Replaces pi's default preamble/tools/rules/docs sections (`customPrompt`). */
	systemPrompt?: string;
	tools?: string[];
}

export interface OpenedSession {
	session: AgentSession;
	timeline: TimelineEntry[];
	extensionErrors: Array<{ path: string; error: string }>;
	startupMs: number;
	/** Prompt and wait for `agent_settled`; returns the timeline slice of this run. */
	run(text: string, images?: Array<{ type: "image"; data: string; mimeType: string }>): Promise<TimelineEntry[]>;
	dispose(): void;
}

/** The isolation recipe of §3.1 in SDK terms. */
export async function openSdkSession(
	sandbox: SdkSandbox,
	opts: OpenSessionOptions,
	timeline: TimelineEntry[] = [],
	sdk?: PiSdkModule,
): Promise<OpenedSession> {
	const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = sdk ?? (await import("@earendil-works/pi-coding-agent"));
	const t0 = performance.now();
	const cwd = opts.cwd ?? sandbox.workdir;
	const settingsManager = SettingsManager.inMemory({ quietStartup: true, ...opts.settings });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(sandbox.agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const api = opts.provider.api ?? "openai-completions";
	modelRuntime.registerProvider("polvo", {
		name: "Polvo model proxy",
		baseUrl: opts.provider.baseUrl,
		api,
		apiKey: opts.provider.apiKey ?? MODEL_TOKEN,
		headers: opts.provider.headers ?? { "X-Polvo-Run-Token": MODEL_TOKEN },
		models: [
			{
				id: "fake-model",
				name: "Fake Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				contextWindow: 200_000,
				maxTokens: 8_192,
				...opts.provider.model,
			},
		],
	});
	const model = modelRuntime.getModel("polvo", opts.provider.model?.id ?? "fake-model");
	if (!model) throw new Error("model not registered");

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: sandbox.agentDir,
		settingsManager,
		extensionFactories: opts.extensions ?? [],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalSkillPaths: opts.skillPaths ?? [],
		appendSystemPrompt: [],
		// `systemPrompt` set => no `.pi/SYSTEM.md` discovery; undefined would discover it.
		systemPromptOverride: () => opts.systemPrompt,
		...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
	});
	await resourceLoader.reload();

	const kind = opts.session ?? { kind: "file" };
	const sessionManager =
		kind.kind === "memory"
			? SessionManager.inMemory(cwd)
			: kind.kind === "open"
				? SessionManager.open(kind.path, sandbox.sessionDir, cwd)
				: kind.kind === "fork"
					? SessionManager.forkFrom(kind.path, cwd, sandbox.sessionDir)
					: SessionManager.create(cwd, sandbox.sessionDir);

	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir: sandbox.agentDir,
		model,
		modelRuntime,
		settingsManager,
		resourceLoader,
		sessionManager,
		thinkingLevel: "off",
		...(opts.tools ? { tools: opts.tools } : {}),
	});
	const startupMs = performance.now() - t0;
	const unsubscribe = session.subscribe((event) => timeline.push(event));

	return {
		session,
		timeline,
		extensionErrors: extensionsResult.errors,
		startupMs,
		async run(text, images) {
			const start = timeline.length;
			await session.prompt(text, images ? { images } : undefined);
			return timeline.slice(start);
		},
		dispose() {
			unsubscribe();
			session.dispose();
		},
	};
}

export function eventsOf<T extends TimelineEntry["type"]>(entries: TimelineEntry[], type: T): Array<Extract<TimelineEntry, { type: T }>> {
	return entries.filter((e): e is Extract<TimelineEntry, { type: T }> => e.type === type);
}

/** Index of the first entry matching `pred`, or -1. */
export function indexWhere(entries: TimelineEntry[], pred: (e: TimelineEntry) => boolean): number {
	return entries.findIndex(pred);
}

export function percentile(values: number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx] ?? Number.NaN;
}

/** A 2×2 red PNG (valid, so pi's image normalization accepts it). */
export const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=";
