/**
 * Sessions (architecture §3.6).
 *
 * - Layout: `session.dir` is one flat directory of pi files named
 *   `<timestamp>_<id>.jsonl`. `conversationId` (the pi session id) resolves by
 *   exact `_<id>.jsonl` suffix; zero or several matches is a `SessionError`
 *   (exit 5).
 * - Resume opens that file by path (`SessionManager.open`), never by
 *   `--session-id` semantics (cwd-scoped, silently forks, G5).
 * - Fork copies it into a new file (`SessionManager.forkFrom`, G6); the
 *   original stays byte-identical and the new id is announced.
 * - `session.dir === null` or `purpose: "summary"`: in memory, nothing on disk.
 * - One run per session: an advisory `<file>.lock` (O_EXCL, holder pid inside;
 *   a lock whose holder is gone is taken over).
 */
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { RunConfigV1 } from "../protocol/run-config.ts";
import type { Redactor } from "./redact.ts";

/** pi session ids are UUIDs (v7). The run-config schema checks the same shape. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The session cannot be resolved, opened or locked. The runtime exits 5. */
export class SessionError extends Error {
	override readonly name = "SessionError";
}

export type SessionManagerStatic = Pick<typeof SessionManager, "create" | "open" | "forkFrom" | "inMemory">;

export interface OpenedSession {
	manager: SessionManager;
	/** Header `cwd` of a resumed session when it differs from the run's cwd. */
	cwdChangedFrom?: string;
	/** Releases the lock (idempotent). */
	release(): void;
}

/** The single session file of `conversationId` in `dir`. */
export function resolveSessionFile(dir: string, conversationId: string): string {
	if (!CONVERSATION_ID.test(conversationId)) throw new SessionError(`conversation id ${JSON.stringify(conversationId)} is not a session id`);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (err) {
		throw new SessionError(`cannot read the session dir: ${(err as Error).message}`);
	}
	const suffix = `_${conversationId}.jsonl`;
	const matches = names.filter((n) => n.endsWith(suffix) && n.length > suffix.length);
	if (matches.length === 0) throw new SessionError(`no session file for conversation ${conversationId}`);
	if (matches.length > 1) throw new SessionError(`${matches.length} session files match conversation ${conversationId}`);
	return join(dir, matches[0]!);
}

export function openSession(SM: SessionManagerStatic, cfg: Pick<RunConfigV1, "cwd" | "purpose" | "session">): OpenedSession {
	const { dir, conversationId, fork } = cfg.session;
	if (dir === null || cfg.purpose === "summary") return { manager: SM.inMemory(cfg.cwd), release: () => {} };
	if (conversationId === null) {
		try {
			mkdirSync(dir, { recursive: true });
			return { manager: SM.create(cfg.cwd, dir), release: () => {} };
		} catch (err) {
			throw new SessionError(`cannot create a session in the session dir: ${(err as Error).message}`);
		}
	}

	const file = resolveSessionFile(dir, conversationId);
	const lock = acquireLock(`${file}.lock`);
	try {
		if (fork) {
			const manager = guard(() => SM.forkFrom(file, cfg.cwd, dir), "fork");
			lock.release(); // the source is only read while forking
			return { manager, release: () => {} };
		}
		const manager = guard(() => SM.open(file, dir, cfg.cwd), "open");
		const header = manager.getHeader();
		if (header?.id !== conversationId) throw new SessionError(`session file for ${conversationId} is corrupt (header id ${JSON.stringify(header?.id)})`);
		const original = headerCwd(file);
		return { manager, ...(original !== undefined && original !== cfg.cwd ? { cwdChangedFrom: original } : {}), release: lock.release };
	} catch (err) {
		lock.release();
		throw err;
	}
}

/**
 * Invariant 2 on disk: pi persists what the model wrote (text, tool-call
 * arguments) verbatim, so a model that echoes a run secret would leave it in
 * the session file. This rewrites the file with every registered secret
 * `[redacted]` (temp file + rename, same mode). A file without secrets is not
 * touched at all, so its bytes (and any cached prefix) stay as they were.
 * Returns whether the file was rewritten.
 */
export function redactSessionFile(file: string, redactor: Redactor): boolean {
	if (!redactor.active) return false;
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
	const lines = text.split("\n");
	let changed = false;
	const out = lines.map((line) => {
		const safe = redactor.jsonLine(line);
		if (safe !== line) changed = true;
		return safe;
	});
	if (!changed) return false;
	const tmp = `${file}.${process.pid}.redact`;
	writeFileSync(tmp, out.join("\n"), { mode: statSync(file).mode & 0o777 });
	renameSync(tmp, file);
	return true;
}

function guard<T>(fn: () => T, what: string): T {
	try {
		return fn();
	} catch (err) {
		throw new SessionError(`cannot ${what} the session: ${(err as Error).message}`);
	}
}

/** `cwd` from the file's header line (pi's `open` reports the override instead). */
function headerCwd(file: string): string | undefined {
	try {
		const first = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
		const header = JSON.parse(first) as { cwd?: unknown };
		return typeof header.cwd === "string" ? header.cwd : undefined;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Advisory lock
// ---------------------------------------------------------------------------

export interface SessionLock {
	path: string;
	release(): void;
}

/** Takes `<file>.lock` or throws `SessionError` when a live process holds it. */
export function acquireLock(path: string): SessionLock {
	for (let attempt = 0; attempt < 2; attempt++) {
		let fd: number;
		try {
			fd = openSync(path, "wx", 0o600);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new SessionError(`cannot lock the session: ${(err as Error).message}`);
			const holder = lockHolder(path);
			if (holder !== undefined && isAlive(holder)) throw new SessionError(`the session is in use by another run (pid ${holder})`);
			// No pid yet may be a run between creating the lock and writing its pid: only old ones are stale.
			if (holder === undefined && lockAgeMs(path) < FRESH_LOCK_MS) throw new SessionError("the session is in use by another run");
			try {
				unlinkSync(path); // stale: its holder is gone
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new SessionError(`cannot clear a stale session lock: ${(e as Error).message}`);
			}
			continue;
		}
		writeSync(fd, `${process.pid}\n`);
		closeSync(fd);
		let held = true;
		const release = () => {
			if (!held) return;
			held = false;
			process.off("exit", release);
			try {
				unlinkSync(path);
			} catch {
				// already gone
			}
		};
		process.on("exit", release);
		return { path, release };
	}
	throw new SessionError("the session lock is contended");
}

const FRESH_LOCK_MS = 2_000;

function lockAgeMs(path: string): number {
	try {
		return Date.now() - statSync(path).mtimeMs;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

function lockHolder(path: string): number | undefined {
	try {
		const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

function isAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}
