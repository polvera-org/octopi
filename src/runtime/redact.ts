/**
 * Exact-secret redaction (architecture §3.1, invariant 2).
 *
 * The run's tokens are registered once (from the `init` frame) and every
 * outbound frame and stderr line passes through `value`/`text`, which replace
 * each occurrence with `[redacted]`. Streamed text is handled by
 * `TextStreamRedactor`: a secret split across two deltas is still caught,
 * because the tail that could start a secret is held back until the next
 * chunk (or the end of the stream) decides.
 */

export const REDACTED = "[redacted]";

export class Redactor {
	/** Longest first, so a secret that contains another is replaced whole. */
	private secrets: string[] = [];

	/** Registers a secret. Empty and missing values are ignored. */
	register(secret: string | null | undefined): void {
		if (!secret || this.secrets.includes(secret)) return;
		this.secrets = [...this.secrets, secret].sort((a, b) => b.length - a.length);
	}

	get active(): boolean {
		return this.secrets.length > 0;
	}

	/** Length of the longest registered secret (0 when none). */
	get maxSecretLength(): number {
		return this.secrets[0]?.length ?? 0;
	}

	text(s: string): string {
		let out = s;
		for (const secret of this.secrets) if (out.includes(secret)) out = out.replaceAll(secret, REDACTED);
		return out;
	}

	/** Deep copy of `v` with every string (values and keys) redacted. Non-plain objects are returned as-is. */
	value<T>(v: T): T {
		if (!this.active) return v;
		return this.walk(v) as T;
	}

	/**
	 * Redacts one line of JSON as `JSON.stringify` wrote it (a session JSONL entry), so a
	 * secret that JSON escapes is still found. Returns `line` itself when it holds no secret.
	 * A line that does not parse (torn by a crash) is redacted as text.
	 */
	jsonLine(line: string): string {
		const escaped = this.secrets.map(jsonEscaped);
		if (!escaped.some((s) => line.includes(s))) return line;
		try {
			return JSON.stringify(this.walk(JSON.parse(line)));
		} catch {
			let out = line;
			for (const s of escaped) out = out.replaceAll(s, REDACTED);
			return out;
		}
	}

	/** Length of the longest suffix of `s` that is a proper prefix of some secret (0 when none). */
	partialSuffixLength(s: string): number {
		let best = 0;
		for (const secret of this.secrets) {
			const max = Math.min(secret.length - 1, s.length);
			for (let n = max; n > best; n--) {
				if (s.endsWith(secret.slice(0, n))) {
					best = n;
					break;
				}
			}
		}
		return best;
	}

	private walk(v: unknown): unknown {
		if (typeof v === "string") return this.text(v);
		if (Array.isArray(v)) return v.map((item) => this.walk(item));
		if (typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
			return Object.fromEntries(Object.entries(v).map(([k, item]) => [this.text(k), this.walk(item)]));
		}
		return v;
	}
}

/** `secret` as it appears inside a JSON string literal. */
function jsonEscaped(secret: string): string {
	return JSON.stringify(secret).slice(1, -1);
}

/**
 * Redacts a stream of text chunks (one assistant message's deltas). `push`
 * returns what is safe to emit now; `flush` returns the held-back tail.
 */
export class TextStreamRedactor {
	private held = "";
	private readonly redactor: Redactor;

	constructor(redactor: Redactor) {
		this.redactor = redactor;
	}

	push(chunk: string): string {
		const text = this.redactor.text(this.held + chunk);
		const keep = this.redactor.partialSuffixLength(text);
		this.held = text.slice(text.length - keep);
		return text.slice(0, text.length - keep);
	}

	flush(): string {
		const rest = this.held;
		this.held = "";
		return rest;
	}
}
