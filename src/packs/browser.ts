/**
 * `browser` pack: a Chromium browser driven over the Chrome DevTools Protocol
 * with Node's built-in `WebSocket` and `fetch` (no browser library).
 *
 * The browser is reached lazily, on the first tool call: the DevTools URL in
 * the pack option `cdpUrl` or `OCTOPI_BROWSER_CDP_URL` (a `ws://` endpoint or
 * an `http://host:port` whose `/json/version` names one), else a local
 * Chrome/Chromium/Brave/Edge started headless with its own profile under the
 * run dir. A browser the pack started is killed on `dispose()` (and on process
 * exit as a last resort); a browser it only connected to is left running.
 * Each run works in its own new tab.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Type } from "typebox";
import type { OctopiPack, PackContext, PackTool } from "./interface.ts";
import { boundText } from "./process.ts";

export const BROWSER_PACK_VERSION = "0.1.0";
export const MAX_PAGE_TEXT_BYTES = 32 * 1024;
const VIEWPORT = { width: 1280, height: 800 };
const NAVIGATION_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 20_000;
/** Chrome refuses captures taller than this. */
const MAX_CAPTURE_HEIGHT = 16_384;

export type CdpEventHandler = (params: Record<string, unknown>, sessionId: string | undefined) => void;

export interface CdpClient {
	/** Sends one command; rejects with the protocol error. `sessionId` targets an attached tab. */
	send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
	/** Calls `handler` for every `method` event (from any session) until the returned function is called. */
	on(method: string, handler: CdpEventHandler): () => void;
	close(): void;
}

export interface BrowserConnection {
	client: CdpClient;
	/** Closes the connection and stops a browser the pack started. */
	close(): Promise<void>;
}

export type CdpConnect = (ctx: PackContext) => Promise<BrowserConnection>;

export interface BrowserPackDeps {
	/** Injectable for tests; default `connectBrowser`. */
	connect?: CdpConnect;
	/** How long `browser_navigate` waits for the load event; default 15 s. */
	navigationTimeoutMs?: number;
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const ok = (...content: Content[]) => ({ content, details: {} });
const text = (t: string): Content => ({ type: "text", text: t });

export function createBrowserPack(deps: BrowserPackDeps = {}): OctopiPack {
	const connect = deps.connect ?? connectBrowser;
	const navigationTimeoutMs = deps.navigationTimeoutMs ?? NAVIGATION_TIMEOUT_MS;
	let conn: Promise<BrowserConnection> | undefined;
	let tab: Promise<{ client: CdpClient; sessionId: string }> | undefined;
	let ctxRef: PackContext | undefined;
	let disposed = false;

	const openTab = async (ctx: PackContext) => {
		conn ??= connect(ctx);
		const { client } = await conn;
		const { targetId } = (await client.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
		const { sessionId } = (await client.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
		await client.send("Page.enable", {}, sessionId);
		await client.send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, sessionId);
		return { client, sessionId };
	};

	const page = async (signal: AbortSignal | undefined) => {
		if (disposed) throw new Error("the browser was closed");
		if (!ctxRef) throw new Error("the browser pack has no context");
		const ctx = ctxRef;
		tab ??= openTab(ctx).catch((err: unknown) => {
			tab = undefined;
			const failed = conn;
			conn = undefined;
			void failed?.then((c) => c.close(), () => {});
			throw err;
		});
		const t = await abortable(tab, signal);
		return {
			send: (method: string, params: Record<string, unknown> = {}) => abortable(t.client.send(method, params, t.sessionId), signal),
			/** Starts listening for this tab's next `method` event; `stop()` must be called. */
			next(method: string): { fired: Promise<void>; stop(): void } {
				let fire!: () => void;
				const fired = new Promise<void>((r) => (fire = r));
				const stop = t.client.on(method, (_params, sessionId) => {
					if (sessionId === t.sessionId) fire();
				});
				return { fired, stop };
			},
			async evaluate(expression: string): Promise<unknown> {
				const r = (await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
					result?: { value?: unknown };
					exceptionDetails?: { text?: string; exception?: { description?: string } };
				};
				if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation failed");
				return r.result?.value;
			},
		};
	};
	type Page = Awaited<ReturnType<typeof page>>;

	const location = async (p: Page) => (await p.evaluate("({ title: document.title, url: location.href })")) as { title?: string; url?: string } | undefined;

	/**
	 * Navigates and waits for the tab's `Page.loadEventFired` (listening before
	 * `Page.navigate`, so the old document's state is never mistaken for the new
	 * one). A same-document navigation (no `loaderId`) fires no load event and is
	 * not waited for; a page that never finishes loading is used as it is after the timeout.
	 */
	const navigate = async (p: Page, url: string, signal: AbortSignal | undefined) => {
		const load = p.next("Page.loadEventFired");
		try {
			const r = (await p.send("Page.navigate", { url })) as { errorText?: string; loaderId?: string };
			if (r.errorText) throw new Error(`cannot open ${url}: ${r.errorText}`);
			if (r.loaderId !== undefined) await abortable(withTimeout(load.fired, navigationTimeoutMs), signal);
		} finally {
			load.stop();
		}
	};

	const elementCenter = async (p: Page, selector: string): Promise<{ x: number; y: number }> => {
		const at = (await p.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
		)) as { x: number; y: number } | null;
		if (!at) throw new Error(`no element matches ${JSON.stringify(selector)}`);
		return at;
	};

	return {
		id: "browser",
		version: BROWSER_PACK_VERSION,
		guidelines: [
			"Browser tools drive a real Chromium tab: browser_navigate first, then read it with browser_text or browser_screenshot before clicking or typing.",
		],
		async dispose() {
			disposed = true;
			const c = conn;
			conn = undefined;
			tab = undefined;
			if (c) await c.then((x) => x.close(), () => {});
		},
		tools(ctx: PackContext): PackTool[] {
			ctxRef = ctx;
			const net = { effect: "net" as const };
			return [
				{
					stepKind: "web",
					policy: { ...net, approval: "never" },
					definition: {
						name: "browser_navigate",
						label: "Navigate",
						description: "Opens a URL (http or https) in the browser tab and waits for it to load.",
						promptSnippet: "Open a web page in the browser",
						parameters: Type.Object({ url: Type.String({ description: "http(s) URL" }) }),
						async execute(_id: string, params: { url: string }, signal: AbortSignal | undefined) {
							const url = checkUrl(params.url);
							const p = await page(signal);
							await navigate(p, url, signal);
							// A script redirect right after load can swap the document under us: retry briefly.
							const here = await retryTransient(() => location(p), signal);
							return ok(text(`Opened ${here?.url ?? url}${here?.title ? ` — ${here.title}` : ""}`));
						},
					},
				},
				{
					stepKind: "web",
					policy: { ...net, approval: "never" },
					definition: {
						name: "browser_screenshot",
						label: "Browser screenshot",
						description: "Captures the browser tab as a PNG image (the viewport, or the whole page with fullPage).",
						promptSnippet: "See the browser tab as an image",
						parameters: Type.Object({ fullPage: Type.Optional(Type.Boolean()) }),
						async execute(_id: string, params: { fullPage?: boolean }, signal: AbortSignal | undefined) {
							const p = await page(signal);
							const args: Record<string, unknown> = { format: "png" };
							if (params.fullPage) {
								const m = (await p.send("Page.getLayoutMetrics")) as { cssContentSize?: { width: number; height: number } };
								const size = m.cssContentSize ?? { width: VIEWPORT.width, height: VIEWPORT.height };
								args.captureBeyondViewport = true;
								args.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), MAX_CAPTURE_HEIGHT), scale: 1 };
							}
							const shot = (await p.send("Page.captureScreenshot", args)) as { data: string };
							const here = await location(p);
							return ok(text(`Screenshot of ${here?.url ?? "the tab"}${params.fullPage ? " (full page)" : ""}.`), { type: "image", data: shot.data, mimeType: "image/png" });
						},
					},
				},
				{
					stepKind: "web",
					policy: { ...net, approval: "never" },
					definition: {
						name: "browser_text",
						label: "Page text",
						description: `Returns the visible text of the browser tab (at most ${MAX_PAGE_TEXT_BYTES / 1024} KB).`,
						promptSnippet: "Read the visible text of the browser tab",
						parameters: Type.Object({}),
						async execute(_id: string, _params: unknown, signal: AbortSignal | undefined) {
							const p = await page(signal);
							const body = await p.evaluate("document.body ? document.body.innerText : ''");
							const s = typeof body === "string" ? body : "";
							return ok(text(s.trim() === "" ? "(the page shows no text)" : boundText(s, MAX_PAGE_TEXT_BYTES)));
						},
					},
				},
				{
					stepKind: "web",
					policy: { ...net, approval: "ask" },
					definition: {
						name: "browser_click",
						label: "Click",
						description: "Clicks an element (CSS selector) or a point (x, y in CSS pixels) in the browser tab.",
						promptSnippet: "Click in the browser tab",
						parameters: Type.Object({
							selector: Type.Optional(Type.String({ minLength: 1 })),
							x: Type.Optional(Type.Number()),
							y: Type.Optional(Type.Number()),
						}),
						async execute(_id: string, params: { selector?: string; x?: number; y?: number }, signal: AbortSignal | undefined) {
							if (params.selector === undefined && (params.x === undefined || params.y === undefined)) {
								throw new Error("browser_click needs a selector, or both x and y");
							}
							const p = await page(signal);
							const at = params.selector !== undefined ? await elementCenter(p, params.selector) : { x: params.x!, y: params.y! };
							for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
								await p.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
							}
							return ok(text(`Clicked ${params.selector ?? "the point"} at ${Math.round(at.x)},${Math.round(at.y)}.`));
						},
					},
				},
				{
					stepKind: "web",
					policy: { ...net, approval: "ask" },
					definition: {
						name: "browser_type",
						label: "Type",
						description: "Types text into the focused element, or into the element a CSS selector names; pressEnter submits.",
						promptSnippet: "Type text in the browser tab",
						parameters: Type.Object({
							text: Type.String(),
							selector: Type.Optional(Type.String({ minLength: 1 })),
							pressEnter: Type.Optional(Type.Boolean()),
						}),
						async execute(_id: string, params: { text: string; selector?: string; pressEnter?: boolean }, signal: AbortSignal | undefined) {
							const p = await page(signal);
							if (params.selector !== undefined) {
								const found = await p.evaluate(
									`(() => { const el = document.querySelector(${JSON.stringify(params.selector)}); if (!el) return false; el.focus(); return true; })()`,
								);
								if (!found) throw new Error(`no element matches ${JSON.stringify(params.selector)}`);
							}
							if (params.text !== "") await p.send("Input.insertText", { text: params.text });
							if (params.pressEnter) {
								const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
								await p.send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" });
								await p.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
							}
							return ok(text(`Typed ${params.text.length} characters${params.selector ? ` into ${params.selector}` : ""}${params.pressEnter ? " and pressed Enter" : ""}.`));
						},
					},
				},
				{
					stepKind: "web",
					policy: { ...net, approval: "ask" },
					definition: {
						name: "browser_eval",
						label: "Evaluate JavaScript",
						description: "Evaluates a JavaScript expression in the browser tab and returns its JSON value (promises are awaited).",
						promptSnippet: "Run JavaScript in the browser tab",
						parameters: Type.Object({ expression: Type.String({ minLength: 1 }) }),
						async execute(_id: string, params: { expression: string }, signal: AbortSignal | undefined) {
							const p = await page(signal);
							const value = await p.evaluate(params.expression);
							const out = value === undefined ? "undefined" : (JSON.stringify(value, null, 2) ?? String(value));
							return ok(text(boundText(out, MAX_PAGE_TEXT_BYTES)));
						},
					},
				},
			];
		},
	};
}

/** Only web pages: `file:` and friends would read the disk around the path gate. */
function checkUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error(`not a URL: ${JSON.stringify(raw)}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:" && url.href !== "about:blank") {
		throw new Error(`browser_navigate opens http(s) URLs only, not ${url.protocol}`);
	}
	return url.href;
}

/** Resolves when `promise` does, or after `ms`, whichever is first. */
function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<void>((r) => (timer = setTimeout(r, ms)));
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const TRANSIENT_CONTEXT_ERROR = /Execution context was destroyed|Cannot find context with specified id/;
const TRANSIENT_ATTEMPTS = 5;
const TRANSIENT_DELAY_MS = 100;

/** Runs `fn`, retrying a few times while the page's execution context is being replaced. */
async function retryTransient<T>(fn: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await fn();
		} catch (err) {
			if (attempt >= TRANSIENT_ATTEMPTS || !TRANSIENT_CONTEXT_ERROR.test((err as Error).message)) throw err;
			await abortable(new Promise((r) => setTimeout(r, TRANSIENT_DELAY_MS)), signal);
		}
	}
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("cancelled"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("cancelled"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(v) => {
				signal.removeEventListener("abort", onAbort);
				resolve(v);
			},
			(e: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(e);
			},
		);
	});
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

const MAC_BROWSERS = [
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];
const PATH_BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave-browser", "microsoft-edge"];

/** The first installed Chromium-family browser, or `undefined`. */
export function findBrowser(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, isExecutable = executable): string | undefined {
	const candidates: string[] = [];
	if (platform === "darwin") {
		candidates.push(...MAC_BROWSERS);
		const home = env.HOME;
		if (home) candidates.push(...MAC_BROWSERS.map((p) => join(home, p)));
	}
	for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) candidates.push(...PATH_BROWSERS.map((n) => join(dir, n)));
	return candidates.find(isExecutable);
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export const NO_BROWSER_MESSAGE =
	"no Chrome or Chromium browser was found: install Google Chrome (or Chromium, Brave, Edge), or set OCTOPI_BROWSER_CDP_URL to a running browser's DevTools address, e.g. http://127.0.0.1:9222";

/** Connects to `cdpUrl`/`OCTOPI_BROWSER_CDP_URL`, or starts a local headless browser. */
export async function connectBrowser(ctx: PackContext): Promise<BrowserConnection> {
	const configured = typeof ctx.options.cdpUrl === "string" ? ctx.options.cdpUrl : process.env.OCTOPI_BROWSER_CDP_URL;
	if (configured) {
		const client = await WsCdpClient.connect(await debuggerUrl(configured));
		return { client, close: async () => client.close() };
	}
	const binary = findBrowser();
	if (!binary) throw new Error(NO_BROWSER_MESSAGE);
	const profile = join(ctx.runDir, "browser-profile");
	ctx.log(`starting ${binary}`);
	const child = spawn(
		binary,
		["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const killOnExit = () => child.kill("SIGKILL");
	process.on("exit", killOnExit);
	const stop = async () => {
		process.off("exit", killOnExit);
		await killChild(child);
		rmSync(profile, { recursive: true, force: true });
	};
	try {
		const ws = await devToolsUrlFromStderr(child);
		// Keep reading stderr: a full pipe would block a chatty browser (headless Chrome on macOS).
		child.stderr?.resume();
		const client = await WsCdpClient.connect(ws);
		return {
			client,
			async close() {
				client.close();
				await stop();
			},
		};
	} catch (err) {
		await stop();
		throw err;
	}
}

async function debuggerUrl(configured: string): Promise<string> {
	if (/^wss?:\/\//.test(configured)) return configured;
	let res: Response;
	try {
		res = await fetch(new URL("/json/version", configured), { signal: AbortSignal.timeout(5_000) });
	} catch (err) {
		const cause = (err as { cause?: { code?: string } }).cause?.code;
		throw new Error(`cannot reach the browser's DevTools address ${configured}: ${cause ?? (err as Error).message}`);
	}
	if (!res.ok) throw new Error(`the DevTools address answered ${res.status}`);
	const info = (await res.json()) as { webSocketDebuggerUrl?: unknown };
	if (typeof info.webSocketDebuggerUrl !== "string") throw new Error("the DevTools address gave no webSocketDebuggerUrl");
	return info.webSocketDebuggerUrl;
}

function devToolsUrlFromStderr(child: ChildProcess): Promise<string> {
	return new Promise((resolve, reject) => {
		let buf = "";
		const done = (fn: () => void) => {
			clearTimeout(timer);
			child.stderr?.off("data", onData);
			child.off("exit", onExit);
			child.off("error", onError);
			fn();
		};
		const onData = (c: Buffer) => {
			buf += c.toString("utf8");
			const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
			if (m) done(() => resolve(m[1]!));
			else if (buf.length > 64 * 1024) buf = buf.slice(-4096);
		};
		const onExit = (code: number | null) => done(() => reject(new Error(`the browser exited (code ${code}) before DevTools was ready: ${buf.trim().slice(-500)}`)));
		const onError = (err: Error) => done(() => reject(new Error(`cannot start the browser: ${err.message}`)));
		const timer = setTimeout(() => done(() => reject(new Error(`the browser did not open DevTools within ${LAUNCH_TIMEOUT_MS / 1000} s`))), LAUNCH_TIMEOUT_MS);
		child.stderr?.on("data", onData);
		child.once("exit", onExit);
		child.once("error", onError);
	});
}

async function killChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise<void>((r) => child.once("exit", () => r()));
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
	await exited;
	clearTimeout(timer);
}

/** A minimal CDP client over Node's built-in `WebSocket`: commands, and events for those who listen. */
export class WsCdpClient implements CdpClient {
	private readonly ws: WebSocket;
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
	private readonly listeners = new Map<string, Set<CdpEventHandler>>();

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.addEventListener("message", (ev) => this.onMessage(ev.data));
		ws.addEventListener("close", () => this.failAll(new Error("the browser connection closed")));
	}

	static connect(url: string, timeoutMs = 10_000): Promise<WsCdpClient> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			const timer = setTimeout(() => {
				ws.close();
				reject(new Error(`cannot reach the browser at ${url}: timed out`));
			}, timeoutMs);
			ws.addEventListener("open", () => {
				clearTimeout(timer);
				resolve(new WsCdpClient(ws));
			}, { once: true });
			ws.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error(`cannot reach the browser at ${url}`));
			}, { once: true });
		});
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
		if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("the browser connection is closed"));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject, method });
			this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}

	on(method: string, handler: CdpEventHandler): () => void {
		let set = this.listeners.get(method);
		if (!set) this.listeners.set(method, (set = new Set()));
		set.add(handler);
		return () => {
			set.delete(handler);
			if (set.size === 0 && this.listeners.get(method) === set) this.listeners.delete(method);
		};
	}

	close(): void {
		this.failAll(new Error("the browser connection closed"));
		this.listeners.clear();
		this.ws.close();
	}

	private onMessage(data: unknown): void {
		let msg: { id?: number; method?: unknown; params?: unknown; sessionId?: unknown; result?: unknown; error?: { message?: string } };
		try {
			msg = JSON.parse(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"));
		} catch {
			return;
		}
		if (typeof msg.id !== "number") {
			if (typeof msg.method === "string") this.emit(msg.method, msg.params, msg.sessionId);
			return;
		}
		const p = this.pending.get(msg.id);
		if (!p) return;
		this.pending.delete(msg.id);
		if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message ?? "protocol error"}`));
		else p.resolve(msg.result ?? {});
	}

	private emit(method: string, params: unknown, sessionId: unknown): void {
		const set = this.listeners.get(method);
		if (!set) return;
		const p = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
		for (const handler of [...set]) handler(p, typeof sessionId === "string" ? sessionId : undefined);
	}

	private failAll(err: Error): void {
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
	}
}
