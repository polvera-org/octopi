/**
 * Path resolution and containment for the gate (architecture §3.3).
 *
 * `resolveToolPath` mirrors how pi's built-in tools turn a model-supplied path
 * into an absolute one (unicode spaces, leading `@`, `~`, `file://`, cwd), so the
 * gate checks the file the tool will actually touch. `realPath` then follows
 * every symlink (including dangling ones and symlinked parents of files that do
 * not exist yet), so neither `..` nor a symlink can escape a root.
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const MAX_SYMLINK_HOPS = 40;

/**
 * Absolute, lexically normalised path as pi's tools resolve it, or `null` for a
 * `file://` URL that names no local file (remote host, encoded `/`, unparseable):
 * callers must treat that as unresolvable.
 */
export function resolveToolPath(input: string, cwd: string, home: string = homedir()): string | null {
	let p = input.replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = home;
	else if (p.startsWith("~/")) p = join(home, p.slice(2));
	else if (p.startsWith("file://")) {
		try {
			p = fileURLToPath(p);
		} catch {
			return null;
		}
	}
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/**
 * The file pi's `read` would open: the resolved path, or the first existing
 * look-alike variant it falls back to (macOS screenshot names, NFD, curly quote).
 */
export function resolveReadToolPath(input: string, cwd: string, home?: string): string | null {
	const resolved = resolveToolPath(input, cwd, home);
	if (resolved === null || existsSync(resolved)) return resolved;
	const amPm = resolved.replace(/ (AM|PM)\./gi, "\u202F$1.");
	const nfd = resolved.normalize("NFD");
	const curly = (s: string) => s.replace(/'/g, "\u2019");
	for (const variant of [amPm, nfd, curly(resolved), curly(nfd)]) {
		if (variant !== resolved && existsSync(variant)) return variant;
	}
	return resolved;
}

/**
 * Fully symlink-resolved form of an absolute path, whether or not it exists.
 * Returns `null` when it cannot be resolved (symlink loop, permission error):
 * callers must treat that as "outside every root", and must never let a write
 * through to it (it cannot be proven disjoint from a protected path).
 * Only symlink dereferences count toward `MAX_SYMLINK_HOPS`; walking up through
 * missing parents does not, so a deep new path still resolves.
 */
export function realPath(path: string): string | null {
	return realPathAt(resolve(path), 0);
}

function realPathAt(path: string, hops: number): string | null {
	if (hops > MAX_SYMLINK_HOPS) return null;
	try {
		return realpathSync.native(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
	}
	const parent = dirname(path);
	if (parent === path) return path;
	try {
		if (lstatSync(path).isSymbolicLink()) {
			// Dangling symlink: a write would create its target, so follow it.
			return realPathAt(resolve(parent, readlinkSync(path)), hops + 1);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
	}
	const realParent = realPathAt(parent, hops);
	return realParent === null ? null : join(realParent, basename(path));
}

/** True when `path` is `root` or lies under it (both already real paths). */
export function isWithin(root: string, path: string): boolean {
	if (path === root) return true;
	const rel = relative(root, path);
	return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

export interface Root {
	path: string;
	access: "rw" | "ro";
}

/** Realpath-normalises roots once at gate start. Unresolvable roots are dropped (they grant nothing). */
export function normalizeRoots(roots: readonly Root[]): Root[] {
	return roots.flatMap((r) => {
		const real = realPath(r.path);
		return real === null ? [] : [{ path: real, access: r.access }];
	});
}

export function normalizePaths(paths: readonly string[]): string[] {
	return paths.flatMap((p) => {
		const real = realPath(p);
		return real === null ? [] : [real];
	});
}

/**
 * The most specific root containing `real`, or undefined. Most specific wins so
 * an `ro` root nested in an `rw` one (e.g. `<runDir>/skills`) stays read-only.
 */
export function rootFor(roots: readonly Root[], real: string): Root | undefined {
	let best: Root | undefined;
	for (const r of roots) {
		if (isWithin(r.path, real) && (best === undefined || r.path.length > best.path.length)) best = r;
	}
	return best;
}
