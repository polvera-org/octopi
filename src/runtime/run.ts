/**
 * `octopi run`: the single-shot orchestrator (architecture §3.5 state machine).
 *
 * config → init (secrets) → skills → pi SDK → provider → session → extensions
 * (core: gate + skill alias + projection; prompt; Polvo bridge) → `ready` →
 * `conversation` → prompt → frames → exactly one `result` (always last).
 *
 * Abort (host abort frame, stdin EOF, SIGTERM, or a limit) calls
 * `session.abort()` without awaiting it (G7) and waits for `agent_settled` at
 * most `killGraceMs − 500` ms; then the mapper finishes the run itself.
 *
 * Exit codes (§3.0): 0 a `result` was emitted, 2 bad run-config/init, 3 tool
 * discovery failed, 4 provider/model invalid, 5 session open/lock failed,
 * 70 internal error. Every non-zero exit is preceded by a fatal `error` frame.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AgentSession, AgentSessionEvent, ExtensionFactory, InlineExtension, PromptOptions } from "@earendil-works/pi-coding-agent";
import { BridgeDiscoveryError, createPolvoBridgeExtension } from "../extension/polvo-bridge/index.ts";
import type { PackTool } from "../packs/interface.ts";
import { createPacksExtension, PackError, type PacksExtension } from "../packs/registry.ts";
import { createGate, type GateEvent } from "../policy/gate.ts";
import { parseRunConfig, type RunConfigV1, type RunPolicy } from "../protocol/run-config.ts";
import type { OutboundFrame, StepKind } from "../protocol/types.ts";
import { PROTOCOL_VERSION } from "../protocol/version.ts";
import { ProviderConfigError, resolveProviderRegistration } from "../providers/resolve.ts";
import { initialMapperState, type MapperEnv, type MapperInput, mapEvent } from "./events.ts";
import { type Host, HostInitError, type InitSecrets } from "./host.ts";
import { type LimitHit, RunLimits } from "./limits.ts";
import { loadPi, type PiSdk, piVersion } from "./pi-loader.ts";
import { projectForModel } from "./projection.ts";
import { createPromptExtension, DEFAULT_PREAMBLE } from "./prompt.ts";
import { type Redactor, TextStreamRedactor } from "./redact.ts";
import { openSession, redactSessionFile, SessionError } from "./session.ts";
import { type MaterializedSkills, materializeSkills, resolveSkillAlias, SkillError } from "./skills.ts";
import { octopiVersion } from "./version.ts";

export const EXIT = { ok: 0, config: 2, tools: 3, provider: 4, session: 5, internal: 70 } as const;

/** A startup failure with its exit code. */
export class RunFailure extends Error {
	override readonly name = "RunFailure";
	readonly code: number;
	constructor(code: number, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.code = code;
	}
}

export interface RunOptions {
	/** `<runDir>/octopi-run.json`; its directory is the run dir. */
	configPath: string;
	host: Host;
	/** Shared with the host: secrets are registered here as soon as `init` arrives. */
	redactor: Redactor;
	/** For `auth: { kind: "env" }` models (standalone use). Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Injectable for tests. */
	loadSdk?: () => Promise<PiSdk>;
	now?: () => number;
}

/** Runs one prompt end to end and returns the process exit code. Never throws. */
export async function runOnce(opts: RunOptions): Promise<number> {
	const run = new Run(opts);
	try {
		return await run.execute();
	} catch (err) {
		if (run.resultSent) return EXIT.ok;
		const code = err instanceof RunFailure ? err.code : EXIT.internal;
		const message = err instanceof RunFailure ? err.message : `internal error: ${err instanceof Error ? err.message : String(err)}`;
		opts.host.emit({ type: "error", message, fatal: true });
		if (!(err instanceof RunFailure)) process.stderr.write(`octopi: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
		return code;
	} finally {
		await run.disposePacks();
		run.dispose();
	}
}

class Run {
	resultSent = false;
	private readonly opts: RunOptions;
	private readonly now: () => number;
	private readonly cleanups: Array<() => void> = [];
	private readonly streams = new Map<string, TextStreamRedactor>();
	private session: AgentSession | undefined;
	private packs: PacksExtension | undefined;
	private sessionFile: string | undefined;
	private aborting = false;
	private settleTimer: NodeJS.Timeout | undefined;
	private killGraceMs = 0;
	private feedFn: ((input: MapperInput) => void) | undefined;
	private resolveDone: () => void = () => {};
	private readonly done = new Promise<void>((resolve) => (this.resolveDone = resolve));

	constructor(opts: RunOptions) {
		this.opts = opts;
		this.now = opts.now ?? Date.now;
	}

	/** Pack `dispose` (browser processes, temp files): after the result, before the session closes. */
	async disposePacks(): Promise<void> {
		await this.packs?.disposeAll();
	}

	dispose(): void {
		clearTimeout(this.settleTimer);
		for (const fn of this.cleanups.splice(0).reverse()) {
			try {
				fn();
			} catch {
				// best effort
			}
		}
	}

	async execute(): Promise<number> {
		const { host, redactor } = this.opts;
		const cfg = readConfig(this.opts.configPath);
		this.killGraceMs = cfg.limits.killGraceMs;
		const secrets = await host.init().catch((err: unknown) => {
			throw new RunFailure(EXIT.config, err instanceof HostInitError ? err.message : `init failed: ${String(err)}`);
		});
		redactor.register(secrets.modelToken);
		redactor.register(secrets.mcpToken);
		if (cfg.model.auth.kind === "env") redactor.register((this.opts.env ?? process.env)[cfg.model.auth.name]);
		host.onAbort(() => this.beginAbort());

		const summary = cfg.purpose === "summary";
		const runDir = dirname(resolve(this.opts.configPath));
		const agentDir = join(runDir, "agent");
		const prompt = buildPrompt(cfg);
		const skills = summary ? { dir: join(runDir, "skills"), skills: [] } : prepareSkills(cfg, runDir);
		const tools = summary ? null : cfg.tools;
		if (tools && !secrets.mcpToken) throw new RunFailure(EXIT.config, "the run has Polvo tools, but the init frame carried no mcpToken");
		try {
			mkdirSync(agentDir, { recursive: true });
		} catch (err) {
			throw new RunFailure(EXIT.config, `cannot create the run's agent dir: ${(err as Error).message}`);
		}

		const sdk = await (this.opts.loadSdk ?? loadPi)();
		const { model, modelRuntime } = await this.resolveModel(sdk, cfg, secrets, agentDir);

		let opened: ReturnType<typeof openSession>;
		try {
			opened = openSession(sdk.SessionManager, cfg);
		} catch (err) {
			if (err instanceof SessionError) throw new RunFailure(EXIT.session, err.message);
			throw err;
		}
		this.cleanups.push(opened.release);
		// Runs just before the lock is released (cleanups run in reverse), after pi's last write.
		const sessionFile = opened.manager.isPersisted() ? opened.manager.getSessionFile() : undefined;
		if (sessionFile !== undefined) {
			this.sessionFile = sessionFile;
			this.cleanups.push(() => this.redactSession());
		}

		// --- mapper, limits, gate --------------------------------------------------
		const limits = new RunLimits({
			maxTurns: summary ? 1 : cfg.limits.maxTurns,
			maxCostMicrousd: cfg.limits.maxCostMicrousd,
			priorCostMicrousd: cfg.priorCostMicrousd,
			hardBudget: cfg.hardBudget,
		});
		const appTools = new Set<string>();
		const packStepKinds = new Map<string, StepKind>();
		const packs = summary || cfg.packs.length === 0 ? undefined : this.loadPacks(cfg, runDir, appTools, packStepKinds);
		const writeOldTexts = new Map<string, string | undefined>();
		const editInputs = new Map<string, unknown>();
		const onGateEvent = (e: GateEvent) => {
			if (e.type === "gate_start" && (e.toolName === "edit" || e.toolName === "write")) editInputs.set(e.toolCallId, e.input);
			if (e.type === "gate_verdict" && e.allowed) writeOldTexts.set(e.toolCallId, e.oldText);
			feed(e);
		};
		const gate = createGate({
			cwd: cfg.cwd,
			policy: withSkillsRoot(cfg.policy, skills),
			appTools,
			...(packs ? { packTools: packs.tools } : {}),
			...(skills.skills.length > 0 ? { skillsDir: skills.dir } : {}),
			broker: { ask: (req, signal) => host.askPermission(req, signal) },
			emit: onGateEvent,
		});
		const env: MapperEnv = {
			runId: cfg.runId,
			cwd: cfg.cwd,
			modelContextWindow: cfg.model.contextWindow,
			appToolNames: appTools,
			packStepKinds,
			...(skills.skills.length > 0 ? { skillsDir: skills.dir } : {}),
			blockedReasons: gate.blocked,
			writeOldTexts,
			editInputs,
			now: this.now,
		};
		let state = initialMapperState(env);
		const feed = (input: MapperInput) => {
			const r = mapEvent(state, input, env);
			state = r.state;
			for (const frame of r.frames) this.out(frame, limits);
		};
		this.feedFn = feed;

		// --- extensions ----------------------------------------------------------
		let coreInstalled = false;
		const core: ExtensionFactory = (pi) => {
			// The run's only tool_call handler: skill alias → real path, then the gate (§3.3).
			pi.on("tool_call", async (event, ctx) => {
				if (skills.skills.length > 0) mapSkillAlias(event.toolName, event.input, skills.dir);
				return gate.handler(event, ctx);
			});
			// Invariant 2: a tool that prints a run secret hands back `[redacted]`, before pi stores the result or sends it to the model.
			pi.on("tool_result", (event) => {
				if (!redactor.active) return undefined;
				const content = redactor.value(event.content);
				const structuredContent = event.structuredContent === undefined ? undefined : redactor.value(event.structuredContent);
				if (JSON.stringify(content) === JSON.stringify(event.content) && JSON.stringify(structuredContent) === JSON.stringify(event.structuredContent)) return undefined;
				return { content, ...(structuredContent === undefined ? {} : { structuredContent }) };
			});
			pi.on("context", (event) => ({ messages: projectForModel(event.messages) }));
			coreInstalled = true;
		};
		const extensions: InlineExtension[] = [
			{ name: "octopi-core", factory: core },
			{
				name: "octopi-prompt",
				factory: createPromptExtension({
					purpose: cfg.purpose,
					instructions: cfg.instructions,
					skills: skills.skills,
					onDrift: () => this.out({ type: "log", level: "warn", code: "prompt_drift", message: "the system prompt or tool declarations changed since this conversation began; the prompt cache restarts" }, limits),
					onError: (err) => {
						this.out({ type: "error", message: `system prompt composition failed: ${(err as Error).message}`, fatal: true }, limits);
						this.beginAbort();
					},
				}),
			},
		];
		// The bridge loads before the packs (pi runs factories in order, awaiting each), so
		// `appTools` is filled when the packs check their names against it.
		let bridgeError: unknown;
		if (tools) {
			const bridge = createPolvoBridgeExtension({
				url: tools.url,
				token: secrets.mcpToken!,
				...(tools.toolNames ? { expectedToolNames: tools.toolNames } : {}),
				onRegistered: (names) => names.forEach((n) => appTools.add(n)),
				signal: this.abortSignal(),
			});
			extensions.push({
				name: "polvo-bridge",
				factory: async (pi) => {
					try {
						await bridge(pi);
					} catch (err) {
						bridgeError = err;
						throw err;
					}
				},
			});
		}
		let packError: PackError | undefined;
		if (packs) {
			extensions.push({
				name: "octopi-packs",
				factory: (pi) => {
					try {
						packs.factory(pi);
					} catch (err) {
						if (err instanceof PackError) packError = err;
						throw err;
					}
				},
			});
		}

		// --- session ---------------------------------------------------------------
		const settingsManager = sdk.SettingsManager.inMemory({
			quietStartup: true,
			compaction: { enabled: true, ...compactionTokens(cfg.model.contextWindow) },
			retry: { enabled: true },
		});
		const resourceLoader = new sdk.DefaultResourceLoader({
			cwd: cfg.cwd,
			agentDir,
			settingsManager,
			extensionFactories: extensions,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalSkillPaths: [],
			appendSystemPrompt: [],
			// A set prompt also stops `.pi/SYSTEM.md` discovery; `prompt.ts` composes the real one.
			systemPrompt: cfg.instructions.trim() === "" ? DEFAULT_PREAMBLE : cfg.instructions,
		});
		await resourceLoader.reload();
		const created = await sdk.createAgentSession({
			cwd: cfg.cwd,
			agentDir,
			model,
			modelRuntime,
			settingsManager,
			resourceLoader,
			sessionManager: opened.manager,
			thinkingLevel: cfg.model.reasoning ? (cfg.model.thinking ?? "off") : "off",
			...(summary ? { noTools: "all" as const } : {}),
		});
		const session = created.session;
		this.session = session;
		this.cleanups.push(() => session.dispose());

		if (bridgeError !== undefined || created.extensionsResult.errors.length > 0 || !coreInstalled) {
			if (this.aborting) return this.finishCancelled();
			if (bridgeError !== undefined) {
				const message = bridgeError instanceof BridgeDiscoveryError ? bridgeError.message : `Polvo tool discovery failed: ${String(bridgeError)}`;
				throw new RunFailure(EXIT.tools, message);
			}
			if (packError !== undefined) throw new RunFailure(EXIT.config, packError.message);
			const why = created.extensionsResult.errors.map((e) => `${e.path}: ${e.error}`).join("; ") || "the permission gate was not installed";
			throw new RunFailure(EXIT.internal, `octopi extensions failed to load: ${why}`);
		}

		const unsubscribe = session.subscribe((event) => {
			feed(this.scrub(event));
			if (event.type === "turn_end") {
				const msg = event.message as { role?: string; stopReason?: string };
				const hit = limits.turnEnded(msg.role === "assistant" && msg.stopReason === "toolUse");
				if (hit) this.hitLimit(hit);
			}
		});
		this.cleanups.push(unsubscribe);

		// --- run ---------------------------------------------------------------------
		this.out({ type: "ready", v: 1, protocol: PROTOCOL_VERSION, octopi: octopiVersion(), pi: piVersion() }, limits);
		feed({ type: "session_opened", id: session.sessionId });
		if (opened.cwdChangedFrom !== undefined) {
			this.out({ type: "log", level: "info", code: "cwd_changed", message: "the conversation continues in a different working directory" }, limits);
		}

		if (limits.exhaustedAtStart()) {
			feed({ type: "limit_reached", stopReason: "budget" });
			feed({ type: "settle_timeout" });
		} else if (this.aborting) {
			feed({ type: "settle_timeout" });
		} else {
			session.prompt(prompt.text, { expandPromptTemplates: false, ...(prompt.images.length > 0 ? { images: prompt.images } : {}) }).then(
				() => {
					// pi settles before `prompt` resolves; this only covers a prompt pi did not run.
					if (!this.aborting) feed(settled(false));
				},
				(err: unknown) => {
					if (state.done) return;
					this.out({ type: "error", message: err instanceof Error ? err.message : String(err), fatal: true }, limits);
					feed(settled(this.aborting));
				},
			);
		}
		await this.done;
		return EXIT.ok;
	}

	private loadPacks(cfg: RunConfigV1, runDir: string, appTools: ReadonlySet<string>, stepKinds: Map<string, StepKind>): PacksExtension {
		const { host, redactor } = this.opts;
		try {
			this.packs = createPacksExtension({
				packs: cfg.packs,
				ctx: {
					cwd: cfg.cwd,
					runDir,
					policy: cfg.policy,
					signal: this.abortSignal(),
					log: (message) => {
						// Nothing may follow the result frame: late pack logs go to stderr.
						if (this.resultSent) process.stderr.write(redactor.text(`octopi: ${message}\n`));
						else host.emit({ type: "log", level: "info", code: "pack", message });
					},
				},
				reservedNames: appTools,
				onRegistered: (name: string, tool: PackTool) => stepKinds.set(name, tool.stepKind),
			});
		} catch (err) {
			if (err instanceof PackError) throw new RunFailure(EXIT.config, err.message);
			throw err;
		}
		return this.packs;
	}

	private async resolveModel(sdk: PiSdk, cfg: RunConfigV1, secrets: InitSecrets, agentDir: string) {
		let registration: ReturnType<typeof resolveProviderRegistration>;
		try {
			registration = resolveProviderRegistration(cfg.model, secrets, this.opts.env ?? process.env);
		} catch (err) {
			if (err instanceof ProviderConfigError) throw new RunFailure(EXIT.provider, err.message);
			throw err;
		}
		const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		try {
			modelRuntime.registerProvider(registration.name, registration.config);
		} catch (err) {
			throw new RunFailure(EXIT.provider, `model ${cfg.model.provider}/${cfg.model.id} cannot be registered: ${(err as Error).message}`);
		}
		const model = modelRuntime.getModel(cfg.model.provider, cfg.model.id);
		if (!model) throw new RunFailure(EXIT.provider, `model ${cfg.model.provider}/${cfg.model.id} is not available after registration`);
		return { model, modelRuntime };
	}

	/** Emits one frame through text-stream redaction; drives limits and completion. */
	private out(frame: OutboundFrame, limits: RunLimits): void {
		if (this.resultSent) return;
		const { host } = this.opts;
		if (frame.type === "text") {
			let stream = this.streams.get(frame.messageId);
			if (!stream) this.streams.set(frame.messageId, (stream = new TextStreamRedactor(this.opts.redactor)));
			const safe = stream.push(frame.text);
			if (safe !== "") host.emit({ ...frame, text: safe });
			return;
		}
		for (const [messageId, stream] of this.streams) {
			const rest = stream.flush();
			if (rest !== "") host.emit({ type: "text", messageId, text: rest, delta: true });
		}
		this.streams.clear();
		// The host may read the session as soon as it sees the result: scrub it first.
		if (frame.type === "result") this.redactSession();
		host.emit(frame);
		if (frame.type === "cost") {
			const hit = limits.addCost(frame.microusd);
			if (hit) this.hitLimit(hit);
		} else if (frame.type === "result") {
			this.resultSent = true;
			clearTimeout(this.settleTimer);
			this.resolveDone();
		}
	}

	/** Scrubs run secrets from the session file (see `redactSessionFile`); a no-op when it holds none. */
	private redactSession(): void {
		if (this.sessionFile === undefined) return;
		try {
			redactSessionFile(this.sessionFile, this.opts.redactor);
		} catch (err) {
			process.stderr.write(this.opts.redactor.text(`octopi: cannot scrub secrets from the session file: ${(err as Error).message}\n`));
		}
	}

	private hitLimit(hit: LimitHit): void {
		this.feedFn?.({ type: "limit_reached", stopReason: hit });
		this.beginAbort();
	}

	private beginAbort(): void {
		if (this.aborting || this.resultSent) return;
		this.aborting = true;
		this.abortController?.abort();
		if (!this.session || !this.feedFn) return; // startup checks `aborting` before prompting
		void this.session.abort().catch(() => {});
		this.settleTimer = setTimeout(() => this.feedFn?.({ type: "settle_timeout" }), Math.max(0, this.killGraceMs - 500));
	}

	private abortController: AbortController | undefined;
	private abortSignal(): AbortSignal {
		this.abortController ??= new AbortController();
		if (this.aborting) this.abortController.abort();
		return this.abortController.signal;
	}

	private finishCancelled(): number {
		this.feedFn?.({ type: "settle_timeout" });
		return EXIT.ok;
	}

	/** Redacts tool output before the mapper tails it, so a secret is never cut in half by the tail. */
	private scrub(event: AgentSessionEvent): MapperInput {
		const r = this.opts.redactor;
		if (!r.active) return event;
		switch (event.type) {
			case "tool_execution_start":
				return { ...event, args: r.value(event.args) };
			case "tool_execution_update":
				return { ...event, args: r.value(event.args), partialResult: r.value(event.partialResult) };
			case "tool_execution_end":
				return { ...event, result: r.value(event.result) };
			default:
				return event;
		}
	}
}

// ---------------------------------------------------------------------------

function readConfig(path: string): RunConfigV1 {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		throw new RunFailure(EXIT.config, `cannot read the run config: ${(err as Error).message}`);
	}
	const parsed = parseRunConfig(text);
	if (!parsed.ok) throw new RunFailure(EXIT.config, `invalid run config: ${parsed.errors.join("; ")}`);
	return parsed.config;
}

function prepareSkills(cfg: RunConfigV1, runDir: string): MaterializedSkills {
	try {
		return materializeSkills(cfg.skills, runDir);
	} catch (err) {
		if (err instanceof SkillError) throw new RunFailure(EXIT.config, err.message);
		throw err;
	}
}

type ImageContent = NonNullable<PromptOptions["images"]>[number];

interface PromptInput {
	text: string;
	images: ImageContent[];
}

/** The user turn: `<context>` first (never the system prompt), then the text, then attachments. */
export function buildPrompt(cfg: Pick<RunConfigV1, "prompt">): PromptInput {
	const { text, context, attachments } = cfg.prompt;
	const images: ImageContent[] = [];
	const files: string[] = [];
	for (const a of attachments) {
		if (!a.mime.startsWith("image/")) {
			files.push(`- ${a.path} (${a.mime})`);
			continue;
		}
		try {
			images.push({ type: "image", data: readFileSync(a.path).toString("base64"), mimeType: a.mime });
		} catch (err) {
			throw new RunFailure(EXIT.config, `cannot read attachment ${a.path}: ${(err as Error).message}`);
		}
	}
	let out = context ? `<context>\n${context}\n</context>\n\n${text}` : text;
	if (files.length > 0) out += `\n\nAttached files:\n${files.join("\n")}`;
	return { text: out, images };
}

/** Reads of the materialized skills must not prompt: `<runDir>/skills` is a read-only root. */
function withSkillsRoot(policy: RunPolicy, skills: MaterializedSkills): RunPolicy {
	if (skills.skills.length === 0 || policy.roots.some((r) => r.path === skills.dir)) return policy;
	return { ...policy, roots: [...policy.roots, { path: skills.dir, access: "ro" }] };
}

/** Rewrites `input.path` of a path-bearing read tool from the skill alias to the real skills dir (in place: pi executes these args). */
function mapSkillAlias(toolName: string, input: unknown, skillsDir: string): void {
	if (!["read", "grep", "find", "ls"].includes(toolName)) return;
	if (typeof input !== "object" || input === null) return;
	const args = input as { path?: unknown };
	if (typeof args.path !== "string") return;
	const real = resolveSkillAlias(args.path, skillsDir);
	if (real !== undefined) args.path = real;
}

/**
 * Compaction thresholds scaled to the model: pi's defaults (reserve 16 384,
 * keep 20 000 tokens) would leave a small-context model almost no room.
 */
export function compactionTokens(contextWindow: number): { reserveTokens: number; keepRecentTokens: number } {
	return {
		reserveTokens: Math.min(16_384, Math.floor(contextWindow / 4)),
		keepRecentTokens: Math.min(20_000, Math.floor(contextWindow / 10)),
	};
}

function settled(aborted: boolean): MapperInput {
	return { type: "agent_settled", aborted };
}

