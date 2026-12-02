import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		// Each test drives real `pi --mode rpc` child processes (cold start ~0.5 s each).
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
