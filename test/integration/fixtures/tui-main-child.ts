/**
 * P12 probe child: calls pi's own CLI entry `main(argv, { extensionFactories })`
 * in this process (no second CLI process) with a custom `--agent-dir` and an
 * inline octopi extension. The test runs it in `--mode json -p` so it ends;
 * the same call without `-p`/`--mode` on a TTY starts the full interactive TUI.
 *
 * argv[2]: JSON `{ agentDir, baseUrl, token, prompt }`.
 */
import { type ExtensionAPI, main } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface ChildConfig {
	agentDir: string;
	baseUrl: string;
	token: string;
	prompt: string;
}

const cfg = JSON.parse(process.argv[2] ?? "{}") as ChildConfig;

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
			return { content: [{ type: "text", text: "pong" }], details: { origin: "octopi" } };
		},
	});
	pi.on("tool_call", async (event) => {
		process.stderr.write(`GATE ${event.toolName}\n`);
		return undefined;
	});
}

await main(
	["--agent-dir", cfg.agentDir, "--offline", "--model", "octopi/fake-model", "--mode", "json", "-p", cfg.prompt],
	{ extensionFactories: [{ name: "octopi", factory: octopiExtension }] },
);
