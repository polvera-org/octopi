/**
 * `desktop` pack: macOS computer use through the system's own programs
 * (`screencapture`, `osascript`, `open`, `pbcopy`, `pbpaste`). Every program
 * gets an argv array; scripts and clipboard text go over stdin, never into a
 * command line. Off macOS every tool fails with a clear message.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { OctopiPack, PackContext, PackTool } from "./interface.ts";
import { boundText, type CommandRunner, runCommand } from "./process.ts";

export const DESKTOP_PACK_VERSION = "0.1.0";
const MAX_TEXT_BYTES = 32 * 1024;

export interface DesktopPackDeps {
	run?: CommandRunner;
	/** Default `process.platform`. */
	platform?: NodeJS.Platform;
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const ok = (...content: Content[]) => ({ content, details: {} });
const text = (t: string): Content => ({ type: "text", text: t });

/** Foreground apps (one per line) and the frontmost app and window. */
export const LIST_APPS_SCRIPT = `tell application "System Events"
	set appNames to name of every application process whose background only is false
	set frontApp to name of first application process whose frontmost is true
	set frontWindow to ""
	try
		set frontWindow to name of front window of application process frontApp
	end try
end tell
set AppleScript's text item delimiters to linefeed
return "frontmost: " & frontApp & " — " & frontWindow & linefeed & "apps:" & linefeed & (appNames as text)`;

export function createDesktopPack(deps: DesktopPackDeps = {}): OctopiPack {
	const run = deps.run ?? runCommand;
	const platform = deps.platform ?? process.platform;

	const exec = async (cmd: string, args: string[], signal: AbortSignal | undefined, input?: string): Promise<string> => {
		if (platform !== "darwin") throw new Error("desktop pack requires macOS");
		const r = await run(cmd, args, { ...(input === undefined ? {} : { input }), ...(signal ? { signal } : {}) });
		if (r.code !== 0) throw new Error(`${cmd} exited with code ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}`);
		return r.stdout.toString("utf8");
	};

	return {
		id: "desktop",
		version: DESKTOP_PACK_VERSION,
		guidelines: [
			"Desktop tools act on the owner's real Mac: take a desktop_screenshot to see the screen before acting, and prefer the least invasive tool.",
		],
		tools(ctx: PackContext): PackTool[] {
			return [
				{
					stepKind: "other",
					policy: { effect: "read", approval: "ask" },
					definition: {
						name: "desktop_screenshot",
						label: "Desktop screenshot",
						description: "Captures the Mac's screen (or a region of it) as a PNG image.",
						promptSnippet: "See the Mac's screen as an image",
						parameters: Type.Object({
							region: Type.Optional(
								Type.Object({ x: Type.Integer(), y: Type.Integer(), width: Type.Integer({ minimum: 1 }), height: Type.Integer({ minimum: 1 }) }, { description: "Screen region in points" }),
							),
							display: Type.Optional(Type.Integer({ minimum: 1, description: "Display number (1 is the main display)" })),
						}),
						async execute(_id: string, params: { region?: { x: number; y: number; width: number; height: number }; display?: number }, signal: AbortSignal | undefined) {
							const dir = join(ctx.runDir, "tmp");
							mkdirSync(dir, { recursive: true });
							const file = join(dir, `desktop-${randomUUID()}.png`);
							const args = ["-x", "-t", "png"];
							if (params.region) {
								const { x, y, width, height } = params.region;
								args.push("-R", `${x},${y},${width},${height}`);
							}
							if (params.display !== undefined) args.push("-D", String(params.display));
							args.push(file);
							try {
								await exec("screencapture", args, signal);
								const data = readFileSync(file).toString("base64");
								const where = params.region ? `region ${params.region.width}x${params.region.height} at ${params.region.x},${params.region.y}` : `display ${params.display ?? 1}`;
								return ok(text(`Screenshot of ${where}.`), { type: "image", data, mimeType: "image/png" });
							} finally {
								rmSync(file, { force: true });
							}
						},
					},
				},
				{
					stepKind: "other",
					policy: { effect: "read", approval: "never" },
					definition: {
						name: "desktop_list_apps",
						label: "List apps",
						description: "Lists the running foreground apps and the frontmost app and window.",
						promptSnippet: "List the Mac's open apps",
						parameters: Type.Object({}),
						async execute(_id: string, _params: unknown, signal: AbortSignal | undefined) {
							return ok(text((await exec("osascript", ["-"], signal, LIST_APPS_SCRIPT)).trim()));
						},
					},
				},
				{
					stepKind: "other",
					policy: { effect: "exec", approval: "ask" },
					definition: {
						name: "desktop_open_app",
						label: "Open app",
						description: "Opens (or brings to the front) a Mac app by name, e.g. \"Safari\".",
						promptSnippet: "Open a Mac app by name",
						parameters: Type.Object({ app: Type.String({ minLength: 1, description: "App name, e.g. Safari" }) }),
						async execute(_id: string, params: { app: string }, signal: AbortSignal | undefined) {
							const app = params.app.trim();
							if (app === "" || app.startsWith("-")) throw new Error(`not an app name: ${JSON.stringify(params.app)}`);
							await exec("open", ["-a", app], signal);
							return ok(text(`Opened ${app}.`));
						},
					},
				},
				{
					stepKind: "other",
					policy: { effect: "exec", approval: "ask" },
					definition: {
						name: "desktop_applescript",
						label: "AppleScript",
						description: "Runs an AppleScript on the Mac and returns its result. Use it to control apps (System Events for clicks and keystrokes).",
						promptSnippet: "Run an AppleScript to control Mac apps",
						parameters: Type.Object({ script: Type.String({ minLength: 1, description: "AppleScript source" }) }),
						async execute(_id: string, params: { script: string }, signal: AbortSignal | undefined) {
							const out = (await exec("osascript", ["-"], signal, params.script)).trim();
							return ok(text(out === "" ? "(no result)" : boundText(out, MAX_TEXT_BYTES)));
						},
					},
				},
				{
					stepKind: "other",
					policy: { effect: "read", approval: "ask" },
					definition: {
						name: "desktop_clipboard_read",
						label: "Read clipboard",
						description: "Returns the text on the Mac's clipboard.",
						promptSnippet: "Read the Mac's clipboard text",
						parameters: Type.Object({}),
						async execute(_id: string, _params: unknown, signal: AbortSignal | undefined) {
							const out = await exec("pbpaste", [], signal);
							return ok(text(out === "" ? "(the clipboard holds no text)" : boundText(out, MAX_TEXT_BYTES)));
						},
					},
				},
				{
					stepKind: "other",
					policy: { effect: "write", approval: "ask" },
					definition: {
						name: "desktop_clipboard_write",
						label: "Write clipboard",
						description: "Puts text on the Mac's clipboard.",
						promptSnippet: "Put text on the Mac's clipboard",
						parameters: Type.Object({ text: Type.String() }),
						async execute(_id: string, params: { text: string }, signal: AbortSignal | undefined) {
							await exec("pbcopy", [], signal, params.text);
							return ok(text(`Copied ${params.text.length} characters to the clipboard.`));
						},
					},
				},
			];
		},
	};
}
