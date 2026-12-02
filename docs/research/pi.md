# Research: `earendil-works/pi` as the base for octopi

- Inspected: `https://github.com/earendil-works/pi`, branch `main`, commit `72115db43a0d59171e45953f95e604b08f5481cf` (committed 2026-12-02 10:09 +01:00, shallow clone).
- Latest release tag: `v1.7.0` (`fb0fe823539f6d04850f6e34748c01f01f212e1f`, 2026-11-27). `main` is ahead of the tag (the `[Unreleased]` section of `packages/coding-agent/CHANGELOG.md` is non-empty); how many commits ahead was not counted.
- Inspected on: 2026-12-02. All paths below are relative to the `pi` repository root unless prefixed with `polvo-bot:`.
- Evidence: package manifests, READMEs and `docs/*.md` under `packages/`, targeted source listings in `pi`, plus direct inspection of `polvo-bot`'s Harness v2 contract (`packages/kernel/src/points/harness.ts`), launch spec (`packages/kernel/src/harness/launch-spec.ts`), tool proxy (`packages/engine/src/tools/proxy.ts`), and computer module (`packages/engine/src/computer/index.ts`). Docs are treated as primary only where the matching source file exists; claims that rest on docs alone are tagged **(docs)**. Runtime behaviour of `pi` was **not executed**, only read.
- Tags: **Verified** (seen in code or docs this session), **Inferred** (reasoned), **Unknown / not present**.

---

## 1. Overview and upstream health

**What it is.** "Pi is a minimal, extensible agent harness that you can make your own" (`README.md`). The CLI is `pi` (`packages/coding-agent/package.json` `bin.pi = dist/bundle/cli.js`). Runtime/language: TypeScript on Node.js >= 22.19 (`engines.node`); Bun is also mentioned for the SDK and codemode. A small Rust daemon (`packages/env/daemon/`) exists for remote execution. License: MIT on every published package (`package.json` of each package). Maintainer: "Earendil Works" (package `author`). Verified.

**Monorepo layout** (npm workspaces, root `package.json` name `pi-monorepo`, private). All publishable packages are at version `1.7.0`, in lock-step:

| Package | Path | Role |
|---|---|---|
| `@earendil-works/pi-ai` | `packages/ai` | Unified multi-provider LLM API, model catalog, auth, usage/cost |
| `@earendil-works/pi-agent-core` | `packages/agent` | `Agent` loop, tool calling, state, event streaming (`agent-loop.ts`, `agent.ts`) |
| `@earendil-works/pi-coding-agent` | `packages/coding-agent` | CLI + SDK (`createAgentSession`), tools, sessions, extensions, MCP wiring, print/JSON/RPC modes |
| `@earendil-works/pi-mcp` | `packages/mcp` | Standalone MCP client (no MCP SDK dependency) |
| `@earendil-works/pi-codemode` | `packages/codemode` | QuickJS-WASM script sandbox (depends only on `quickjs-wasi@3.6.2`) |
| `@earendil-works/pi-tui` | `packages/tui` | Terminal UI library |
| `@earendil-works/pi-durable` | `packages/durable` | "Experimental" durable conversation/task runtime (own storage, own harness, own codemode glue) |
| `@earendil-works/pi-env` | `packages/env` | Remote execution env over SSH + Rust daemon (used by durable) |
| `@earendil-works/chord` | `packages/chord` | Object runtime across processes (contracts, store, plugins with hot reload, web/TUI surfaces) |
| `@earendil-works/pi-schema`, `pi-telemetry` | `packages/schema`, `packages/telemetry` | Schema builders; telemetry contracts |
| `@earendil-works/pi-evals` | `packages/evals` | Eval harness (`npm run eval`); license field absent in its manifest |

Also `apps/p2`, `p2-mac`, `p3`, `p3-mac`, `p3-windows`, `p4` (apps). `apps/p2/README.md` carries an "EXPERIMENTAL ... prototype. It will be gone soon" warning; other apps were not read. Slack/chat automation lives in a separate repo (`earendil-works/pi-chat`, per `README.md`).

**Cadence.** Tags (from `git ls-remote --tags` and changelog dates): v1.5.0 2026-11-02, v1.5.1 and v1.5.2 2026-11-10, v1.6.0 2026-11-20, v1.6.1 2026-11-25, v1.7.0 2026-11-27: six releases in about 25 days, plus daily commits on `main` (HEAD is dated the inspection day). 341 tags total. Verified. Inference: fast, breaking-change-tolerant moving target; `pi-durable` explicitly says its API "changes without notice between releases".

**Layering.** Clean at the library level: `pi-ai` -> `pi-agent-core` -> `pi-coding-agent`; `pi-mcp` and `pi-codemode` have no pi dependencies (stated in their READMEs). The `pi-coding-agent` package is both CLI and SDK (`src/core/sdk.ts`, `src/index.ts`) and bundles built-in extensions (MCP, codemode, tool_search). Governance caveats: `README.md` says new issues/PRs from new contributors are auto-closed; `docs/security.md` says there is no built-in sandbox or permission system.

## 2. MCP support

**Present, native, in-tree client.** Verified: `packages/mcp` (client, config schema, OAuth, transports) wired into the coding agent via `packages/coding-agent/src/core/mcp-servers.ts`, `mcp-config-schema.ts`, and a built-in extension `builtin:mcp`. Doc: `packages/coding-agent/docs/mcp.md`.

| Question | Finding |
|---|---|
| stdio | Yes. `packages/mcp/src/transports/stdio.ts`. Config: `command`, `args`, `env`, `cwd`. Shutdown: close stdin, SIGTERM, then SIGKILL to the process group (docs). |
| Streamable HTTP | Yes. `packages/mcp/src/transports/streamable-http.ts`. Config: `url`, `headers`. Responses may be SSE-framed inside Streamable HTTP (parser in that file). |
| Legacy SSE transport | **Not supported.** `docs/mcp.md`: "The legacy SSE transport is not supported"; `type: "sse"` is rejected. |
| Bearer / auth headers | Yes. Static: `"headers": {"Authorization": "Bearer ${TOKEN}"}`; values accept `${ENV}` and whole-value `!command`. CLI: `pi mcp add NAME --url URL --bearer-token-env-var VAR`. Also `auth: {provider}` sends a pi provider credential as bearer (user-level config only, HTTPS only), and full OAuth (CIMD/DCR, RFC 9728/8414/9207) with tokens in `~/.pi/agent/mcp-auth.json`. `streamable-http.ts` sets `Authorization: Bearer <token>` (line 438) and retries on 401 via `onUnauthorized`. |
| Tool discovery / execution | `McpClient.listTools()` / `callTool()` (`packages/mcp/README.md`); tools register as `mcp__<server>__<tool>`; list-changed notifications are followed. Resources: `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`. Text results over 20 KB are truncated in the middle with the full text in a temp file. |
| Elicitation / sampling | **Not supported**: tool calls that need them fail (docs/mcp.md, protocol section). Roots are answered. |
| Config | `~/.pi/agent/mcp.json` (user) and `.pi/mcp.json` (project; read only after project trust). Format `{"mcpServers": {...}}`, compatible with other clients. Extensions can add servers at runtime: `pi.registerMcpServer(name, config)` / `unregisterMcpServer` (extensions.md ~line 2809). `pi.getAllTools()` reports MCP annotations (`readOnlyHint`, etc.). |
| Exposure model | Per server and per tool: `codemode` (default: callable only from codemode scripts), `deferred` (via `tool_search`), `direct` (declared like a built-in), `hidden`. |
| Gating | MCP calls pass through the normal tool pipeline, so extension `tool_call`/`tool_result` hooks apply (docs/mcp.md "Permissions"). `--no-mcp`, `--exclude-tools 'mcp__*'`. |
| Protocol versions | Starts with `initialize`; falls back to the stateless `2026-07-28` revision via `server/discover`. |

**Surprise for octopi.** The default exposure is `codemode`, so MCP tools are **not declared to the model** unless set to `direct`. For models used for fine-tuning data or for polvo-bot parity, set `exposure: "direct"` explicitly. The SDK does not load the MCP extension by default; add `createMcpExtension()` (`docs/sdk.md`, `examples/sdk/14-codemode-mcp.ts`).

**Compatibility with `polvo-bot`'s loopback tool proxy (Verified against `polvo-bot:packages/engine/src/tools/proxy.ts`):**
- Endpoint: `POST /mcp` on loopback (port `4421` by default), `Authorization: Bearer <64-hex-token>`, returns `200 application/json` for `initialize`, `ping`, `tools/list`, `tools/call`, `202` for notifications, and `405` for non-POST requests.
- Protocol versions: `["2025-06-18", "2025-03-26", "2024-11-05"]` (falls back to `"2025-06-18"` if an unknown version is asked). Advertises `capabilities: { tools: { listChanged: false } }`.
- Also mounts `POST /broker/git-credential` on the same listener for computer runs.
- `pi`'s Streamable HTTP client should interoperate via `headers.Authorization: "Bearer ${TOKEN}"` (still requires a live spike to verify `streamable-http.ts` tolerates `405` on any optional `GET` SSE probe and the absence of `Mcp-Session-Id`).

## 3. Codemode

**Present, first-class.** Package `@earendil-works/pi-codemode` (`packages/codemode`), exposed as the coding agent's `codemode` tool via a built-in extension (`packages/coding-agent/src/extensions/`), user docs in `packages/coding-agent/docs/codemode.md`.

- **How it works.** The model writes raw JavaScript (not JSON, no fence) that runs as the body of an async function. Globals: `tools.<name>(args)`, `text()`, `image()`, `console`, `exit()`, `store()/load()`, `ALL_TOOLS`, `searchTools()` (BM25), `describeTool()`, `describeNamespace()`, `models` (docs/codemode.md). Nested tool calls never enter the LLM context; only output and return value do. Optional first line `// @options: {"max_output_tokens":..., "timeout_ms":...}`.
- **Runtime/sandbox.** QuickJS compiled to WASM (`quickjs-wasi@3.6.2`). On Node/Bun each execution runs in a **worker thread** (`CodemodeSandbox`); `InlineCodemodeSandbox` runs on the caller's thread; `RemoteCodemodeSandbox` targets Cloudflare Durable Objects (`packages/codemode/README.md`; sources in `src/runtime/{worker,host,inline,remote,vm}.ts`).
- **Isolation properties** (docs): no Node APIs, filesystem, network or timers inside the VM; the only capability is the injected `tools`. Limits: default output 10,000 tokens, hard caps at 16,777,216 chars and 100,000 output calls; optional `timeout_ms`; calls still running at script end are cancelled.
- **Interaction with tools/MCP.** Every callable tool, including built-ins (`bash`, `read`, ...), extension tools and MCP tools, is a method of `tools`. MCP results arrive as full `CallToolResult`. Nested calls carry `parentToolCallId`, so extension `tool_call` gates still see them (docs/mcp.md, Permissions).
- **Modes.** `codemode.mode`: `on` (default, tools stay declared) or `only` (other tools hidden from the model, listed in the codemode description). Off by default for built-ins; enable with `defaultTools: ["+codemode"]` or `--tools +codemode`; the MCP extension auto-activates it for `codemode`-exposed servers (`autoEnableCodemode: false` stops that).
- **Security implications.** Sandbox escapes are limited to the host-provided tool bridge, so **the tool bridge is the security boundary**: a script can call `bash` or any tool the session can call, subject to `tool_call` hooks. Tool calls are real and not rolled back on failure. `store()` state is written to the session as `codemode-store` entries. Pi itself says it has no OS-level isolation (`docs/security.md`). Inference: for octopi, codemode adds token efficiency and parallelism but also makes per-call approval prompts fire from inside scripts.
- **Not found**: a separate, non-codemode "programmatic tool calling" sandbox. `pi-durable` has its own `src/codemode/` glue (Experimental).

## 4. Extensibility and native tools

All **Verified** in `packages/coding-agent/docs/extensions.md` (3,377 lines) unless noted.

- **Extension model.** A TypeScript module `export default function (pi: ExtensionAPI)`, loaded from `~/.pi/agent/extensions`, `.pi/extensions`, packages, `-e <path>`, or inline factories passed to `DefaultResourceLoader` (SDK). Extensions run **in-process with full user permissions**.
- **Custom tools.** `pi.registerTool({name, label, description, promptSnippet, promptGuidelines, parameters (TypeBox), execute(toolCallId, params, signal, onUpdate, ctx)})`. Works at load time or later (`session_start`, handlers); tools can set `defaultActive`, `exposure` (`direct|model-only|codemode|deferred|hidden`), `namespace`, `annotations`. `pi.setActiveTools()` toggles at runtime.
- **Tool replacement.** Registering a tool with a built-in's name (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`) replaces it without warning (extensions.md ~line 2360; example `examples/extensions/tool-override.ts`). Rendering is inherited per slot.
- **Hooks/events.** `before_agent_start` (inject a message, patch system-prompt sections, or force the whole prompt), `context` and `context_with_system` (rewrite messages before each LLM call), `before_provider_headers`, `before_provider_request`, `after_provider_response`, `provider_stream_event`, `tool_call` (mutable input; can `{block, reason, terminate}`), `tool_result` (middleware chain; can patch content/details/isError/usage), `tool_execution_*`, `message_*`, `turn_*`, `agent_*`, `session_before_compact/fork/tree/switch`, `input`, `user_bash`, `model_select`, `project_trust`, `mcp_servers_change`.
- **Permission/approval interception.** No built-in permission system (`README.md`, `docs/security.md`). Approval is implemented by an extension on `tool_call` (reference: `examples/extensions/permission-gate.ts`, `confirm-destructive.ts`, `protected-paths.ts`). Confirmation uses `ctx.ui.confirm()`; in RPC mode this becomes an `extension_ui_request` on stdout awaiting an `extension_ui_response` on stdin (`docs/rpc-extension-ui.md`), which is the natural carrier for host prompts. In print/JSON mode there is no UI, so a gate must decide by policy (`ctx.hasUI`, `ctx.mode`).
- **Skills.** Agent Skills spec: directory with `SKILL.md` (+ scripts/references/assets); advertised by name/description, loaded on demand. `--skill <path>` (repeatable), `--no-skills`, SDK `resourceLoader` (`docs/skills.md`).
- **System prompt vs per-turn context.** System prompt is assembled from named sections; changes persist as patch system messages in the session (`session-format.md`, SessionMessageEntry). Replace with `--system-prompt`/`.pi/SYSTEM.md`, append with `--append-system-prompt`/`APPEND_SYSTEM.md`; per-turn injection via `before_agent_start.message` (persisted custom message) or `context` hook (non-destructive). Context files `AGENTS.md`/`CLAUDE.md` load regardless of project trust.
- **Custom providers.** `pi.registerProvider(name, {baseUrl, apiKey, api, models, headers, ...})` in an extension, or `models.json` (`docs/custom-provider.md`, `docs/models.md`). Redirecting a built-in provider needs only `baseUrl` (and optional `headers`).

**Registering Polvo's tools as native pi tools: assessment.** Feasible and clean (**Verified** against `polvo-bot:packages/engine/src/tools/proxy.ts` and `pi`'s `registerTool` API): because `polvo-bot`'s tool proxy is a minimal, stateless JSON-RPC 2.0 HTTP endpoint (`POST /mcp` with `tools/list` and `tools/call`, Bearer run token), one `octopi` extension can talk to it directly via `fetch()` without pulling in `@earendil-works/pi-mcp` at all. At `session_start`, the extension fetches `tools/list` (which returns only the tools granted to this run, with JSON Schema inputs and per-run dynamic descriptions) and calls `pi.registerTool` for each one (`delegate`, `search_web`, `ask_web`, GitHub/page tools, etc.), passing `signal` for cancellation and `onUpdate` for progress.
- **Security boundary stays intact:** every tool call still crosses Polvo's loopback proxy with the run's Bearer token, so Polvo's engine continues enforcing grants, approvals, budget metering, redaction, and audit logging host-side.
- **UX advantages over raw MCP:** clean unprefixed names (`delegate` instead of `mcp__polvo__delegate`), Polvo-specific `promptSnippet`/`promptGuidelines`, `origin: "app"` event tagging so Polvo suppresses duplicate tool rows, and optional transparent handling of `proxy.ts`'s `wait(handle)` hold loop so long calls like `delegate` or approval waits feel synchronous and natural to the model instead of exposing raw `{"status":"pending","handle":"..."}` JSON.
- **MCP alternative:** `pi.registerMcpServer("polvo", {url, headers, exposure: "direct"})` requires near-zero code, useful for an initial spike, but exposes `mcp__polvo__*` names and gives no custom `execute` / `wait` control.

## 5. Headless, programmatic and protocol fit for Harness v2

**Run modes (Verified, `docs/cli.md`, `docs/cli-integration.md`, `docs/rpc.md`, `docs/json.md`):**
- `pi -p "..."` print mode: final assistant text to stdout.
- `pi --mode json "..."`: JSONL; session header record then events (`agent_start`, `turn_*`, `message_start/update/end`, `tool_execution_*`, `agent_end`, `agent_settled`, ...). `message_update` records are delta-only.
- `pi --mode rpc`: strict-LF JSONL duplex. Commands (`docs/rpc-commands.md`, types in `src/modes/rpc/rpc-types.ts`): `prompt` (with `images`, and `steer` / `follow_up` queueing), `abort`, `get_state`, `get_messages`, `set_model`, thinking-level commands, `compact`, `set_auto_compaction`, `set_auto_retry`, `bash`, `get_session_stats`, `export_html`, `switch_session`, `new_session`, `fork`, `clone`, `get_entries`, `get_tree`, `get_commands`, and more. TypeScript `RpcClient` in `src/modes/rpc/rpc-client.ts`. Shutdown by closing stdin or SIGTERM.
- **ACP: not present.** A search of `packages/coding-agent` for "ACP"/"Agent Client Protocol" returned no hits. Verified absence (this checkout only).
- **SDK** (`docs/sdk.md`): `createAgentSession({cwd, model, tools, customTools, sessionManager, resourceLoader, settingsManager, modelRuntime, ...})`, `session.prompt()/steer()/followUp()/abort()/subscribe()`, `AgentSessionRuntime` for new/switch/fork/import. `SessionManager.inMemory()` for no files. SDK sessions do **not** load the built-in MCP/codemode/tool_search extensions.

**Sessions.** JSONL tree under `~/.pi/agent/sessions/--<path>--/<ts>_<id>.jsonl`; `--session-dir`, `--agent-dir`, `PI_CODING_AGENT_DIR`; `--continue`, `--resume`, `--session <path|id>`, `--session-id <id>` (caller-chosen ID), `--fork <path|id>`, `--no-session`. In-file branching via `id`/`parentId`; `fork`/`clone`/`/tree` RPC commands.

**Compaction.** Auto when `contextTokens > contextWindow - reserveTokens` (default 16,384), keeps ~20k recent tokens, structured summary (Goal/Progress/Decisions/...), also branch summaries; settings under `compaction` with per-model overrides; extensions can fully replace summarization (`session_before_compact`, example `custom-compaction.ts`) and `ctx.compact()`. Compaction is performed by pi itself (model call using the session model); a host-driven ("engine") compaction would mean intercepting `session_before_compact` or disabling auto-compaction and managing context from the host. (`docs/compaction.md`)

**Usage/cost/context.** Every assistant message carries `usage` (`input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost.*`) per `packages/ai/src/types.ts`; `get_session_stats` returns tokens, cost and `contextUsage` (tokens, percent; `null` right after compaction until fresh usage) (`docs/rpc-commands.md` ~lines 526-567); summarization and tool-reported usage are included in totals. Cost is catalog-price based, so custom endpoints need `cost` in their model definition (docs/custom-provider.md).

**Images.** Input: `prompt`/`steer`/`follow_up` accept `images: [{type:"image", data(base64), mimeType}]`; `@file` for CLI (not RPC). Tools can return image blocks (`read` on images, MCP images).

**Cancellation.** `abort` command / `session.abort()`; `abort_bash`, `abort_retry`; tools receive an `AbortSignal`.

**Read-only/permission modes.** No built-in "read-only" or "untrusted" profile. Closest: `--tools read,grep,find,ls` allowlist, `--no-tools`, `--exclude-tools`, `--no-builtin-tools`, and `defaultProjectTrust` / `--approve` / `--no-approve` for `.pi/` resources. Enforcement of path scoping or approval requires an extension (`tool_call` gate) or an OS/container sandbox.

**modelProxy / baseUrl.** Verified: `models.json` provider `baseUrl` + `api: "openai-completions"` (and other API kinds) + `apiKey` (`$ENV`, literal, or `!command`) + extra `headers`; redirecting `anthropic` with just `baseUrl`; `before_provider_headers` and `before_provider_request` hooks for per-request header/payload edits (e.g. a run token). `--api-key` gives a non-persistent override. Inference: a Polvo model proxy fits through a per-run `models.json` (via `--agent-dir`) or `registerProvider` in the octopi extension.

### Capability matrix (Verified against `polvo-bot:packages/kernel/src/points/harness.ts` v2)

| Harness v2 capability / `RunRequest` field | `polvo-bot` semantics | `pi` out of the box | `octopi` must build |
|---|---|---|---|
| Non-interactive run + `HarnessEvent` stream | `conversation`, `text` (`delta`), `tool` (`start`/`update`/`end`, `origin: "harness"\|"app"`, `stepKind`, `diff`, `output`), `turn`, `usage`, `cost`, `context`, `compacted`, `result`, `error` | `--mode json` / `--mode rpc` (JSONL duplex) / SDK events; `message_update` is delta-only | Adapter mapping pi events to `HarnessEvent`, computing `stepKind` and `HarnessDiff[]`, tagging Polvo tools `origin: "app"` |
| `prompt`, `instructions` (cache-stable), `context` (per-run), `attachments` | `instructions` is byte-identical across runs of a session (prompt cache); `context` goes at start of prompt; `attachments` are paths relative to `workdir` | `--append-system-prompt` / system sections; `prompt` with base64 `images` in RPC/SDK | Pass `instructions` as stable system prompt, prepend `context` to prompt, load image attachments as base64 (or pass paths for non-image files) |
| Cancellation (`RunHandle.cancel`) | SIGTERM to process group, SIGKILL after grace; `RunHandle.pid` & `command` tracked | RPC `abort` / `AbortSignal` / SIGTERM | Wire `abort` + kernel `runHarnessDuplex` process-group kill |
| `modelProxy` (`{ url, token }`) & `withUpstreamAuth` | Host-side model proxy injects real API keys; child never holds raw provider secrets | `models.json` / `registerProvider` `baseUrl` + `before_provider_headers` hook | Per-run provider config pointing at `req.modelProxy.url` with run token header |
| `mcp` (`{ name: "polvo", url, token, tools }`) | Loopback `POST /mcp` JSON-RPC with 64-hex Bearer token (`proxy.ts`) | Native Streamable HTTP (`packages/mcp`), Bearer headers; default exposure is `codemode` | Either configure Streamable HTTP with `exposure: "direct"` or bypass MCP client with native `pi.registerTool` bridge over `POST /mcp` |
| `toolCallHoldMs` / `wait` | Proxy holds long tool calls up to `toolCallHoldMs`, then returns `{status:"pending", handle}` | No built-in hold/poll convention | Set generous `toolCallHoldMs` and/or transparently handle pending `wait(handle)` + `onUpdate` inside native tool wrapper |
| `skills` (`RunSkill[]`) | `{ name, description, body, files? }` materialized into per-run skill dir | Agent Skills `SKILL.md`, `--skill <path>`, custom `ResourceLoader` | Materialize `req.skills` into `req.runDir` and pass via `--skill` / resource loader |
| `extraDirs`, `memoryDir`, `knowledgeDir` | Additional allowed folders outside `workdir` (also declared in `LaunchSpec.folders`) | No built-in multi-dir sandbox concept | `tool_call` path gate allowing `workdir` + `extraDirs` + `memoryDir` + `knowledgeDir` (and blocking outside paths when policy requires) |
| `resume` & `fork` | `conversationId` per segment; `fork: true` continues a copy leaving original intact | `--session-id`, `--session`, `--session-dir` (under `req.stateDir`), `--fork`, RPC `fork`/`clone` | Map `conversationId` to session file under `req.stateDir/octopi/`, implement `fork` via pi's session fork |
| `compaction` (`self` vs `engine`) | `self`: harness compacts and emits `compacted`; `engine`: host calls `summaryRequest` (`purpose: "summary"`) | Built-in auto/manual compaction (`session_before_compact` hook) | Support `self` out of the box (emit `compacted` event); also handle `purpose: "summary"` cleanly (no tools/skills) |
| `permissionPrompt` / `hostPrompts` | `hostPrompts`: adapter answers permission requests via `RunPermissions`; `permissionPrompt`: harness calls MCP `permission` tool | No built-in permission system; `tool_call` hook + `ctx.ui.confirm()` -> RPC `extension_ui_request`/`response` | Permission gate extension (`tool_call`) forwarding to host `RunPermissions` over RPC `extension_ui_request` (setting `capabilities.hostPrompts: true`) |
| `permission` (`read`\|`edit`), `profile: "untrusted"`, `network: false` | `read` forbids writes/exec; `untrusted` restricts tools & state; `network: false` strips web tools | Tool allowlist flags (`--tools read,grep,find,ls`, `--exclude-tools`, `--no-session`) | Enforce `read` / `untrusted` / `network: false` in `prepare()` flags + `tool_call` gate |
| `autonomy` & `computer` (`{ box, credential }`) | `autonomy`: skip own permission prompts (host walls still hold); `computer`: shell + network + tool homes + test DB + `POST /broker/git-credential` | Pi runs tools without asking by default; standard `bash` tool runs in child env | Respect `req.autonomy` in gate (bypass interactive prompts while keeping hard safety checks); keep child `req.env` intact for `computer` runs and credential broker |
| `usage`, `cost`, `contextUsage`, `hardBudget` | Per-run token/cost/context events; optional harness-enforced budget cap | Per-message `usage` + catalog `cost`, `get_session_stats` (`contextUsage`) | Emit `usage`, `cost`, `context` events from pi stream; enforce `maxCostMicrousd`/`maxTurns` in extension if `hardBudget: true` |
| Browser / GUI computer use (octopi roadmap) | Not part of Harness v2 (`RunRequest.computer` is shell/box + git broker) | **Not present** in `pi` (only `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`) | Optional modular computer-use extension(s) (browser/desktop) behind the same `tool_call` gate |
| ACP (`@polvo/acp`) | Optional transport shared by Claude/Codex/Antigravity plugins | **Not present** in `pi` | Not needed: `pi --mode rpc` is native, richer, and avoids double translation |

## 6. Computer use and modularity

- **Built-in tools** (`src/core/tools/`, `docs/cli.md`): `read` (text and images), `bash`, `powershell` (Windows), `edit`, `write`, `grep`, `find`, `ls`. Defaults on: `read`, `bash`, `edit`, `write`. Optional built-in extensions: `codemode`, `tool_search`; MCP resource tools when servers offer resources. Verified.
- **No browser, GUI, screenshot or computer-use tool** exists in the coding agent. A grep for playwright/puppeteer/computer-use in `src` and `docs` found nothing relevant. Computer use must come from an extension or an MCP server. Verified absence in this checkout.
- **Modularity.** Tool sets are replaceable and restrictable by flag (`--tools`, `--exclude-tools`, `--no-builtin-tools`, `--no-tools`, `defaultTools` setting incl. `+name/-name`), by extension override, and in the SDK by `tools`/`customTools`/`noTools`/`excludeTools`. Resource discovery is replaceable via a custom `ResourceLoader`. `--no-extensions`, `--no-skills`, `--no-prompt-templates`.
- **Isolation.** `docs/containerization.md` describes a "Gondolin" extension that routes built-in tools into a local Linux micro-VM while pi and credentials stay on the host (`examples/extensions/gondolin`), plus Docker and OpenShell. `packages/env` + `packages/durable` offer a remote `ExecutionEnv` over SSH (Experimental).
- `read`/`untrusted` profiles, `extraDirs`, `memoryDir`, `knowledgeDir`: **none exist in pi** by those names (not found). They would be octopi concepts built from allowlists, a `tool_call` path gate, and context-file/skill injection.

## 7. Models, providers and fine-tuning readiness

- **Providers** (`packages/ai/README.md`, `packages/ai/src/providers/`): OpenAI, OpenAI Codex (OAuth), Azure OpenAI, Anthropic, Google, Vertex, Bedrock, Mistral, Groq, Cerebras, xAI, OpenRouter, Vercel AI Gateway, Cloudflare AI Gateway/Workers AI, DeepSeek, NVIDIA, Together, Baseten, Hugging Face, Moonshot, MiniMax, Fireworks, GitHub Copilot, Meta, Qwen, Xiaomi, ZAI, OpenCode, Radius, TypeSafe, others; "any OpenAI-compatible API" (Ollama, vLLM, LM Studio). Also catalogs for image models and "classifier"/decision models. Docs cover a llama.cpp setup (`docs/llama-cpp.md`). Custom endpoints: `models.json` and `registerProvider` (section 5). Verified.
- **Persistence format** (`docs/session-format.md`, `src/core/session-manager.ts`, version 3): JSONL; header `{type:"session",version:3,id,timestamp,cwd}`; entries `message` (roles `system|user|assistant|toolResult|custom`), `model_change`, `thinking_level_change`, `usage`, `compaction`, `context_edit`, `branch_summary`, `custom`, `custom_message`, `label`, `session_info`; tree via `id`/`parentId`. Assistant messages carry `provider`, `model`, `api`, `usage`, `stopReason`, `thinkingLevel`; tool results carry `toolCallId`, `toolName`, `isError`. System messages persist the full prompt sections and tool declarations, so a trajectory is replayable with exact tool schemas. Verified (docs).
- **Fine-tuning/eval fit.** Good raw material: complete, ordered, per-message usage and model attribution, branch structure for preference pairs (abandoned branches are retained), tool declarations in-log. Caveats: (a) thinking blocks, compaction summaries and `custom` entries must be filtered to build clean SFT sequences; (b) `context`/`context_with_system` hooks can make the model's real input differ from the stored messages, so training data should be rebuilt with the same projection; (c) sharing warning in docs says sessions can contain secrets, so redaction is needed; (d) `packages/evals` (**Verified**, `packages/evals/README.md`) is a `vitest-evals` behavioral eval runner that builds isolated Docker arms (dropping to an unprivileged UID per run) and writes `observations.jsonl`, native `session.jsonl`, and paired `report.json` lift comparisons — a directly reusable blueprint for `octopi` fine-tuning evals; (e) no ready-made trajectory exporter to SFT/RL formats was found (only HTML export, `--export`), so `octopi` needs a small JSONL converter.

## 8. Build strategy: wrap/extend vs fork

**Recommendation: wrap and extend, pinned.** Build octopi as a thin package that depends on `@earendil-works/pi-coding-agent` (exact-version pin; upstream itself pins dependencies and offers an install lock, `packages/coding-agent/install-lock`, `npm run check:pinned-deps`) and ships (1) one octopi extension (Polvo tools, permission gate, policy/profiles, run-token provider/header hooks) and (2) a Harness v2 adapter over RPC or the SDK.

| Axis | Wrap/extend | Fork |
|---|---|---|
| Upgrade cost | Low per release if only the public extension/SDK/RPC surface is used; breakage shows up at typecheck, and the six-releases-in-25-days cadence means pin and upgrade deliberately | Continuous merge burden across 12 packages in a fast monorepo; large rebase surface (AGENTS.md rules, build graph, generated model data) |
| Customization depth | Very high: tool override, system-prompt patching, context rewrite, provider/request hooks, MCP registration, resource loader. Not reachable: built-in prompt text beyond sections, core loop internals, session format | Anything |
| Stability | Surface documented per release; risk is semantic drift in hooks | You own all regressions; lose upstream model-catalog and provider fixes |
| Security | Extensions run in-process; sandbox must be OS/container level (no built-in boundary) | Same; a fork could add an enforced permission layer in core, but that is the only strong reason |
| Fine-tuning base | Stable only if the session schema is pinned (v3, auto-migrated across versions) | Full control of format |
| Licence/governance | MIT; upstream auto-closes outside PRs, so upstreaming fixes is hard | MIT permits it |

**Triggers to revisit forking:** need for an enforced in-core permission layer, a different session format, or a core-loop change not reachable through hooks. A middle path: a small patch queue on top of a pinned tag, kept minimal.

## Surprises and gaps

1. MCP and codemode are both **real and native**, but MCP tools default to `codemode` exposure (not declared to the model), and legacy SSE and MCP elicitation/sampling are unsupported.
2. **No ACP**, **no GUI/browser computer-use tool**, and **no permission system or read-only/untrusted profile** in `pi`; `octopi` supplies permissions, profiles, and any future GUI/browser tools via extensions. (Note: `polvo-bot`'s `RunRequest.computer` means an agent's computer box + git credential broker, which works with `pi`'s `bash` tool as long as `octopi` preserves `req.env`.)
3. `polvo-bot`'s loopback tool proxy (`POST /mcp`) is simple enough that `octopi` can skip `pi-mcp` altogether and wrap it directly as native `pi.registerTool` tools — keeping Polvo's host security boundary while unlocking unprefixed tool names and smooth `delegate`/`wait` UX.
4. `pi-durable`, `chord`, `apps/*` are large adjacent surfaces; durable is "Experimental" and p2 is "will be gone soon". Depend only on `ai`, `agent`, `coding-agent`, and optionally `mcp` / `codemode`.
5. **Not verified by execution:** no `pi` code was run, so RPC events, `extension_ui_request` round-trips, and live Streamable HTTP / direct `fetch` calls against `polvo-bot`'s tool proxy must be verified in a runnable Phase 0 spike.
