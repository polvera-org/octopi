# Phase 0 spike: running `pi` for real

- Date: 2026-12-02. Companion to [`pi.md`](pi.md) (static reading) and [`BRIEF.md`](../../BRIEF.md) §3 Phase 0.
- Everything below was **executed**: real `pi --mode rpc` child processes, driven by `test/*.test.ts`, against two loopback fakes. No real model provider was called; zero API spend.
- Tags: **Observed** (asserted by a passing test), **Observed (probe)** (seen in a one-off run, not pinned by a test), **Inferred**.

## Versions tested

| Component | Version |
|---|---|
| `@earendil-works/pi-coding-agent` (exact pin) | `1.7.0` (`pi --version` → `1.7.0`); brings `pi-ai`, `pi-agent-core`, `pi-mcp`, `pi-codemode`, `pi-tui` `1.7.0` |
| `typebox` (exact pin, the version pi itself pins) | `1.3.27` |
| `typescript` / `vitest` / `@types/node` | `7.0.2` / `5.1.2` / `26.6.11` |
| Node / pnpm | `v26.13.1` / `10.30.3` |

## What was built

| Path | Role |
|---|---|
| `spike/fake-llm.ts` | Loopback OpenAI-compatible `POST /v1/chat/completions`. Records the request headers, the parsed body and the raw body. Streams scripted SSE: text deltas, tool calls with arguments split across two chunks, and a final usage chunk (`prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`). A `hang` reply keeps the stream open until the client disconnects. |
| `spike/fake-polvo-proxy.ts` | Faithful mock of polvo-bot's `POST /mcp`. Covers: 64-hex Bearer (else `401 {"error":"unauthorized"}`); `405 {"error":"POST only"}` for non-POST; `202` with an empty body for notifications; never sends `Mcp-Session-Id`; always `200 application/json`; `initialize` with version fallback to `2025-06-18`; `ping`; `tools/list`; `tools/call` (`search_web`, `delegate` → `{"status":"pending","handle":"h1"}`, `wait({handle})` → pending for N rounds then final). Its contract is pinned by `test/fake-polvo-proxy.test.ts`. |
| `spike/rpc-harness.ts` | Spawns the pinned CLI (`dist/bundle/cli.js`) in RPC mode and reads stdout with a strict-LF JSONL reader. Correlates commands to responses by `id`, can answer `extension_ui_request` records automatically, and sets up a per-test sandbox (HOME, agent dir, session dir, workdir). |
| `spike/extensions/polvo-bridge.ts` | Prototype extension: registers native Polvo tools over `fetch()` with a transparent `wait` hold loop; runs a permission gate on `tool_call` through `ctx.ui.confirm()`; optionally registers a `polvo` provider for the model proxy. |
| `test/1-…6-*.test.ts` | One file per load-bearing assumption. |

## Commands

```bash
pnpm install          # exact pins, lockfile committed
pnpm typecheck        # tsc --noEmit (TS 7.0.2): clean
pnpm test             # vitest run: 7 files, 32 tests, ~16 s
```

Final run (run three times in a row, no flakes):

```text
 Test Files  7 passed (7)
      Tests  32 passed (32)
   Duration  15.71s
```

Mutation checks confirmed that the tests catch real breakage. Removing the bridge's hold loop failed 3 tests. Making the gate always allow failed 2. Dropping the `AbortSignal` from the `wait` call failed the cancel test.

## Pass/fail matrix

| # | Assumption | Result | Evidence |
|---|---|---|---|
| 1 | RPC lifecycle: `prompt`, `message_update` deltas, `tool_execution_*`, `turn_*`, usage/cost, `get_session_stats.contextUsage`, `abort` | **PASS** | `test/1-rpc-lifecycle.test.ts` (2 tests) |
| 2 | Model proxy: custom `baseUrl` + per-run token header | **PASS** both ways: `models.json` in `--agent-dir`, and `pi.registerProvider` from the bridge | `test/2-model-proxy.test.ts` (2) |
| 3 | Session persistence, resume, fork; byte-stable system prompt; per-run context in the user turn | **PASS**, with caveats: the system prompt contains `<cwd>`, and `--session-id` is cwd-scoped | `test/3-sessions.test.ts` (6) |
| 4 | Permission gate via `ctx.ui.confirm()` ↔ `extension_ui_request`/`extension_ui_response` | **PASS** (confirm runs the tool; decline and cancel block it before it runs) | `test/4-permission-gate.test.ts` (4) |
| 5 | `pi-mcp` Streamable HTTP against Polvo `POST /mcp` | **PASS**, no incompatibility. `405` on GET and the missing `Mcp-Session-Id` are tolerated. Caveats: names come out `mcp__polvo__*`, the model handles holds itself, and a bad token degrades silently | `test/5-pi-mcp-vs-polvo-proxy.test.ts` (5) |
| 6 | Native `pi.registerTool` bridge over `POST /mcp` | **PASS**: discovery, unprefixed names, Polvo's own JSON Schemas, transparent `wait` hold with `onUpdate`, round cap, abort cancels the hold, fail-fast at startup | `test/6-native-bridge.test.ts` (5) |

No blockers for Phase 1.

## Isolation recipe (no `~/.pi` bleed)

What the harness passes. **Observed**: nothing was written under `HOME/.pi`, and the session file landed only in `--session-dir`.

```text
node <pkg>/dist/bundle/cli.js --mode rpc \
  --agent-dir <run>/agent --session-dir <run>/sessions \
  --offline --no-extensions --no-skills --no-prompt-templates --no-themes \
  --no-context-files --no-approve \
  --model <provider>/<id> [-e <polvo-bridge.ts>] [-e builtin:mcp] [--system-prompt …]
env: PATH, HOME=<run>/home, PI_OFFLINE=1, PI_SKIP_VERSION_CHECK=1, plus run tokens only
cwd: the run's workdir
```

- The package `exports` only `.` and `./rpc-entry`. To reach the CLI, resolve `.` (`dist/index.js`) and use the `bundle/cli.js` next to it. `require.resolve("…/package.json")` throws `ERR_PACKAGE_PATH_NOT_EXPORTED`. A `./rpc-entry` export (`dist/bundle/rpc-entry.js`) also exists; not tried.
- `--agent-dir` holds `models.json` and `mcp.json`. The provider `apiKey` and `headers` take `$ENV` interpolation, so the run token stays in the child's environment and never sits in a file.
- `--no-extensions` also disables the **built-in** extensions (MCP, codemode). Re-enable them one by one with `-e builtin:mcp`. Without it, `mcp.json` is silently ignored and the proxy gets zero requests (Observed).
- Extensions are TypeScript loaded by jiti. pi maps `typebox` and `@earendil-works/pi-coding-agent` imports to its own copies, so pin `typebox` to pi's exact version for typechecking only.
- With `--system-prompt`, pi's default sections (tools list, rules, docs pointer) are dropped. Only `preamble` and `cwd` remain.

## Observed wire shapes (sanitized)

Paths are replaced with `<…>` and long objects are elided with `…`. All records are one JSON object per LF-terminated line. Responses carry the command `id`; events carry none.

### Prompt → settle

```json
{"id":"req-1","type":"prompt","message":"say hi"}
{"id":"req-1","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"system","content":"","sections":{"preamble":"…","tools":"<tools>…</tools>","rules":"<rules>…</rules>","docs":"<docs>…</docs>","cwd":"<cwd>\n<workdir>\n</cwd>"}}}
{"type":"message_end","message":{"role":"system", "…":"same"}}
{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"say hi"}],"timestamp":1796205245778}}
{"type":"message_end","message":{"role":"user","…":"…"}}
{"type":"message_start","message":{"role":"assistant","content":[],"api":"openai-completions","provider":"polvo-proxy","model":"fake-model","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"pending","timestamp":1796205245816}}
{"type":"message_update","usage":{"input":0,"output":0,"…":0},"assistantMessageEvent":{"type":"text_start","contentIndex":0}}
{"type":"message_update","usage":{"…":0},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hel"}}
{"type":"message_update","usage":{"input":120,"output":8,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":128,"cost":{"input":0.00036,"output":0.00012,"cacheRead":0,"cacheWrite":0,"total":0.00048,"totalFromProvider":false}},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"world"}}
{"type":"message_update","usage":{"…":"…"},"assistantMessageEvent":{"type":"text_end","contentIndex":0,"content":"Hello world"}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello world"}],"api":"openai-completions","provider":"polvo-proxy","model":"fake-model","usage":{"input":120,"output":8,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":128,"cost":{"…":"…","total":0.00048,"totalFromProvider":false}},"stopReason":"stop","timestamp":1796205245816,"responseId":"chatcmpl-1","rawStopReason":"stop","durationMs":44,"thinkingLevel":"off"}}
{"type":"turn_end","message":{"…":"same assistant message"},"toolResults":[]}
{"type":"agent_end","messages":[{"role":"system","…":"…"},{"role":"user","…":"…"},{"role":"assistant","…":"…"}],"willRetry":false}
{"type":"agent_settled","aborted":false}
```

### Tool turn (`read`)

```json
{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"id":"call_read_1","toolName":"read"},"usage":{"…":"…"}}
{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"{\"path\":\"n"},"usage":{"…":"…"}}
{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","contentIndex":0,"toolCall":{"type":"toolCall","id":"call_read_1","name":"read","arguments":{"path":"notes.txt"}}},"usage":{"…":"…"}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_read_1","name":"read","arguments":{"path":"notes.txt"}}],"stopReason":"toolUse","rawStopReason":"tool_calls","…":"…"}}
{"type":"tool_execution_start","toolCallId":"call_read_1","toolName":"read","args":{"path":"notes.txt"}}
{"type":"tool_execution_end","toolCallId":"call_read_1","toolName":"read","result":{"content":[{"type":"text","text":"octopus facts\n"}],"details":{"…":"…"}},"isError":false,"durationMs":3}
{"type":"message_start","message":{"role":"toolResult","toolCallId":"call_read_1","toolName":"read","content":[…],"isError":false,"durationMs":3,"timestamp":…}}
{"type":"turn_end","message":{"…":"assistant"},"toolResults":[{"role":"toolResult","…":"…"}]}
{"type":"turn_start"}
```

### Native bridge tool held through `wait` (`delegate`)

```json
{"type":"tool_execution_start","toolCallId":"call_d1","toolName":"delegate","args":{"agent":"vero","task":"review"}}
{"type":"tool_execution_update","toolCallId":"call_d1","toolName":"delegate","args":{"agent":"vero","task":"review"},"partialResult":{"content":[{"type":"text","text":"waiting on delegate (round 1)"}],"details":{"origin":"app","handle":"h1","rounds":1}}}
{"type":"tool_execution_update","toolCallId":"call_d1","toolName":"delegate","args":{…},"partialResult":{"content":[{"type":"text","text":"waiting on delegate (round 2)"}],"details":{"origin":"app","handle":"h1","rounds":2}}}
{"type":"tool_execution_end","toolCallId":"call_d1","toolName":"delegate","result":{"content":[{"type":"text","text":"delegate result: specialist finished the task"}],"details":{"origin":"app","rounds":2}},"isError":false,"durationMs":9}
```

`details` is free-form and travels on the wire, so `origin: "app"` set by the extension is visible to the adapter. That is the hook for tagging Polvo tools so Polvo does not render duplicate rows.

### MCP tool (`pi-mcp`, `exposure: "direct"`)

```json
{"type":"tool_execution_end","toolCallId":"c1","toolName":"mcp__polvo__search_web","result":{"content":[{"type":"text","text":"results for \"octopus\": …"}],"details":{"server":"polvo","tool":"search_web"},"structuredContent":{"content":[…]}},"isError":false,"durationMs":3}
```

### Permission gate round-trip

```json
{"type":"tool_execution_start","toolCallId":"call_write_1","toolName":"write","args":{"path":"out.txt","content":"…"}}
{"type":"extension_ui_request","id":"0bc9f87d-2abf-4bf7-bfa2-e749f8f8e04f","method":"confirm","title":"Allow write?","message":"{\"path\":\"out.txt\",\"content\":\"…\"}"}
```

Host → pi on stdin, using the request's `id`. Each of these three was tested:

```json
{"type":"extension_ui_response","id":"0bc9f87d-…","confirmed":true}
{"type":"extension_ui_response","id":"0bc9f87d-…","confirmed":false}
{"type":"extension_ui_response","id":"0bc9f87d-…","cancelled":true}
```

Declined or cancelled. No `durationMs`, because the tool never ran:

```json
{"type":"tool_execution_end","toolCallId":"call_write_1","toolName":"write","result":{"content":[{"type":"text","text":"write was declined by the owner"}],"details":{}},"isError":true}
```

An `extension_ui_response` produces no `response` record. No `timeout` field is sent unless the extension passes one.

### Fire-and-forget notify (pi-mcp with a bad token)

```json
{"type":"extension_ui_request","id":"…","method":"notify","message":"MCP servers need attention:\n  polvo: failed: MCP server requires authentication\nRun /mcp to fix.","notifyType":"warning"}
```

### Abort

```json
{"id":"req-2","type":"abort"}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"partial "}],"usage":{"input":0,"output":0,"…":0,"totalTokens":0},"stopReason":"aborted","errorMessage":"Request was aborted","…":"…"}}
{"type":"turn_end","message":{"…":"…"},"toolResults":[]}
{"type":"agent_end","messages":[…],"willRetry":false}
{"type":"agent_settled","aborted":true}
{"id":"req-2","type":"response","command":"abort","success":true}
```

### `get_session_stats` / `get_state`

```json
{"id":"req-2","type":"response","command":"get_session_stats","success":true,"data":{"sessionFile":"<sessionDir>/2026-12-02T09-54-05-700Z_<uuidv7>.jsonl","sessionId":"<uuidv7>","userMessages":1,"assistantMessages":2,"toolCalls":1,"toolResults":1,"totalMessages":5,"tokens":{"input":1100,"output":50,"cacheRead":1000,"cacheWrite":0,"total":2150},"cost":0.00435,"contextUsage":{"tokens":1130,"contextWindow":200000,"percent":0.565}}}
{"id":"req-3","type":"response","command":"get_state","success":true,"data":{"model":{"id":"fake-model","name":"Fake Model","api":"openai-completions","provider":"polvo-proxy","baseUrl":"http://127.0.0.1:<port>/v1","reasoning":false,"input":["text"],"cost":{…},"contextWindow":200000,"maxTokens":8192},"thinkingLevel":"off","isStreaming":false,"isCompacting":false,"steeringMode":"one-at-a-time","followUpMode":"one-at-a-time","sessionFile":"<sessionDir>/….jsonl","sessionId":"<uuidv7>","autoCompactionEnabled":true,"messageCount":3,"pendingMessageCount":0}}
```

### Fork

```json
{"id":"req-5","type":"get_fork_messages"}
{"id":"req-5","type":"response","command":"get_fork_messages","success":true,"data":{"messages":[{"entryId":"fbe5a527","text":"first"},{"entryId":"111a9bc5","text":"second"}]}}
{"id":"req-6","type":"fork","entryId":"111a9bc5"}
{"id":"req-6","type":"response","command":"fork","success":true,"data":{"text":"second","cancelled":false}}
```

Session header of a CLI `--fork` file:

```json
{"type":"session","version":3,"id":"<uuidv7>","timestamp":"2026-12-02T09:56:08.683Z","cwd":"<workdir>","parentSession":"<sessionDir>/<original>.jsonl"}
```

### What pi sends to the model proxy

Headers include `authorization: Bearer <run token>` (from `apiKey`), every custom `headers` entry (here `x-polvo-run-token`), and `user-agent: pi/1.7.0 (<platform>; node/<version>; <arch>)`, plus the OpenAI SDK's `x-stainless-*` headers. Body, apart from `messages` and `tools`:

```json
{"model":"fake-model","stream":true,"stream_options":{"include_usage":true},"store":false,"max_completion_tokens":8192}
```

The system prompt goes as `role: "system"`, not `developer`, for a custom non-reasoning model. Built-in tools are declared as `read, bash, edit, write`. Bridge tools follow in registration order, with `parameters` byte-equal to Polvo's `inputSchema` and `description` passed through.

### pi-mcp ↔ Polvo proxy exchange (exact)

| # | Request | Polvo answer |
|---|---|---|
| 1 | `POST initialize` `{"protocolVersion":"2025-11-25","capabilities":{"roots":{}},"clientInfo":{"name":"pi","version":"1.7.0"}}` | `200` with `protocolVersion: "2025-06-18"` (fallback), accepted by pi |
| 2 | `POST notifications/initialized` | `202`, empty body |
| 3 | `GET /mcp` (`accept: text/event-stream`), the optional server-to-client stream | `405 {"error":"POST only"}`. pi treats this as "no GET stream" (`streamable-http.ts`, `openGetStream` resolves `undefined` on 405) |
| 4 | `POST tools/list` | `200` |
| 5 | `POST tools/call` | `200` |

Every request carries `authorization: Bearer <token>` and `accept: application/json, text/event-stream`. Requests 2–5 send `mcp-protocol-version: 2025-06-18`. pi never sends `mcp-session-id`, because Polvo never assigns one.

## Gotchas and surprises

Numbered so Iza can refer to them.

1. **`<cwd>` is always in the system prompt** (Observed). It is appended even with `--system-prompt`. The system message is therefore byte-stable across resumes **only if the workdir path is identical**. A per-run workdir path would bust the prompt cache. Keep the workdir stable per conversation, or replace the prompt through `before_agent_start` / `context_with_system` (not tested).
2. **No date or time in the system prompt** (Observed). Two runs with the same flags and cwd produce byte-identical system messages, and the whole previous transcript is an exact prefix of the next request.
3. **Changed instructions become a patch system entry** (Observed). Resuming with different prompt flags persists a system message holding only the changed sections (for example `{"addendum": …}`). On the wire, pi folds it into the **single leading** system message for `openai-completions`, so the cache is lost for the whole history. Harness v2's "`instructions` byte-identical within a session" rule is therefore load-bearing.
4. **The system message is emitted once per session.** It comes as `message_start`/`message_end` with `role: "system"`, `content: ""` and `sections`, on the first prompt only (and again when patched). It also appears in `agent_end.messages`. The adapter must skip it when mapping to `HarnessEvent` text.
5. **`--session-id` is cwd-scoped** (Observed). With the same `--session-dir` and id but a different cwd, pi warns on stderr (`No project session found with id 'conv-1'; creating a new session with that id.`) and creates a **second file with the same id**. It does not fail. Resume with an explicit `--session <path>`, and keep the `conversationId` → file mapping on the host. Arbitrary ids (not only UUIDs) are accepted, and the file is named `<timestamp>_<id>.jsonl`.
6. **Fork semantics differ by entry point** (Observed).
   - CLI `--fork <file>` copies the full history into a **new file**, whose header carries `parentSession`. The original stays byte-identical. This matches Harness v2 `fork: true`.
   - RPC `fork(entryId)` branches to **just before** that user message, returns its text (an editor-prefill idiom), and also switches to a **new file**, not an in-file branch.
   - RPC `clone` also creates a new file (Observed, probe).
7. **`abort` response ordering** (Observed). The `response` to `abort` is written **after** `agent_settled {"aborted":true}`, so do not wait on the response to learn the run stopped. The aborted assistant message has `stopReason: "aborted"` and `errorMessage: "Request was aborted"`.
8. **Aborted turns report zero usage** (Observed). If the stream is cut before the provider's usage chunk, usage is all zeros and `get_session_stats` omits the spend. Real input tokens were billed, so the host proxy's metering must remain the authority for cost.
9. **Aborted partial text is persisted but not replayed** (Observed). The next request has `system, user, user`: the aborted assistant message is dropped from the model context, though it stays in the session file.
10. **`abort` waits for the running tool to settle** (Observed via mutation). If a tool's `execute()` ignores its `AbortSignal`, `abort` does not complete. The mutated test timed out after 15 s. Every native Polvo tool must pass `signal` into `fetch`.
11. **`tool_execution_start` fires before the `tool_call` gate** (Observed). A blocked tool still emits a start event, then an `end` with `isError: true` and **no `durationMs`**. The adapter can use a missing `durationMs` to mean "never ran", or the extension can tag the block reason.
12. **Cache accounting** (Observed). With `prompt_tokens_details.cached_tokens`, pi reports `input = prompt_tokens − cached_tokens` and `cacheRead = cached_tokens`. Cost = `input·price.input + output·price.output + cacheRead·price.cacheRead` (per million). `totalFromProvider: false`. Custom endpoints need `cost` in their model definition, or every cost is `0`.
13. **`contextUsage`** (Observed). Equals the **latest** assistant message's `totalTokens` (input + output + cacheRead), measured against the model's `contextWindow`. `percent` is a float in 0–100, not 0–1. Session `tokens` are cumulative.
14. **Mid-stream usage** (Observed). `message_update.usage` is all zeros until the provider's usage chunk arrives, then it is cumulative. With OpenAI-style streams that means only the last delta or two carry usage, so take usage from `message_end`.
15. **Default MCP exposure is invisible** (Observed). Without `exposure: "direct"`, and with codemode off (`--no-extensions`), pi sends `initialize` and declares **no** MCP tools to the model.
16. **pi-mcp degrades silently on auth failure** (Observed). A `401` on `initialize` yields one `notify` UI record and a run **without** Polvo tools: `agent_settled` arrives normally and nothing fails. The adapter would have to watch for that notify.
17. **The native bridge fails fast** (Observed). If an explicit `-e` extension's async factory throws (proxy unreachable), pi prints `Failed to load extension "<path>": Failed to load extension: fetch failed` to stderr and **exits 1** before answering any command. That is the safer failure mode for a harness.
18. **Tools are ready at the first request.** Both the async bridge factory and pi-mcp connect before the first prompt is handled. No sleep was needed in any test (Observed).
19. **The bridge skips the MCP handshake.** Polvo's proxy is stateless, so a bare `tools/list` works without `initialize`. The real proxy should be confirmed to behave the same; this rests on the briefed contract, not on running polvo-bot.
20. **A `models.json` key is required even for keyless proxies** (Observed, probe). Without `apiKey`, pi starts normally, but `prompt` is rejected with `{"type":"response","command":"prompt","success":false,"error":"No API key found for polvo-proxy.\n\nUse /login …"}`. Using the run token as `apiKey` also produces the `Authorization: Bearer` header for free.

## Not verified here

- polvo-bot itself was **not** run. The proxy mock follows the briefed contract of `proxy.ts`, and the mock's `wait` answers pending N times before finishing. That `wait` behaviour while still pending is an assumption to confirm against the real proxy.
- The Anthropic-compatible provider path, compaction (`compacted` events), images, `steer`/`follow_up`, `--mode json`, and the `./rpc-entry` export.
- `before_agent_start` / `context` hooks for injecting per-run context (the spike used the plain user prompt, which already gives a byte-stable prefix).
- The polvo-bridge `promptSnippet` / `promptGuidelines`: bridge tools currently do not appear in the system prompt's `<tools>` section, because pi omits custom tools there without a snippet.

## Recommendations for Phase 1 (for Iza)

1. Use the **native bridge**, not pi-mcp, for Polvo tools. Both work on the wire, but the bridge gives unprefixed names, the transparent hold (one model turn instead of three in test 5), `origin: "app"` in `details`, and fail-fast startup.
2. Spawn with the isolation recipe above. Use a per-run `--agent-dir` for `models.json` (or register the provider in the bridge), `--session-dir` under `req.stateDir/octopi/`, and **resume by explicit `--session <path>`**.
3. Keep `cwd` stable per conversation (gotcha 1), or strip `<cwd>` in a hook if Polvo's workdir can move.
4. Map `agent_settled` (not `agent_end` and not the `abort` response) to run completion, skip `role: "system"` messages, and take usage from `message_end`.
5. Treat `extension_ui_request` methods `confirm`/`select`/`input`/`editor` as host prompts, and `notify`/`setStatus`/… as fire-and-forget.
