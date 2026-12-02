/**
 * `install.sh` end to end: installs a snapshot of this working tree (as a
 * local repository on `main`) into a scratch OCTOPI_HOME/OCTOPI_BIN_DIR, then
 * runs the linked `octopi`. Dependencies come from the local pnpm store, so
 * no network is needed.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const INSTALLER = join(ROOT, "install.sh");

let base: string;
let repo: string;
let home: string;
let storeDir: string;

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=octopi-test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

beforeAll(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "octopi-install-")));
	repo = join(base, "repo");
	home = join(base, "home");
	mkdirSync(home);
	// A committed snapshot of the working tree (tracked and new files, minus ignored ones).
	const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
	for (const f of files) {
		if (!existsSync(join(ROOT, f))) continue; // deleted but not yet staged
		mkdirSync(dirname(join(repo, f)), { recursive: true });
		cpSync(join(ROOT, f), join(repo, f));
	}
	git(repo, "init", "-q", "-b", "main");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "snapshot");
	storeDir = execFileSync("pnpm", ["store", "path"], { cwd: ROOT, encoding: "utf8" }).trim();
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

interface Done {
	code: number | null;
	stdout: string;
	stderr: string;
}

function run(cmd: string, args: string[], env: Record<string, string>): Promise<Done> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
		child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function installerEnv(over: Record<string, string> = {}): Record<string, string> {
	return {
		HOME: home,
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		TMPDIR: tmpdir(),
		OCTOPI_REPO: repo,
		OCTOPI_HOME: join(home, ".octopi"),
		OCTOPI_BIN_DIR: join(home, "bin"),
		npm_config_store_dir: storeDir,
		...over,
	};
}

describe("install.sh", () => {
	it("is executable and strict", () => {
		expect(lstatSync(INSTALLER).mode & 0o111).not.toBe(0);
		expect(readFileSync(INSTALLER, "utf8")).toMatch(/^#!\/usr\/bin\/env bash\n[\s\S]*^set -euo pipefail$/m);
	});

	it("installs from a local repository, links octopi, and the linked command works", async () => {
		const r = await run("bash", [INSTALLER], installerEnv());
		expect(r.code, r.stdout + r.stderr).toBe(0);
		const link = join(home, "bin", "octopi");
		expect(readlinkSync(link)).toBe(join(home, ".octopi", "app", "dist", "cli.js"));
		expect(r.stdout).toContain(`${join(home, "bin")} is not on your PATH`);
		expect(r.stdout).toContain(`export PATH="${join(home, "bin")}:$PATH"`);
		expect(r.stdout).toContain('octopi exec "summarize this repo"');
		expect(readFileSync(join(home, ".octopi", "app", ".octopi-source"), "utf8")).toBe(`${repo} ${git(repo, "rev-parse", "HEAD")}\n`);

		const env = { HOME: home, PATH: process.env.PATH ?? "" };
		const version = await run(link, ["--version"], env);
		expect(version.code).toBe(0);
		expect(version.stdout).toBe(`${JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version}\n`);
		const probe = await run(link, ["probe", "--json"], env);
		expect(probe.code, probe.stderr).toBe(0);
		expect(JSON.parse(probe.stdout)).toMatchObject({ protocol: 1, pi: expect.any(String), node: process.versions.node });
		const help = await run(link, ["exec", "--help"], env);
		expect(help.stdout).toContain("usage: octopi exec");
	}, 240_000);

	it("re-running updates in place, and says nothing about PATH when the bin dir is on it", async () => {
		writeFileSync(join(repo, "UPDATED.md"), "new\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "update");
		const env = installerEnv();
		const r = await run("bash", [INSTALLER], { ...env, PATH: `${env.OCTOPI_BIN_DIR}:${env.PATH}` });
		expect(r.code, r.stdout + r.stderr).toBe(0);
		expect(existsSync(join(home, ".octopi", "app", "UPDATED.md"))).toBe(true);
		expect(r.stdout).not.toContain("is not on your PATH");
	}, 240_000);

	it("refuses an unknown ref", async () => {
		const r = await run("bash", [INSTALLER], installerEnv({ OCTOPI_REF: "no-such-ref", OCTOPI_HOME: join(base, "other-home") }));
		expect(r.code).toBe(1);
		expect(r.stderr).toContain("no-such-ref is not a commit in");
	});

	// Vero review: a global pnpm older than 9 cannot read the v9 lockfile, so it must not be preferred.
	it.each([
		["8.15.9", "older than 9"],
		["not-a-version", "unknown version"],
	])("skips a global pnpm reporting %s and falls back to Corepack or npx", async (version, why) => {
		const bin = mkdtempSync(join(base, "old-pnpm-"));
		const calls = join(bin, "calls.txt");
		writeFileSync(join(bin, "pnpm"), `#!/bin/sh\necho "$*" >> '${calls}'\n[ "$1" = --version ] && echo '${version}' && exit 0\nexit 1\n`);
		chmodSync(join(bin, "pnpm"), 0o755);
		// A bad ref stops the installer right after it has chosen its pnpm.
		const r = await run("bash", [INSTALLER], installerEnv({ PATH: `${bin}:${process.env.PATH ?? ""}`, OCTOPI_REF: "no-such-ref", OCTOPI_HOME: join(base, "pnpm-home") }));
		expect(r.code).toBe(1);
		expect(r.stderr).toContain("no-such-ref is not a commit in");
		expect(r.stdout).toMatch(new RegExp(`pnpm on PATH \\(${why}\\) cannot read this lockfile; using (corepack pnpm|npx --yes pnpm@10\\.30\\.3)`));
		expect(readFileSync(calls, "utf8")).toBe("--version\n");
	});

	it("prefers a global pnpm 9 or newer", async () => {
		const bin = mkdtempSync(join(base, "new-pnpm-"));
		writeFileSync(join(bin, "pnpm"), "#!/bin/sh\n[ \"$1\" = --version ] && echo 9.0.0 && exit 0\nexit 1\n");
		chmodSync(join(bin, "pnpm"), 0o755);
		const r = await run("bash", [INSTALLER], installerEnv({ PATH: `${bin}:${process.env.PATH ?? ""}`, OCTOPI_REF: "no-such-ref", OCTOPI_HOME: join(base, "pnpm-home-2") }));
		expect(r.code).toBe(1);
		expect(r.stdout).not.toContain("cannot read this lockfile");
	});

	it("refuses a Node.js older than 22.19", async () => {
		const bin = join(base, "old-node");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "node"), '#!/bin/sh\ncase "$1" in -p) echo 20.11.0 ;; *) exit 1 ;; esac\n');
		chmodSync(join(bin, "node"), 0o755);
		const r = await run("bash", [INSTALLER], installerEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }));
		expect(r.code).toBe(1);
		expect(r.stderr).toContain("Node.js >= 22.19.0 is required, found 20.11.0");
	});
});
