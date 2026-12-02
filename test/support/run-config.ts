import type { RunConfigV1 } from "../../src/protocol/run-config.ts";

/** A complete, valid `RunConfigV1` (fresh object per call). */
export function validConfig(): RunConfigV1 {
	return {
		v: 1,
		runId: "run-1",
		purpose: "turn",
		cwd: "/work/repo",
		prompt: { text: "fix the bug", context: "ctx", attachments: [{ path: "/work/repo/shot.png", mime: "image/png" }] },
		instructions: "You are a careful engineer.",
		skills: [
			{ name: "tdd", description: "Test first", body: "# TDD", files: [{ path: "references/a.md", content: "x", encoding: "utf8" }] },
		],
		model: {
			provider: "polvo",
			id: "claude-sonnet",
			api: "anthropic-messages",
			baseUrl: "http://127.0.0.1:9000",
			auth: { kind: "run-token" },
			headers: { "x-polvo-run-token": "${token}" },
			contextWindow: 200_000,
			maxTokens: 16_384,
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			input: ["text", "image"],
			reasoning: true,
			thinking: "low",
			compat: { supportsDeveloperRole: false },
		},
		session: { dir: "/state/octopi/sessions", conversationId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", fork: false },
		policy: {
			permission: "edit",
			profile: "standard",
			network: true,
			autonomy: false,
			roots: [
				{ path: "/work/repo", access: "rw" },
				{ path: "/run/skills", access: "ro" },
			],
			protectedPaths: ["/run", "/state"],
		},
		tools: { url: "http://127.0.0.1:9001/mcp", toolNames: ["delegate"] },
		limits: { timeoutMs: 600_000, idleTimeoutMs: 120_000, maxTurns: 50, maxCostMicrousd: 5_000_000, killGraceMs: 5_000 },
		priorCostMicrousd: 0,
		hardBudget: false,
		packs: [],
		computer: null,
	};
}
