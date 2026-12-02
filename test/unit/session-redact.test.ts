import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Redactor } from "../../src/runtime/redact.ts";
import { redactSessionFile } from "../../src/runtime/session.ts";

let dir: string;
let file: string;
const SECRET = "tok-0123456789abcdef";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "octopi-redact-"));
	file = join(dir, "2026-01-01T00-00-00-000Z_s.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const redactor = (...secrets: string[]) => {
	const r = new Redactor();
	for (const s of secrets) r.register(s);
	return r;
};
const jsonl = (...entries: unknown[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");

describe("redactSessionFile", () => {
	it("replaces a secret in any entry field and leaves other lines byte-identical", () => {
		const header = { type: "session", version: 3, id: "s", cwd: "/w" };
		const echoed = { type: "message", message: { role: "assistant", content: [{ type: "text", text: `key=${SECRET} end` }] } };
		const args = { type: "message", message: { role: "assistant", content: [{ type: "toolCall", arguments: { command: `echo ${SECRET}` } }] } };
		writeFileSync(file, jsonl(header, echoed, args), { mode: 0o600 });

		expect(redactSessionFile(file, redactor(SECRET))).toBe(true);
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain(SECRET);
		const lines = text.split("\n");
		expect(lines[0]).toBe(JSON.stringify(header));
		expect(JSON.parse(lines[1]!).message.content[0].text).toBe("key=[redacted] end");
		expect(JSON.parse(lines[2]!).message.content[0].arguments.command).toBe("echo [redacted]");
		expect(text.endsWith("\n")).toBe(true);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it("catches a secret that JSON escapes on disk", () => {
		const secret = 'a"b\\c-secret';
		writeFileSync(file, jsonl({ type: "message", text: `x${secret}y` }));
		expect(redactSessionFile(file, redactor(secret))).toBe(true);
		expect(JSON.parse(readFileSync(file, "utf8")).text).toBe("x[redacted]y");
	});

	it("does not touch a file without secrets (same bytes, same inode)", () => {
		const body = jsonl({ type: "session", id: "s" }, { type: "message", text: "nothing here" });
		writeFileSync(file, body);
		const before = statSync(file);
		expect(redactSessionFile(file, redactor(SECRET))).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(body);
		expect(statSync(file).ino).toBe(before.ino);
		expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
	});

	it("is a no-op without registered secrets or without a file", () => {
		writeFileSync(file, jsonl({ text: SECRET }));
		expect(redactSessionFile(file, redactor())).toBe(false);
		expect(readFileSync(file, "utf8")).toContain(SECRET);
		expect(redactSessionFile(join(dir, "missing.jsonl"), redactor(SECRET))).toBe(false);
	});

	it("redacts a torn last line (crash mid-write) as text", () => {
		writeFileSync(file, `${JSON.stringify({ ok: 1 })}\n{"type":"message","text":"${SECRET}`);
		expect(redactSessionFile(file, redactor(SECRET))).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify({ ok: 1 })}\n{"type":"message","text":"[redacted]`);
	});
});
