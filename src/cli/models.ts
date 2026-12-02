/**
 * `octopi models [--json] [--user-models <path>]` (architecture §3.4): the
 * default catalog merged with the owner's `models.json`. Invalid catalog: exit 4.
 */
import { parseArgs } from "node:util";
import { catalogKey, loadModelCatalog, type ModelCatalog, ProviderConfigError } from "../providers/resolve.ts";

export async function modelsCommand(args: string[]): Promise<number> {
	let values: { json?: boolean; "user-models"?: string };
	try {
		values = parseArgs({ args, options: { json: { type: "boolean" }, "user-models": { type: "string" } }, strict: true }).values;
	} catch (err) {
		process.stderr.write(`octopi models: ${(err as Error).message}\n`);
		return 2;
	}
	let catalog: ModelCatalog;
	try {
		catalog = loadModelCatalog(values["user-models"]);
	} catch (err) {
		if (!(err instanceof ProviderConfigError)) throw err;
		process.stderr.write(`octopi models: ${err.message}\n`);
		return 4;
	}
	process.stdout.write(values.json ? `${JSON.stringify(catalog)}\n` : renderTable(catalog));
	return 0;
}

function renderTable(catalog: ModelCatalog): string {
	const rows = catalog.models.map((m) => {
		const key = catalogKey(m);
		return [key === catalog.default ? `${key} (default)` : key, m.api, String(m.contextWindow), m.input.join("+")];
	});
	const widths = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
	return rows.map((r) => r.map((cell, i) => (i < 3 ? cell.padEnd(widths[i]!) : cell)).join("  ")).join("\n") + "\n";
}
