/**
 * Assumption 1: `pi --mode rpc` gives us a complete run lifecycle over JSONL:
 * prompt acceptance, streaming text deltas, tool execution, turns, usage/cost,
 * `get_session_stats.contextUsage`, and `abort` cancellation.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assistantEvents, assistantMessages, ofType, useSpikeEnv } from "./helpers.ts";

const env = useSpikeEnv();

describe("assumption 1: RPC lifecycle and events", () => {
	it("streams a tool turn then a text turn, with usage, cost and context stats", async () => {
		writeFileSync(join(env.sandbox.workdir, "notes.txt"), "octopus facts\n");
		env.llm.enqueue(
			{
				kind: "tool_calls",
				calls: [{ id: "call_read_1", name: "read", arguments: { path: "notes.txt" } }],
				usage: { promptTokens: 1000, completionTokens: 20 },
			},
			{ kind: "text", deltas: ["Octo", "pus ", "facts."], usage: { promptTokens: 1100, completionTokens: 30, cachedTokens: 1000 } },
		);
		const pi = env.pi();

		const accepted = await pi.send({ type: "prompt", message: "Read notes.txt" });
		expect(accepted).toMatchObject({ type: "response", command: "prompt", success: true, data: { disposition: "started" } });
		await pi.waitFor((r) => r.type === "agent_settled");
		const records = pi.records;

		// Lifecycle frame: one agent run, two turns, settled without abort.
		const lifecycle = records
			.map((r) => r.type)
			.filter((t) => ["agent_start", "turn_start", "turn_end", "agent_end", "agent_settled"].includes(t));
		expect(lifecycle).toEqual(["agent_start", "turn_start", "turn_end", "turn_start", "turn_end", "agent_end", "agent_settled"]);
		expect(ofType(records, "agent_settled")[0]).toEqual({ type: "agent_settled", aborted: false });

		// Tool call streamed as toolcall_start/delta/end with reassembled arguments.
		const events = assistantEvents(records);
		expect(events.find((e) => e.type === "toolcall_start")).toMatchObject({ id: "call_read_1", toolName: "read" });
		expect(events.filter((e) => e.type === "toolcall_delta").length).toBeGreaterThanOrEqual(2);
		expect(events.find((e) => e.type === "toolcall_end")?.toolCall).toEqual({
			type: "toolCall",
			id: "call_read_1",
			name: "read",
			arguments: { path: "notes.txt" },
		});

		// Tool execution lifecycle carries the real tool output.
		const start = ofType(records, "tool_execution_start")[0];
		const end = ofType(records, "tool_execution_end")[0];
		expect(start).toMatchObject({ toolCallId: "call_read_1", toolName: "read", args: { path: "notes.txt" } });
		expect(end).toMatchObject({ toolCallId: "call_read_1", toolName: "read", isError: false });
		expect(JSON.stringify(end?.result)).toContain("octopus facts");
		expect(typeof end?.durationMs).toBe("number");

		// Text arrives delta-only; text_end carries the authoritative block.
		const deltas = events.filter((e) => e.type === "text_delta").map((e) => e.delta);
		expect(deltas).toEqual(["Octo", "pus ", "facts."]);
		expect(events.find((e) => e.type === "text_end")?.content).toBe("Octopus facts.");

		// Usage: cached_tokens is reported as cacheRead and subtracted from input.
		const [toolTurn, textTurn] = assistantMessages(records);
		expect(toolTurn).toMatchObject({ stopReason: "toolUse", usage: { input: 1000, output: 20, cacheRead: 0, totalTokens: 1020 } });
		expect(textTurn).toMatchObject({ stopReason: "stop", usage: { input: 100, output: 30, cacheRead: 1000, totalTokens: 1130 } });
		// Cost comes from the models.json price table ($/M tokens: input 3, output 15, cacheRead 0.3).
		expect(toolTurn?.usage?.cost.total).toBeCloseTo((1000 * 3 + 20 * 15) / 1e6, 12);
		expect(textTurn?.usage?.cost.total).toBeCloseTo((100 * 3 + 30 * 15 + 1000 * 0.3) / 1e6, 12);

		const stats = await pi.send({ type: "get_session_stats" });
		expect(stats.success).toBe(true);
		expect(stats.data).toMatchObject({
			userMessages: 1,
			assistantMessages: 2,
			toolCalls: 1,
			toolResults: 1,
			tokens: { input: 1100, output: 50, cacheRead: 1000, cacheWrite: 0, total: 2150 },
			// contextUsage = the latest assistant response's total, against the model's window.
			contextUsage: { tokens: 1130, contextWindow: 200_000, percent: (1130 / 200_000) * 100 },
		});
		expect((stats.data as { cost: number }).cost).toBeCloseTo((1000 * 3 + 20 * 15 + 100 * 3 + 30 * 15 + 1000 * 0.3) / 1e6, 12);
	});

	it("aborts a streaming turn: provider request cancelled, run settles aborted", async () => {
		env.llm.enqueue({ kind: "hang", deltas: ["partial "] });
		const pi = env.pi();

		await pi.send({ type: "prompt", message: "long task" });
		await pi.waitFor((r) => r.type === "message_update" && assistantEvents([r])[0]?.type === "text_delta");
		const abort = await pi.send({ type: "abort" });
		expect(abort).toMatchObject({ command: "abort", success: true });

		// Quirk: the abort response is only sent after the run has settled.
		const settledAt = pi.records.findIndex((r) => r.type === "agent_settled");
		const abortAt = pi.records.findIndex((r) => r.type === "response" && r.command === "abort");
		expect(settledAt).toBeGreaterThan(-1);
		expect(abortAt).toBeGreaterThan(settledAt);
		expect(pi.records[settledAt]).toEqual({ type: "agent_settled", aborted: true });

		const [aborted] = assistantMessages(pi.records);
		expect(aborted).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		expect(aborted?.content).toEqual([{ type: "text", text: "partial " }]);
		// Quirk: no usage for an aborted stream (the provider never sent its usage chunk).
		expect(aborted?.usage?.totalTokens).toBe(0);

		await expect.poll(() => env.llm.requests[0]?.clientAborted).toBe(true);

		// The session stays usable; the aborted partial reply is not replayed to the model.
		env.llm.enqueue({ kind: "text", deltas: ["second"] });
		await pi.promptAndSettle("next");
		expect(env.llm.requests[1]?.body.messages.map((m) => m.role)).toEqual(["system", "user", "user"]);
	});
});
