/**
 * Prompt text for Polvo tools (architecture §3.2 point 2; P6).
 *
 * `promptSnippet` puts a tool in pi's `<tools>` section (without one, a custom
 * tool is declared but left out of it); `promptGuidelines` add lines to
 * `<rules>`. Both must be byte-stable across runs of one conversation, so the
 * guidelines are a static map and the snippet is derived only from the
 * tool's description. Phase 2 (B1) tunes the wording and measures its cost.
 */

const SNIPPET_MAX = 140;

/** Static guidelines keyed by Polvo tool name. Unknown tools get none. */
export const TOOL_GUIDELINES: Readonly<Record<string, readonly string[]>> = {
	delegate: [
		"Use delegate to hand a well-scoped task to another agent; give it the goal, the context it needs, and what to report back.",
		"A delegate call can take a long time; it returns only when the other agent has finished, so do not call it again for the same task.",
	],
	search_web: ["Use search_web to find current sources; prefer primary sources and cite the links you rely on."],
	ask_web: ["Use ask_web for a direct factual question answered from the live web; check what matters against its cited sources."],
};

export function guidelinesFor(name: string): string[] {
	return Object.hasOwn(TOOL_GUIDELINES, name) ? [...TOOL_GUIDELINES[name]!] : [];
}

/** The description's first sentence on one line, at most 140 characters; the tool name when there is none. */
export function promptSnippetOf(description: string | undefined, name: string): string {
	const flat = (description ?? "").replace(/\s+/g, " ").trim();
	if (flat === "") return name;
	const end = flat.search(/[.!?](\s|$)/);
	const sentence = end === -1 ? flat : flat.slice(0, end + 1);
	if (sentence.length <= SNIPPET_MAX) return sentence;
	const cut = sentence.slice(0, SNIPPET_MAX - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > SNIPPET_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
