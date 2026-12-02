import { describe, expect, it } from "vitest";
import { encodeFrame, FrameError, JsonlDecoder, MAX_FRAME_BYTES } from "../../src/protocol/codec.ts";

const values = (results: ReturnType<JsonlDecoder["push"]>) => results.map((r) => (r.ok ? r.value : r.error.code));

describe("encodeFrame", () => {
	it("writes one JSON value terminated by a single LF", () => {
		expect(encodeFrame({ type: "turn", n: 1 })).toBe('{"type":"turn","n":1}\n');
	});

	it("escapes U+2028/U+2029 so no JS line splitter can break the frame", () => {
		const line = encodeFrame({ text: "a\u2028b\u2029c" });
		expect(line).not.toMatch(/[\u2028\u2029]/);
		expect(line).toBe('{"text":"a\\u2028b\\u2029c"}\n');
		expect(JSON.parse(line)).toEqual({ text: "a\u2028b\u2029c" });
	});

	it("escapes embedded newlines (JSON does) so a frame is exactly one line", () => {
		const line = encodeFrame({ text: "x\ny\r\n" });
		expect(line.indexOf("\n")).toBe(line.length - 1);
	});

	it("rejects frames over the byte cap (counted in UTF-8 bytes, not chars)", () => {
		expect(() => encodeFrame({ t: "é".repeat(10) }, 20)).toThrow(FrameError);
		expect(() => encodeFrame({ t: "e".repeat(10) }, 20)).not.toThrow();
		try {
			encodeFrame({ t: "x".repeat(64) }, 16);
		} catch (err) {
			expect((err as FrameError).code).toBe("oversize");
		}
	});

	it("rejects values JSON cannot represent as a frame", () => {
		expect(() => encodeFrame(undefined)).toThrow(FrameError);
	});

	it("has an 8 MiB default cap", () => {
		expect(MAX_FRAME_BYTES).toBe(8 * 1024 * 1024);
	});
});

describe("JsonlDecoder", () => {
	it("splits on LF only, across arbitrary chunk boundaries", () => {
		const d = new JsonlDecoder();
		expect(values(d.push('{"a":1}\n{"b"'))).toEqual([{ a: 1 }]);
		expect(values(d.push(':2}\n{"c":3}\n'))).toEqual([{ b: 2 }, { c: 3 }]);
		expect(d.end()).toEqual([]);
	});

	it("does not treat U+2028/U+2029 (raw or escaped) as line breaks", () => {
		const d = new JsonlDecoder();
		expect(values(d.push('{"t":"a\u2028b\u2029c"}\n{"t":"\\u2028"}\n'))).toEqual([{ t: "a\u2028b\u2029c" }, { t: "\u2028" }]);
	});

	it("does not treat a lone CR as a line break", () => {
		const d = new JsonlDecoder();
		expect(values(d.push('{"a":1}\r{"b":2}\n'))).toEqual(["invalid_json"]);
	});

	it("tolerates a CRLF terminator (CR is JSON whitespace) and skips blank lines", () => {
		const d = new JsonlDecoder();
		expect(values(d.push('{"a":1}\r\n\n\n{"b":2}\n'))).toEqual([{ a: 1 }, { b: 2 }]);
	});

	it("reassembles multi-byte UTF-8 split across Buffer chunks", () => {
		const bytes = Buffer.from('{"t":"🐙 polvo"}\n', "utf8");
		const d = new JsonlDecoder();
		const out = [...d.push(bytes.subarray(0, 8)), ...d.push(bytes.subarray(8))];
		expect(values(out)).toEqual([{ t: "🐙 polvo" }]);
	});

	it("reports invalid UTF-8 and invalid JSON per line and keeps going", () => {
		const d = new JsonlDecoder();
		const out = d.push(Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from('nope\n{"ok":true}\n')]));
		expect(values(out)).toEqual(["invalid_utf8", "invalid_json", { ok: true }]);
	});

	it("rejects an oversize line once, discards it, and resynchronises at the next LF", () => {
		const d = new JsonlDecoder({ maxBytes: 16 });
		expect(values(d.push(`{"t":"${"x".repeat(20)}`))).toEqual(["oversize"]);
		expect(values(d.push("x".repeat(100)))).toEqual([]);
		expect(values(d.push('"}\n{"a":1}\n'))).toEqual([{ a: 1 }]);
	});

	it("rejects an oversize line that arrives complete in one chunk", () => {
		const d = new JsonlDecoder({ maxBytes: 8 });
		expect(values(d.push('{"t":"long"}\n{"a":1}\n'))).toEqual(["oversize", { a: 1 }]);
	});

	it("accepts a line of exactly maxBytes", () => {
		const d = new JsonlDecoder({ maxBytes: 7 });
		expect(values(d.push('{"a":1}\n'))).toEqual([{ a: 1 }]);
	});

	it("reports an unterminated final line at end of input", () => {
		const d = new JsonlDecoder();
		expect(values(d.push('{"a":1}\n{"b":2}'))).toEqual([{ a: 1 }]);
		expect(values(d.end())).toEqual(["unterminated"]);
		expect(d.end()).toEqual([]);
	});

	it("round-trips encodeFrame output", () => {
		const frames = [{ type: "text", text: "a\u2028\nb", delta: true }, { type: "turn", n: 2 }];
		const d = new JsonlDecoder();
		expect(values(d.push(frames.map((f) => encodeFrame(f)).join("")))).toEqual(frames);
	});
});
