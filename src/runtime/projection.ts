/**
 * Context projection (architecture §3.8, Phase 4 seam).
 *
 * The runtime's `context` hook passes every model call's messages through
 * `projectForModel`, and the Phase 4 trajectory exporter imports the same
 * function, so training data equals what the model saw. Identity in Phase 1.
 */
export function projectForModel<T>(messages: T[]): T[] {
	return messages;
}
