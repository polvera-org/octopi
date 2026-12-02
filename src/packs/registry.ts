/**
 * The static pack registry (architecture §3.8) and the pi extension that loads
 * a run's packs: every `PackTool.definition` goes through `pi.registerTool`,
 * and its `policy`/`stepKind` is handed back so the gate and the event mapper
 * know the tool. A pack tool that is not registered here is unknown, and the
 * gate denies it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBuiltinTool } from "../policy/classify.ts";
import { createBrowserPack } from "./browser.ts";
import { createDesktopPack } from "./desktop.ts";
import type { OctopiPack, PackContext, PackTool } from "./interface.ts";

const REGISTRY: Readonly<Record<string, () => OctopiPack>> = {
	desktop: () => createDesktopPack(),
	browser: () => createBrowserPack(),
};

/** A pack id the registry does not know, or a pack that cannot be loaded. */
export class PackError extends Error {
	override readonly name = "PackError";
}

export function listPackIds(): string[] {
	return Object.keys(REGISTRY);
}

/** A fresh instance of a registered pack (packs hold per-run state). */
export function createPack(id: string): OctopiPack {
	const make = Object.hasOwn(REGISTRY, id) ? REGISTRY[id] : undefined;
	if (!make) throw new PackError(`unknown pack ${JSON.stringify(id)} (available: ${listPackIds().join(", ")})`);
	return make();
}

/** The packs a standalone session enables when none are named: the desktop one only on macOS. */
export function defaultPackIds(platform: NodeJS.Platform = process.platform): string[] {
	return platform === "darwin" ? ["desktop", "browser"] : ["browser"];
}

export interface PackSpec {
	id: string;
	options?: Record<string, unknown>;
}

export interface PacksExtensionOptions {
	packs: readonly PackSpec[];
	/** The run's context; each pack gets its own `options`. */
	ctx: Omit<PackContext, "options">;
	/** Called once per registered tool, before pi can call it. */
	onRegistered?(name: string, tool: PackTool): void;
	/** Names already taken (e.g. Polvo bridge tools). */
	reservedNames?: ReadonlySet<string>;
	/** Injectable for tests; default `createPack`. */
	create?(id: string): OctopiPack;
}

export interface PacksExtension {
	factory(pi: Pick<ExtensionAPI, "registerTool">): void;
	/** Every registered pack tool by name (filled by `factory`). */
	tools: ReadonlyMap<string, PackTool>;
	/** Calls every pack's `dispose`, once, never throwing; each is bounded by `timeoutMs` (default 5 s). */
	disposeAll(timeoutMs?: number): Promise<void>;
}

/** Instantiates the packs now (unknown ids throw `PackError`); tools are registered when pi runs `factory`. */
export function createPacksExtension(opts: PacksExtensionOptions): PacksExtension {
	const create = opts.create ?? createPack;
	const seen = new Set<string>();
	const loaded = opts.packs.map((spec) => {
		if (seen.has(spec.id)) throw new PackError(`pack ${JSON.stringify(spec.id)} is enabled twice`);
		seen.add(spec.id);
		return { pack: create(spec.id), options: spec.options ?? {} };
	});
	const tools = new Map<string, PackTool>();
	let disposed: Promise<void> | undefined;

	return {
		tools,
		factory(pi) {
			for (const { pack, options } of loaded) {
				const packTools = pack.tools({ ...opts.ctx, options });
				packTools.forEach((tool, i) => {
					const name = tool.definition.name;
					if (isBuiltinTool(name) || opts.reservedNames?.has(name) || tools.has(name)) {
						throw new PackError(`pack ${pack.id}: tool name ${JSON.stringify(name)} is already taken`);
					}
					const definition =
						i === 0 && pack.guidelines?.length
							? { ...tool.definition, promptGuidelines: [...pack.guidelines, ...(tool.definition.promptGuidelines ?? [])] }
							: tool.definition;
					tools.set(name, tool);
					opts.onRegistered?.(name, tool);
					pi.registerTool(definition);
				});
			}
		},
		disposeAll(timeoutMs = 5_000) {
			disposed ??= Promise.all(
				loaded.map(async ({ pack }) => {
					if (!pack.dispose) return;
					let timer: NodeJS.Timeout | undefined;
					try {
						await Promise.race([pack.dispose(), new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
					} catch (err) {
						opts.ctx.log(`pack ${pack.id} could not be disposed: ${(err as Error).message}`);
					} finally {
						clearTimeout(timer);
					}
				}),
			).then(() => {});
			return disposed;
		},
	};
}
