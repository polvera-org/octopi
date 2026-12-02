/**
 * Skill materialization (architecture §3.1, P10): `RunConfigV1.skills` become
 * `<runDir>/skills/<name>/SKILL.md` (the body verbatim) plus their extra files.
 *
 * The schema already rejects bad names and `..`/absolute file paths; this
 * module checks again (defence in depth) that every target stays inside its
 * skill dir, and writes with `wx` so nothing pre-existing (or a symlink) is
 * followed or overwritten. The model sees skills under a stable alias path
 * (`SKILLS_ALIAS`, see `prompt.ts`), which the runtime maps back here.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RunConfigV1 } from "../protocol/run-config.ts";

/** Stable location shown to the model; mapped to `<runDir>/skills` before the gate. */
export const SKILLS_ALIAS = "/octopi/skills";

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A skill that cannot be written (bad name or path, duplicate, I/O error). The runtime exits 2. */
export class SkillError extends Error {
	override readonly name = "SkillError";
}

export interface MaterializedSkill {
	name: string;
	description: string;
	/** Real `SKILL.md` path under `<runDir>/skills`. */
	filePath: string;
	/** What the system prompt shows: `<SKILLS_ALIAS>/<name>/SKILL.md`. */
	aliasPath: string;
}

export interface MaterializedSkills {
	dir: string;
	/** Sorted by name. */
	skills: MaterializedSkill[];
}

export function materializeSkills(skills: RunConfigV1["skills"], runDir: string): MaterializedSkills {
	const dir = join(runDir, "skills");
	const names = new Set<string>();
	for (const s of skills) {
		if (!SKILL_NAME.test(s.name)) throw new SkillError(`skill name ${JSON.stringify(s.name)} is not allowed`);
		if (names.has(s.name)) throw new SkillError(`skill ${s.name} appears twice`);
		names.add(s.name);
	}
	try {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
	} catch (err) {
		throw new SkillError(`cannot prepare ${dir}: ${(err as Error).message}`);
	}

	const out: MaterializedSkill[] = [];
	for (const s of [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
		const skillDir = join(dir, s.name);
		const filePath = join(skillDir, "SKILL.md");
		write(filePath, Buffer.from(s.body, "utf8"));
		for (const f of s.files ?? []) {
			const target = insideSkill(skillDir, f.path, s.name);
			if (target === filePath) throw new SkillError(`skill ${s.name}: ${f.path} would replace SKILL.md`);
			write(target, Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8"));
		}
		out.push({ name: s.name, description: s.description, filePath, aliasPath: `${SKILLS_ALIAS}/${s.name}/SKILL.md` });
	}
	return { dir, skills: out };
}

/**
 * Maps a model-supplied path under `SKILLS_ALIAS` to the real skills dir.
 * Returns `undefined` for any other path (and for one that would leave the dir).
 */
export function resolveSkillAlias(path: string, skillsDir: string): string | undefined {
	if (path !== SKILLS_ALIAS && !path.startsWith(`${SKILLS_ALIAS}/`)) return undefined;
	const target = resolve(skillsDir, `.${path.slice(SKILLS_ALIAS.length)}`);
	return isInside(skillsDir, target) || target === resolve(skillsDir) ? target : undefined;
}

function insideSkill(skillDir: string, path: string, skill: string): string {
	if (isAbsolute(path) || path.split(/[\\/]/).some((seg) => seg === "" || seg === "." || seg === "..")) {
		throw new SkillError(`skill ${skill}: file path ${JSON.stringify(path)} must be relative and stay inside the skill`);
	}
	const target = resolve(skillDir, path);
	if (!isInside(skillDir, target)) throw new SkillError(`skill ${skill}: file path ${JSON.stringify(path)} escapes the skill`);
	return target;
}

function isInside(dir: string, target: string): boolean {
	const rel = relative(resolve(dir), target);
	return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function write(path: string, data: Buffer): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data, { flag: "wx", mode: 0o644 });
	} catch (err) {
		throw new SkillError(`cannot write ${path}: ${(err as Error).message}`);
	}
}
