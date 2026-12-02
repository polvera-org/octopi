/**
 * Names fixed by the Polvo tool proxy (architecture §3.2 point 3; verified
 * against polvo-bot's proxy and permission modules, O2).
 */

/** The proxy's hold tool. Never registered: only the bridge's hold loop calls it. */
export const WAIT_TOOL = "wait";

/** The harness-side permission MCP tool. Never exposed: octopi's gate and host prompts replace it. */
export const PERMISSION_TOOL = "permission";

/** Tools the bridge consumes itself and never registers with pi. */
export const INTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set([WAIT_TOOL, PERMISSION_TOOL]);

/**
 * pi's built-in tool names. A Polvo tool with one of these names would silently
 * replace the built-in on registration, so discovery treats it as fatal.
 */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
