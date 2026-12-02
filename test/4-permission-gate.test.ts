/**
 * Assumption 4: a `tool_call` hook calling `ctx.ui.confirm()` surfaces as an
 * RPC `extension_ui_request` the host answers with `extension_ui_response`;
 * confirmed calls run, declined or cancelled calls are blocked before the
 * tool executes.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRIDGE_EXTENSION, type UiRequest, type UiResponder } from "../spike/rpc-harness.ts";
import { contentText } from "../spike/fake-llm.ts";
import { ofType, useSpikeEnv } from "./helpers.ts";

const env = useSpikeEnv();

const WRITE_CALL = { id: "call_write_1", name: "write", arguments: { path: "out.txt", content: "written by the agent" } };

async function runGatedWrite(answer: Record<string, unknown>) {
	env.llm.enqueue({ kind: "tool_calls", calls: [WRITE_CALL] }, { kind: "text", deltas: ["done"] });
	const asked: UiRequest[] = [];
	const onUiRequest: UiResponder = (req) => {
		asked.push(req);
		return req.method === "confirm" ? answer : undefined;
	};
	const pi = env.pi(["-e", BRIDGE_EXTENSION], { env: { OCTOPI_CONFIRM_TOOLS: "write,edit,bash" }, onUiRequest });
	await pi.promptAndSettle("write out.txt");
	return { pi, asked, records: pi.records };
}

describe("assumption 4: permission gate over extension_ui_request/response", () => {
	it("asks the host with a confirm request and runs the tool when confirmed", async () => {
		const { asked, records } = await runGatedWrite({ confirmed: true });

		expect(asked).toHaveLength(1);
		expect(asked[0]).toEqual({
			type: "extension_ui_request",
			id: expect.stringMatching(/^[0-9a-f-]{36}$/),
			method: "confirm",
			title: "Allow write?",
			message: JSON.stringify(WRITE_CALL.arguments),
		});
		expect(readFileSync(join(env.sandbox.workdir, "out.txt"), "utf8")).toBe("written by the agent");
		expect(ofType(records, "tool_execution_end")[0]).toMatchObject({ toolName: "write", isError: false, durationMs: expect.any(Number) });
	});

	it("blocks the tool before it runs when the host declines", async () => {
		const { asked, records } = await runGatedWrite({ confirmed: false });

		expect(asked).toHaveLength(1);
		expect(existsSync(join(env.sandbox.workdir, "out.txt"))).toBe(false);

		// Quirk: tool_execution_start is emitted before the tool_call hook runs, so a
		// blocked call still has a start event; its end has isError and no durationMs.
		const types = records.map((r) => r.type);
		expect(types.indexOf("tool_execution_start")).toBeLessThan(types.indexOf("extension_ui_request"));
		const end = ofType(records, "tool_execution_end")[0];
		expect(end).toEqual({
			type: "tool_execution_end",
			toolCallId: "call_write_1",
			toolName: "write",
			result: { content: [{ type: "text", text: "write was declined by the owner" }], details: {} },
			isError: true,
		});
		// The model is told why, as the tool result.
		const toolMsg = env.llm.requests[1]?.body.messages.at(-1);
		expect(toolMsg).toMatchObject({ role: "tool", tool_call_id: "call_write_1" });
		expect(contentText(toolMsg?.content)).toBe("write was declined by the owner");
	});

	it("treats a cancelled dialog as declined", async () => {
		const { records } = await runGatedWrite({ cancelled: true });
		expect(existsSync(join(env.sandbox.workdir, "out.txt"))).toBe(false);
		expect(ofType(records, "tool_execution_end")[0]).toMatchObject({ toolName: "write", isError: true });
	});

	it("does not prompt for tools outside the gate", async () => {
		env.llm.enqueue({ kind: "tool_calls", calls: [{ id: "call_ls", name: "read", arguments: { path: "." } }] }, { kind: "text", deltas: ["ok"] });
		const asked: UiRequest[] = [];
		const pi = env.pi(["-e", BRIDGE_EXTENSION], {
			env: { OCTOPI_CONFIRM_TOOLS: "write" },
			onUiRequest: (req) => {
				asked.push(req);
				return undefined;
			},
		});
		await pi.promptAndSettle("look around");
		expect(asked).toEqual([]);
	});
});
