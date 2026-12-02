/**
 * P12 probe child: builds a pi runtime in-process with an inline octopi
 * extension and a custom agent dir, mounts pi's own `InteractiveMode` on a
 * virtual (non-TTY) terminal, submits one prompt through the editor, and
 * prints a JSON report on stderr's last line before exiting.
 *
 * argv[2]: JSON `{ agentDir, cwd, sessionDir, baseUrl, token }`.
 */
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionAPI,
	InteractiveMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface ChildConfig {
	agentDir: string;
	cwd: string;
	sessionDir: string;
	baseUrl: string;
	token: string;
}

const cfg = JSON.parse(process.argv[2] ?? "{}") as ChildConfig;
const gateSeen: string[] = [];

/** Stand-in for an OctopiPack + policy gate: a provider, one tool, and the gate. */
function octopiExtension(pi: ExtensionAPI): void {
	pi.registerProvider("octopi", {
		name: "octopi test provider",
		baseUrl: cfg.baseUrl,
		apiKey: cfg.token,
		api: "openai-completions",
		models: [
			{
				id: "fake-model",
				name: "Fake",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8_192,
			},
		],
	});
	pi.registerTool({
		name: "octopi_ping",
		label: "octopi_ping",
		description: "Answers pong.",
		promptSnippet: "Answers pong",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "pong" }], details: {} };
		},
	});
	pi.on("tool_call", async (event) => {
		gateSeen.push(event.toolName);
		return undefined;
	});
}

/** Minimal in-memory implementation of pi-tui's `Terminal` (structural). */
class VirtualTerminal {
	output = "";
	private onInput: ((data: string) => void) | undefined;
	readonly columns = 100;
	readonly rows = 30;
	readonly kittyProtocolActive = false;
	started = false;
	start(onInput: (data: string) => void, _onResize: () => void): void {
		this.started = true;
		this.onInput = onInput;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.output += data;
	}
	type(data: string): void {
		this.onInput?.(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory({ quietStartup: true }),
		resourceLoaderOptions: {
			extensionFactories: [{ name: "octopi", factory: octopiExtension }],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		},
	});
	const model = services.modelRuntime.getModel("octopi", "fake-model");
	const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel: "off" });
	return { ...created, services, diagnostics: [] };
};

const t0 = performance.now();
const runtime = await createAgentSessionRuntime(createRuntime, {
	cwd: cfg.cwd,
	agentDir: cfg.agentDir,
	sessionManager: SessionManager.create(cfg.cwd, cfg.sessionDir),
});
const terminal = new VirtualTerminal();
// `terminal` is typed as pi-tui's Terminal; pi-tui is not a direct dependency, so pass it structurally.
const mode = new InteractiveMode(runtime, { terminal: terminal as never });
// `run()` = init() + the endless editor loop (prompts are only dispatched from the loop).
void mode.run();
await waitFor(() => terminal.started);
const initMs = performance.now() - t0;

const settled = new Promise<void>((resolve) => {
	runtime.session.subscribe((event) => {
		if (event.type === "agent_settled") resolve();
	});
});
await new Promise((resolve) => setTimeout(resolve, 300));
for (const ch of "ping the tool") terminal.type(ch);
await new Promise((resolve) => setTimeout(resolve, 50));
terminal.type("\r");
const timeout = setTimeout(() => {
	process.stderr.write(`\nREPORT ${JSON.stringify({ error: "timeout", started: terminal.started, tail: terminal.output.slice(-4000).replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, "").replace(/ {3,}/g, " ") })}\n`);
	process.exit(2);
}, 15_000);
await settled;
clearTimeout(timeout);
await new Promise((resolve) => setTimeout(resolve, 100));
mode.stop();
const report = {
	initMs,
	model: `${runtime.session.model?.provider}/${runtime.session.model?.id}`,
	tools: runtime.session.getActiveToolNames(),
	gateSeen,
	sessionFile: runtime.session.sessionFile,
	outputBytes: terminal.output.length,
	outputHasPong: terminal.output.includes("pong"),
	outputHasPrompt: terminal.output.includes("ping the tool"),
};
await runtime.dispose();
process.stderr.write(`\nREPORT ${JSON.stringify(report)}\n`);
process.exit(0);

async function waitFor(check: () => boolean): Promise<void> {
	while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
}
