# Phase 1 probes (S0): Shape B go/no-go & TUI SDK verification

- **Date:** 2026-12-02. Companion to [`architecture.md`](../plans/architecture.md) §1.3, §4.3, and §5 (Slice S0).
- **Target:** `@earendil-works/pi-coding-agent@1.7.0` on Node `v26.13.1`, Vitest `5.1.2`.
- **Execution:** `test/integration/sdk-parity.test.ts` (**31/31 passing** in ~18 s; `pnpm typecheck` clean; zero external API calls, zero spend).

## Verdict: **SHAPE B IS GO**

None of the §1.3 reversal triggers fired:
- **Trigger 1 (P1/P7 blockers):** PASS. `before_agent_start` can pin `systemPromptOptions.cwd` (or replace the full prompt); `createAgentSession` runs with inline factories, in-memory settings, zero filesystem discovery, and an injected `PermissionBroker`; zero files are written under `HOME/.pi`.
- **Trigger 4 (latency > RPC p50 + 300 ms):** PASS via bundled entry (`+235 ms` delta; `createAgentSession` itself is `24–35 ms`). Unbundled package entry adds `~666–682 ms` import overhead, so `octopi` must load `pi` via its bundled entry (or bundle `octopi` itself).

## Startup latency (P7, 5 iterations, Node v26.13.1)

| Path | Cold-start p50 | Cold-start p95 | Breakdown (p50) |
|---|---:|---:|---|
| RPC (`pi --mode rpc`, spawn → first response) | `334–344 ms` | `353–372 ms` | baseline |
| SDK via unbundled package entry | `924–974 ms` | `963–1008 ms` | import `666–682 ms` + `createAgentSession` `24 ms` |
| SDK via bundled entry | `569–578 ms` | `596–781 ms` | import `303–319 ms` + `createAgentSession` `28–35 ms` |

## Probe matrix (P1–P7, P9–P12)

| # | Probe | Verdict | Key observed behaviour & design implication |
|---|---|---|---|
| **P1** | `<cwd>` & system prompt control | **PASS** | Setting `systemPromptOptions.cwd` to a constant in `before_agent_start` keeps the system prompt byte-identical across different workdirs while tools still execute in the real `cwd` (and resume does not patch the system prompt). `result.systemPrompt` replaces the whole prompt (drops `<cwd>` completely). |
| **P2** | Anthropic-compatible (`anthropic-messages`) | **PASS** | Sends `x-api-key: <runToken>` (not `Authorization`), `anthropic-version: 2023-06-01`, plus custom `headers`. Automatically attaches `cache_control: { type: "ephemeral" }` to system and tool results. Parses SSE text + `tool_use` and maps `cacheRead` / `cacheWrite` into `usage`. Matches `polvo-bot`'s `model-proxy.ts` (`x-api-key` accepted). |
| **P3** | Auto-compaction wire shape | **PASS** | Events are `compaction_start { reason: "threshold" }` and `compaction_end { reason, result: { summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter, usage, details }, aborted, willRetry }`. They fire **after `agent_end` and before `agent_settled`**. Post-compaction `contextUsage` is `{ tokens: null, contextWindow, percent: null }` until the next assistant message. |
| **P4** | Image attachments & tool images | **PASS** | With `input: ["text", "image"]`, both prompt images and tool-returned `{ type: "image", data, mimeType }` blocks reach the model as `image_url` data URLs. With `input: ["text"]`, images degrade to placeholder text without throwing (stored in session as-is). |
| **P5** | `edit` / `write` `HarnessDiff` shapes | **PASS** | In `tool_call`, `pi` normalizes single-edit calls to `{ path, edits: [{ oldText, newText }] }` (even when `tool_execution_start` had `{ path, oldText, newText }`). Partial edit failure is atomic (`isError: true`, file untouched). `write` input is `{ path, content }`; `oldText` must be captured in the gate before execution. |
| **P6** | `promptSnippet` & `promptGuidelines` | **PASS (caveat)** | Under `pi`'s structured prompt, `promptSnippet` adds the tool to `<tools>` and `promptGuidelines` adds lines to `<rules>` (without `promptSnippet`, the tool is declared to the model but omitted from `<tools>`). Under a custom full `systemPrompt`, neither is auto-rendered — `octopi` must either use structured sections (`systemPromptOptions`) or render tool snippets/guidelines itself. |
| **P7** | SDK parity & isolation | **PASS** | Inline extension factories, in-memory settings, custom `PermissionBroker` (`ctx.hasUI === false`), streaming deltas, native Polvo bridge (`wait` hold + `AbortSignal`), resume by path, and `SessionManager.forkFrom` all pass. Only files written: `run/agent/auth.json` and `state/octopi/sessions/<ts>_<id>.jsonl`; `HOME/.pi` is never created. |
| **P9** | `bash` details & child env | **PASS** | `tool_execution_end.result.structuredContent` carries `{ output, truncated, exit_code, wall_time_seconds }`. Child inherits `process.env` plus `PI_MODEL`, `PI_PROVIDER`, `PI_REASONING_LEVEL`, `PI_SESSION_FILE`, `PI_SESSION_ID`. In-memory secrets from the `init` frame never appear in `bash`'s environment. |
| **P10** | Skills rendering | **PASS (caveat)** | Renders `<skills>` with absolute `<location>` paths under `<runDir>/skills/<name>/SKILL.md` (requires `<runDir>/skills` in read-only `roots`). Because `runDir` changes per run, `before_agent_start` should normalize skill paths (or stabilize the skill dir path) to avoid busting the prompt cache on resume. |
| **P11** | Parallel tool calls | **PASS** | For two tool calls in one assistant message, `tool_call` hooks execute **sequentially in call order** (each fully awaited before the next), tool `execute()` runs concurrently, and results return in call order. Gate-emitted `start` frames therefore arrive in deterministic call order. |
| **P12** | Standalone TUI launch | **PASS** | `@earendil-works/pi-coding-agent@1.7.0` exports `InteractiveMode`, `main(argv, { extensionFactories })`, `createAgentSession`, `createAgentSessionRuntime`, `createAgentSessionServices`, and `createAgentSessionFromServices` (`runInteractiveMode` does not exist). Verified on a virtual terminal: `InteractiveMode` renders, accepts typed input, runs gated inline tools, and writes only under the custom `agentDir` and `sessionDir`. `main(argv, { extensionFactories })` also accepts `--agent-dir` cleanly for full TUI launch with `/login` and built-in slash commands. |

## Concrete takeaways feeding directly into Phase 1

1. **Bundle or import bundled `pi`:** keep `octopi` cold start near `~570 ms` (well inside the RPC `+300 ms` budget).
2. **Use `before_agent_start` for cache stability:** pin `systemPromptOptions.cwd` (and normalize per-run `<skills>` paths) rather than replacing the full prompt, so `promptSnippet` and `promptGuidelines` continue rendering automatically.
3. **Map `compaction_end` -> `compacted`:** read `tokensBefore` -> `preTokens`, `reason === "threshold" ? "auto" : "manual"`, and remember `compaction_*` runs between `agent_end` and `agent_settled`.
4. **Extract `bash` `exitCode` directly from `result.structuredContent.exit_code`** and `edit` diffs directly from the normalized `tool_call` `input.edits[]`.
5. **Standalone TUI (`octopi`):** launch `pi`'s native `InteractiveMode` (via `main(argv, { extensionFactories })` or `InteractiveMode` over `createAgentSessionRuntime`) with `~/.octopi/agent` as `agentDir` and `octopi`'s policy gate + computer-use packs injected as inline `extensionFactories`.
