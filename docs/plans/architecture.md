# octopi — Architecture & Implementation Plan

- **Context Scope:** `octopi` repository (runtime, protocol, extension, packaging) and its seam with `@polvo/plugin-octopi` in `polvo-bot`. Grounded in `BRIEF.md`, `docs/research/pi.md` (static) and `docs/research/phase-0-spike.md` (executed; "G#" below = numbered gotcha there).
- **Decision:** **Shape B.** `octopi` is its own single-run Node runtime that embeds the pinned `pi` SDK (`createAgentSession`), owns the policy gate, the Polvo tool bridge and the `pi → HarnessEvent` mapping, and speaks a small, versioned, Polvo-tailored JSONL protocol on stdin/stdout. `@polvo/plugin-octopi` becomes a thin adapter that depends only on that protocol, never on `pi`'s wire shapes.
- **Status of evidence:** every Phase 0 test ran against `pi --mode rpc`, **not** the SDK. Shape B therefore opens with a time-boxed parity probe (S0). If S0 fails, fall back to Shape A (reversal triggers, §1.3). Everything in the extension/policy/bridge layers is written against `pi`'s `ExtensionAPI`, so it survives that fallback unchanged.

---

## 1. Shapes Considered & Trade-Offs

### 1.1 The two shapes

**Shape A: thin wrapper over `pi --mode rpc`.** The adapter in `polvo-bot` spawns the pinned `pi` CLI with the isolation recipe from the spike, loads `polvo-bridge.ts` via `-e`, and maps `pi`'s RPC events to `HarnessEvent` itself.

**Shape B (chosen): octopi runtime embedding the SDK.** `octopi run` is one process per run. It reads a run-config file plus an `init` frame on stdin, builds a session with `createAgentSession` (inline extension factories, in-memory settings, no resource discovery), subscribes to session events, and writes `octopi/1` frames (HarnessEvent-shaped) to stdout. The plugin maps frames 1:1.

### 1.2 Comparison

| Axis | Shape A (RPC wrapper) | Shape B (SDK runtime) |
|---|---|---|
| **Upgrade cost vs `pi` cadence** (6 releases in 25 days) | `pi`'s RPC + event shapes leak into `polvo-bot`. Each `pi` bump can force a plugin change and a `polvo-bot` release; the two repos release in lock-step. | `pi` shapes stop at the `octopi` boundary. A bump is one `octopi` PR (typecheck catches SDK drift; canaries catch semantic drift). The plugin only changes when the protocol version changes. Loses: SDK types move more than RPC wire (mitigated by the canary suite, §5 S0/S12). |
| **G11** `tool_execution_start` before the gate | Not controllable. `pi` emits start, the gate blocks, `end` arrives with `isError` and no `durationMs`. The adapter must infer "never ran" from a missing field. | Controllable: the gate hook itself emits the `tool start` frame, `pi`'s own start event is ignored. Start is therefore never emitted for a call the gate has not yet classified, and a denied call yields start+end with an explicit reason (§3.3). |
| **G1/G3** `<cwd>` and system-prompt patching | Only reachable through flags and hooks inside `pi`; `--system-prompt` keeps `<cwd>`. | Same hooks, but the prompt is composed in one place (`runtime/prompt.ts`) and an `instructions` hash is stored in the session so drift is detected, not silently cache-busting. |
| **G5/G6** sessions/fork | Plugin must manage `--session` paths and fork files. | Runtime owns `conversationId → file`; host stores only the id. |
| **G7/G8/G10** abort ordering, zero-usage aborts, tool signals | Adapter needs `agent_settled` logic plus workarounds. | Runtime centralizes: abort → await settle (bounded by `killGraceMs`) → `result` frame. Cost authority stays with the host proxy. |
| **G16/G17** fail-fast | Works via `-e` (exit 1 on factory throw), but errors are a stderr string. | Runtime emits a typed `fatal` frame plus a stable exit code. |
| **G9 secrets** | Tokens ride in env (spike) and are readable by the model's `bash` through `/proc/<ppid>/environ` (same uid). | Tokens arrive in a stdin `init` frame, held in memory only, scrubbed from output (§3.1). Shape A can do this too, but only through an extension reading a custom stdin, which RPC mode owns. |
| **Permission prompts** | Through `ctx.ui.confirm` → `extension_ui_request`; fine but it couples the gate to `pi`'s UI plumbing. | Gate calls an injected `PermissionBroker` directly; no dependence on `pi` UI context in the SDK. |
| **Startup latency / jiti** | Spawns the CLI bundle, loads extension `.ts` through jiti. | Inline compiled factories: no jiti for our code, no CLI argument parsing, no discovery. Unmeasured; S0 records p50/p95 for both. |
| **Standalone use outside Polvo** | `octopi` = a `pi` invocation recipe. Weak product story. | Same runtime, different `Host` (TTY instead of JSONL): `octopi exec "..."` works with no Polvo. |
| **Fine-tuning fidelity (Phase 4)** | Prompt/context projection split between `pi` flags and hooks. | One `runtime/projection.ts` is both the runtime's pre-call context shaping and the trajectory exporter's projection, so training data equals what the model saw. |
| **Code we own** | ~300 lines of mapping inside `polvo-bot`. | ~800–1,200 lines in `octopi` (host loop, mapper, policy, bridge). The mapper moves rather than being added. |
| **Risk** | Lowest; verified by 32 tests. | SDK behaviour unverified (S0). We would be re-implementing parts of `pi`'s RPC mode. |

**Recommendation: Shape B**, because the dominant cost over this project's life is the `pi` upgrade cadence crossing a repo boundary (A), plus the need for emission control (G11), secret handling and projection fidelity that only an owned runtime provides. Shape A's one real edge is verified-ness; S0 buys that evidence in a day or two.

**Layering rule that makes the choice cheap to reverse:** `src/extension/**` and `src/policy/**` import only `pi`'s public `ExtensionAPI` and plain types. `src/runtime/**` is the only layer that touches `createAgentSession`. Nothing in `runtime/` leaks `pi` types into `protocol/`.

### 1.3 Reversal triggers (B → A)

Revert to Shape A (spike harness promoted to `src/rpc-adapter/`, mapper moves to the plugin) if **any** holds:

1. **S0 fails** on any of: no way to drop/stabilize `<cwd>` from the system prompt (P1); no way to bind our own permission broker and inline extensions without discovery (P7); SDK writes under `HOME/.pi` or `agentDir` outside the run dir (P7).
2. **Runtime bloat:** the non-mapper part of `src/runtime/` exceeds ~800 lines before Phase 1 closes, meaning we are rebuilding `pi`'s RPC server.
3. **Drift:** the SDK surface we use breaks on two consecutive `pi` minor upgrades while the canary shows RPC wire unchanged.
4. **Latency:** SDK startup p50 is worse than RPC startup p50 by > 300 ms on the reference runner.

Revisit **forking `pi`** (not just shape) only for the triggers in `docs/research/pi.md` §8 (enforced in-core permission layer, different session format, core-loop change unreachable by hooks).

---

## 2. Repository Layout & Packaging Seam

### 2.1 `octopi` repository layout (target end of Phase 1)

```text
octopi/
  package.json              # name "octopi"; bin { octopi: dist/cli.js }; exports "." (none/types), "./protocol"
  pnpm-lock.yaml            # committed; exact pins, no ranges
  .node-version             # pinned Node (start: 26.13.1, the spike-tested one; engines >=22.19)
  tsconfig.json             # + tsconfig.build.json (emit to dist/, ESM, no sourcemap-in-release)
  vitest.config.ts
  src/
    cli.ts                  # dispatch: run | exec | probe | models   (Phase 4: export)
    protocol/               # ZERO pi imports. The frozen seam.
      types.ts              # Frame types (§3.0), HarnessEvent mirror
      codec.ts              # strict-LF JSONL reader/writer (U+2028 safe), max line size
      run-config.ts         # typebox schema + validate(): RunConfigV1
      version.ts            # PROTOCOL_VERSION = 1
    runtime/                # only layer that imports createAgentSession
      run.ts                # single-shot orchestrator (state machine §3.5)
      host.ts               # interface Host { emit, askPermission, onAbort, ... }
      jsonl-host.ts         # stdio Host (Polvo)
      tty-host.ts           # terminal Host (standalone `exec`)
      session.ts            # createAgentSession wiring, session path resolution (§3.6)
      prompt.ts             # instructions + skills composition, cwd handling
      projection.ts         # context shaping (identity in Phase 1; Phase 4 shared with exporter)
      events.ts             # pi event -> Frame mapper (pure given a Clock/Ids)
      limits.ts             # maxTurns / maxCost / hard budget
      redact.ts             # exact-secret redaction on every outbound frame
      skills.ts             # RunSkill -> runDir/skills/<name>/
    extension/
      polvo-bridge/         # index.ts (factory), discover.ts, hold.ts, client.ts, constants.ts, guidelines.ts
    policy/
      matrix.ts             # (permission, profile, network, autonomy) -> rules
      classify.ts           # tool name + input -> ToolEffect + touched paths
      paths.ts              # realpath containment, control-file protection
      gate.ts               # pi `tool_call` handler: classify -> decide -> (ask) -> block|allow
      broker.ts             # PermissionBroker interface
    providers/
      resolve.ts            # ModelSpec -> pi provider registration
      catalog.default.json  # default ModelSpecs for `octopi models`
    packs/                  # Phase 3
      interface.ts          # OctopiPack (frozen in §3.8, implemented in Phase 3)
      registry.ts
    trajectory/             # Phase 4 (empty until then)
  test/
    unit/                   # policy, mapper (golden), codec, run-config, hold, discover
    integration/            # real pi SDK vs fake-llm + fake-polvo-proxy, in-process spawn of `octopi run`
    conformance/            # protocol conformance fixtures shared with the plugin (published as JSON)
    pi-canary/              # the spike's 6 RPC tests, kept as pi-upgrade canaries
    support/                # fake-llm.ts, fake-polvo-proxy.ts, pi-rpc.ts (from spike/)
  fixtures/frames/          # golden pi-event -> frame pairs (seeded from spike wire shapes)
  scripts/build-release.sh  # §2.2
  docs/{research,plans}/
```

**Transition from `spike/`** (mechanical, done in S1, no behaviour change):
- `git mv spike/fake-llm.ts spike/fake-polvo-proxy.ts test/support/`; `spike/rpc-harness.ts → test/support/pi-rpc.ts`.
- `test/1-…6-*.test.ts → test/pi-canary/` (keep as the pi-upgrade canary; they still prove pi behaviour octopi depends on). Delete a canary only when an `integration/` test covers the same assertion through the SDK.
- `spike/extensions/polvo-bridge.ts` is rewritten into `src/extension/polvo-bridge/` (it is a prototype: env-driven config and `ctx.ui.confirm` do not survive). Delete `spike/` at the end of S4.
- `tsconfig.json` `include` becomes `["src/**", "test/**", "vitest.config.ts"]`.
- `docs/research/*` is never edited; later findings go to `docs/research/phase-1-probes.md` (S0 output).

**Dependency pins:** `@earendil-works/pi-coding-agent` exact (`1.7.0`), `typebox` exact (pi's version), `pnpm.overrides` forcing every `@earendil-works/pi-*` to the same version. No other runtime dependencies in Phase 1 (subtract before add; `fetch` and `node:fs` suffice). `pi-mcp` and `pi-codemode` stay unloaded (the SDK does not load built-in extensions; Phase 2 evaluates codemode).

**Upgrade procedure (one PR, never automatic):** bump exact pin → `pnpm typecheck` → `test/pi-canary` → `test/integration` → `test/conformance` → Phase 4 evals once they exist → CHANGELOG line "pi X → Y". A weekly CI job only *reports* newer `pi` tags.

### 2.2 Packaging & install for `polvo-bot`

Release artifact: `octopi-<version>-linux-<arch>.tar.gz`, built by `scripts/build-release.sh` in CI:

```text
octopi-<version>/
  node/bin/node            # pinned Node, checksum verified against .node-version
  dist/cli.js …            # tsc output
  node_modules/            # pnpm install --prod --frozen-lockfile, build scripts disabled, no native addons
  octopi.release.json      # { version, protocol: 1, pi: "1.7.0", node: "26.13.1", sha256 }
  LICENSE, README
```

Install: unpack to `/opt/polvo-harness/octopi/<version>/`, then atomically repoint the symlink `/opt/polvo-harness/octopi/current`. Rollback = repoint. The plugin never builds anything.

Launch (what the plugin puts in `LaunchSpec`):
- `argv[0]` = `/opt/polvo-harness/octopi/current/node/bin/node` (absolute, outside `HOME`); `argv = [cli.js, "run", "--config", "<runDir>/octopi-run.json"]`. No secrets, no model names with tokens, nothing derived from user content on argv.
- Install tree is world-readable (0755/0644), read-only, mounted read-only into Sandcrab (`LaunchSpec.folders`); the `runAs` uid needs read + execute only. octopi writes nowhere under the install tree.
- Writable surfaces, all declared by the plugin: `workdir`, `runDir` (config, skills, tmp), `stateDir/octopi/` (sessions), plus the requested `extraDirs`/`memoryDir`/`knowledgeDir`.
- Network allowlist is exactly what `LaunchSpec` already derives: `req.mcp.url`, `req.modelProxy.url`. octopi opens no other sockets; the process sets `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` and disables telemetry.
- `probe({binary?, env})` runs `node cli.js probe --json` → `{version, protocol, pi, node}` and refuses the harness if `protocol` is outside the plugin's supported range.

### 2.3 What lives where

| Concern | `octopi` repo | `@polvo/plugin-octopi` (polvo-bot) |
|---|---|---|
| Frame protocol, run-config schema, conformance fixtures | **Owns.** Published as `octopi/protocol` (types + JSON Schema + fixtures) | Consumes a copy pinned by protocol version; contract test imports the fixtures |
| `RunRequest → RunConfigV1` mapping | Defines target shape | **Owns** `buildRunConfig(req)` (pure, unit-tested) |
| `Harness` capabilities, `models()`, `probe()`, `prepare()`, `start/resume` | n/a | **Owns** |
| Spawning, stdin keep-open, process-group cancel | n/a | `runHarnessDuplex` (existing) |
| `init` frame (tokens) write | Defines | Writes first line after spawn |
| Event mapping `pi → frame` | **Owns** | none: `frame → HarnessEvent` is a near-identity (§3.5) |
| Permission policy semantics | **Owns** enforcement | Owns *inputs* (which dirs, which flags) |
| `permission_request` ↔ `RunPermissions` | Defines frames | **Owns** the bridge |
| Tool proxy / model proxy servers | Consumes (fake in tests) | Existing |
| Release install & `current` symlink | Produces tarball | Provisioning + `LaunchSpec.folders` |

---

## 3. Frozen Contracts & Seams

Changes to anything in this section require bumping `PROTOCOL_VERSION` (wire) or an architecture amendment (everything else).

### 3.0 Wire protocol `octopi/1` (stdin/stdout, strict LF-delimited JSON; U+2028/U+2029 are **not** line breaks)

stdout carries frames only. At boot `runtime` rebinds `console.*` to stderr and takes sole ownership of `process.stdout.write`; any stray write is a bug. stderr is human diagnostics, redacted. Max frame size 8 MiB; larger tool output is truncated before framing.

**Host → octopi**

```ts
type InboundFrame =
  | { type: "init"; v: 1; secrets: { modelToken: string | null; mcpToken: string | null } }   // must be the first line; 10 s deadline
  | { type: "permission_response"; id: string; decision: "allow" | "deny" | "cancel"; note?: string }
  | { type: "abort"; reason?: string }                                                         // SIGTERM is equivalent
```

stdin EOF while a run is active = `abort`; any pending permission resolves `cancel`.

**octopi → host** (HarnessEvent members are byte-compatible with `polvo-bot`'s union; octopi adds only the frames marked ★)

```ts
type OutboundFrame =
  | { type: "ready"; v: 1; protocol: 1; octopi: string; pi: string }                // after tools discovered + session created
  | HarnessEvent                                                                      // conversation|text|tool|turn|usage|cost|context|compacted|result|error
  | { type: "permission_request"; id: string; toolCallId: string; tool: string;
      summary: string; input?: unknown; reason: string }                              // ★ maps to RunPermissions
  | { type: "log"; level: "info" | "warn"; message: string; code?: string }          // ★ plugin logs, never shows to the user
```

`usage` frames additionally carry optional `cacheReadTokens` / `cacheWriteTokens` (★ extra fields; the plugin may drop them). `tool` frames may carry `blocked?: { reason: string }` (★) on `end`.

**Exit codes:** `0` run reached a `result` frame (even `ok:false`); `2` bad run-config/init; `3` tool discovery failed; `4` provider/model config invalid; `5` session open/lock failure; `70` internal error. Every non-zero exit is preceded by `{type:"error", fatal:true, message}` when stdout is still writable. A run with zero frames and non-zero exit is the plugin's "harness crashed" case.

**Single-shot:** one process = one `start`/`resume` (one prompt). The plugin does not reuse processes; session continuity is on disk (§3.6). This matches `RunHandle` and avoids long-lived state.

### 3.1 Launch & Run-Config Contract

**Environment (the `req.env` map is passed through unmodified; octopi reads only the variables below and never inherits anything):**

| Var | Source | Meaning |
|---|---|---|
| `HOME` | plugin: `req.home` | Passed through for the agent's `bash` tool. octopi itself never reads or writes `HOME/.pi` (asserted by test, P7). |
| `PI_CODING_AGENT_DIR` | plugin: `<runDir>/agent` | Belt and braces if the SDK touches an agent dir. Empty dir, deleted with `runDir`. |
| `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` | plugin | Seen to work in spike. |
| `TMPDIR` | plugin: `<runDir>/tmp` | Keeps pi's spill files inside the run. |
| `OCTOPI_LOG` | optional | `warn` (default) \| `debug`. |
| everything else in `req.env` | host | The computer-run env (tool homes, test DB URL, git broker settings). octopi does not interpret it. |

**Secrets:** none on `argv`, none in env, none in files. Model and tool-proxy tokens arrive only in the stdin `init` frame (§3.0), live in a module-private object, are registered with `redact.ts` (exact-string redaction of every outbound frame and stderr line), and are never put in `process.env`. Reason: any env var of the octopi process is readable by the model's `bash` child via `/proc/<ppid>/environ` under the same uid (spike passed tokens in env; that was fine for a spike, not for a harness). `OCTOPI_*` variables therefore never carry credentials.

**Run-config file** `<runDir>/octopi-run.json`, written by the plugin's `prepare()`, mode 0600, validated at the edge by `run-config.ts` (typebox, `additionalProperties:false`, `v` required):

```ts
interface RunConfigV1 {
  v: 1;
  runId: string;
  purpose: "turn" | "summary";
  cwd: string;                                   // = req.workdir, absolute
  prompt: {
    text: string;                                // user prompt
    context?: string;                            // req.context: prepended to the *user turn*, never the system prompt
    attachments: { path: string; mime: string }[]; // absolute (plugin resolves relative-to-workdir); images sent as base64, others referenced by path
  };
  instructions: string;                          // req.instructions, byte-stable per session
  skills: { name: string; description: string; body: string; files?: { path: string; content: string; encoding?: "utf8" | "base64" }[] }[];
  model: ModelSpec;                              // §3.4, fully resolved by the plugin
  session: {
    dir: string | null;                          // <stateDir>/octopi/sessions; null => in-memory (no stateDir, or purpose "summary")
    conversationId: string | null;               // resume target
    fork: boolean;
  };
  policy: {
    permission: "edit" | "read";
    profile: "standard" | "untrusted";
    network: boolean;
    autonomy: boolean;
    roots: { path: string; access: "rw" | "ro" }[]; // §3.3; plugin computes, octopi enforces
    protectedPaths: string[];                    // always-deny writes (runDir, stateDir, install tree)
  };
  tools: { url: string; toolNames?: string[] } | null;   // req.mcp (token comes via init)
  limits: { timeoutMs: number; idleTimeoutMs: number; maxTurns: number; maxCostMicrousd: number; killGraceMs: number };
  priorCostMicrousd: number;
  hardBudget: boolean;
  packs: { id: string; options?: Record<string, unknown> }[];   // Phase 3; [] in Phase 1
  computer: { box: unknown; credential: unknown } | null;      // opaque; octopi only uses `!= null` to relax autonomy defaults, never reads secrets
}
```

`req.runDir` is deleted by the host after the run; octopi puts only per-run material there (config, `skills/`, `tmp/`, `agent/`), never sessions.

**Isolation flags (what the spike's CLI flags become in SDK terms, all verified in S0/P7):** no extension/skill/prompt-template/theme/context-file discovery (no `AGENTS.md` pick-up, since Polvo instructions are authoritative), no project trust prompts, settings in memory, built-in MCP/codemode/tool_search not loaded, auto-retry on, auto-compaction on (`compaction: "self"`), thinking off unless `ModelSpec.thinking` says otherwise.

### 3.2 Native Polvo Tool Bridge Contract

`src/extension/polvo-bridge/` (a `pi` extension factory; imports only `ExtensionAPI`).

1. **Discovery at startup, fail-fast (G17, G18, G19).** Before `ready`: `POST tools/list` (bare, no `initialize`, `Authorization: Bearer <mcpToken>`; the proxy is stateless) with 3 attempts, 250 ms/1 s backoff, 5 s per attempt. Any failure (network, 401, malformed, empty when `tools` was non-empty) → `fatal`, exit 3. No silent run without Polvo tools (G16 is the failure mode we refuse). Result is sorted by name for deterministic declaration order.
2. **Registration.** For each tool: `pi.registerTool({ name /* unprefixed */, label, description, parameters: <Polvo inputSchema verbatim>, promptSnippet, promptGuidelines, execute })`.
   - Collision rule: a Polvo tool whose name equals a built-in (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`) is a **fatal** discovery error (registration would silently replace the built-in).
   - `promptSnippet` is mandatory (G: custom tools are omitted from `<tools>` without one): the first sentence of `description`, ≤ 140 chars. `promptGuidelines` come from a static `guidelines.ts` map keyed by tool name (empty in Phase 1; filled in Phase 2, B1). Whether the snippet renders is P6.
3. **Filtering constants** (`constants.ts`, verified against `polvo-bot` `proxy.ts` & `permission.ts`): `WAIT_TOOL = "wait"` (never registered; used only by the hold loop) and `PERMISSION_TOOL = "permission"` (the harness-side permission MCP tool; never exposed, since `hostPrompts` replaces it).
4. **Execution and hold loop (G10).**
   ```text
   execute(id, params, signal, onUpdate):
     r = tools/call(name, params, signal)
     rounds = 0
     while pendingOf(r):                       // isError:false, single text block {"status":"pending","handle","note"}
        rounds++; if rounds > cfg.holdMaxRounds (default 10_000) throw
        onUpdate({ content:[{type:"text", text: note ?? "waiting…"}], details:{ origin:"app", handle, rounds } })
        r = tools/call("wait", {handle}, signal)         // the proxy itself holds up to scope.holdMs per call
     if r.isError: throw new Error(textOf(r))             // pi marks the call isError
     return { content: mapContent(r.content), details: { origin:"app", rounds, structured: r.structuredContent } }
   ```
   `signal` is passed to **every** `fetch` (an ignored signal makes `abort` hang, G10). Three consecutive transport errors inside the loop abort it (a hung proxy must not pin the run). There is no octopi-side wall-clock cap on holds: `limits.timeoutMs` and the host's pause-while-waiting watchdog govern. Results over 100 KB are truncated in the middle with a marker.
5. **Origin tagging / dedup (G: `origin:"app"`).** The bridge exports the set of registered Polvo tool names; the mapper emits `tool` frames for them with `origin:"app"`, `stepKind:"app"`. `details.origin = "app"` is also set (traces and trajectories carry it).
6. **No MCP client, no `pi-mcp`** in Phase 1 (G15/G16 behaviours become irrelevant). 

### 3.3 Policy, Permission & Path Gate Contract

`src/policy/gate.ts` is the **only** `tool_call` handler and is installed unconditionally; the runtime asserts at `ready` time that exactly one gate is registered (an un-gated run is a bug, not a degraded mode).

**Tool effects** (`classify.ts`): `read` (read, grep, find, ls), `write` (edit, write), `exec` (bash, powershell), `app` (every bridge tool), `net` (pack tools that declare it), plus whatever a pack declares (§3.8). Unknown tool names are **denied**.

**Decision matrix** (`matrix.ts`; first match wins; `A` = `autonomy`):

| Condition | Verdict |
|---|---|
| tool touches a `protectedPaths` entry for write (also `realpath`-resolved) | **deny** (always, even autonomy) |
| `exec`/`write` effect and `permission:"read"` | **deny** "read-only run" |
| `profile:"untrusted"` and effect ∈ {`exec`,`write`,`net`} (pack tools need `untrustedSafe`) | **deny** |
| `net` effect and `network:false` | **deny** |
| path-bearing tool, any path outside `roots` (realpath, after resolving `..` and symlinks), or write to an `ro` root | `profile:"untrusted"` → **deny**; else **ask** (becomes **allow** when `A`: the host walls — uid, mounts, Sandcrab — are the real boundary) |
| `app` effect | **allow** (host proxy enforces grants, approvals, budget, audit) |
| otherwise | **allow** |

Notes the contract fixes explicitly:
- `bash` is not path-parsed. Its containment is the OS/Sandcrab wall; `permission:"read"` and `untrusted` deny it outright. `network:false` for `bash` is enforced by `LaunchSpec`'s network allowlist, not by the gate; the gate does not pretend otherwise.
- Tool *declarations* are the same in every run (cache-stable prefix); restriction is by gate verdict, not by removing tools. The model learns from a short deny reason (`"read-only run: write is not allowed"`), which is itself instruction-style text, not an error trace.
- `roots` default computed by the plugin: `workdir` rw, `extraDirs` rw, `memoryDir` rw, `knowledgeDir` rw (verified in `polvo-bot` `harness.ts` & `launch-spec.ts`: every trusted run gets `rw` on `knowledgeDir`, and untrusted runs receive `knowledgeDir: null`; per-agent read-only rules for the shared wiki remain persona-level), `<runDir>/skills` ro. `roots` are realpath-normalized by octopi at start.
- Control-file protection: `protectedPaths` = `runDir`, `stateDir`, the install tree, and the session files; `edit`/`write` into them is denied under every mode.
- `ask` frames use the `PermissionBroker`: `JsonlHost` emits `permission_request` and awaits `permission_response`; `TtyHost` prompts on the TTY; no host/stdin EOF → `deny`. Pending requests resolve `cancel` on abort. The gate returns pi's `{block:true, reason}` for `deny`/`cancel`.

**Handling G11 (start before the gate):** the gate is the first thing that runs for a call. It (1) classifies, (2) emits the `tool` `start` frame (so the approval card sits under an existing row; input is redacted and bounded), (3) decides/asks, (4) returns. `pi`'s own `tool_execution_start` is **not mapped**. If a call reaches `tool_execution_end` without a gate-emitted start (should never happen; a test fails the build), the mapper emits a synthetic start first. For a denied call, `pi` still emits `end` with `isError:true` and no `durationMs`; the mapper emits the `end` frame with `ok:false` and `blocked:{reason}` (reason stored by the gate in a `Map<toolCallId, reason>`). Therefore the plugin never needs "missing durationMs" inference.

**Hard budget / turns:** `limits.ts` aborts the session (stopReason `"budget"` / `"max_turns"`) when `priorCostMicrousd + estimatedCost ≥ maxCostMicrousd` (checked at every assistant `message_end`) or turn count exceeds `maxTurns`. Mid-stream overshoot of one message is accepted; the host proxy meter remains authoritative (G8, G12).

### 3.4 Model Proxy & Multi-Provider Contract

`ModelSpec` is fully resolved by the plugin; octopi never chooses routing:

```ts
interface ModelSpec {
  provider: string;                  // pi provider name registered for this run, e.g. "polvo"
  id: string;                        // model id sent upstream
  api: "openai-completions" | "anthropic-messages" | "google-generative-ai";  // pi API kinds; extensible
  baseUrl: string;                   // req.modelProxy.url (or direct endpoint for standalone/custom vLLM)
  auth: { kind: "run-token" }        // token from init.secrets.modelToken → apiKey AND header below
      | { kind: "env"; name: string }    // standalone only: key read from an env var of the parent shell
      | { kind: "none" };                // local endpoints; octopi sends a dummy apiKey (G20)
  headers?: Record<string, string>;  // e.g. { "x-polvo-run-token": "${token}" } — only the literal "${token}" placeholder is substituted
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };  // USD per million; zeros => cost 0 (G12)
  input: ("text" | "image")[];
  reasoning: boolean;
  thinking?: "off" | "low" | "medium" | "high";
  compat?: Record<string, unknown>;  // pi compat flags passthrough (e.g. system role vs developer)
}
```

- **Registration:** in-process `registerProvider(spec.provider, …)` with `apiKey = token` (G20: always set one, even for keyless endpoints) so `Authorization: Bearer` is produced for free, plus `headers`. No `models.json` is written, so no token ever touches disk.
- **OpenAI-compatible** is the verified path (spike test 2). **Anthropic-compatible** (`api:"anthropic-messages"`) is verified on the `polvo-bot` proxy side (`model-proxy.ts` accepts both `Authorization: Bearer <runToken>` and `x-api-key: <runToken>` and forwards allowlisted routes like `POST /v1/messages` and `POST /v1/messages/count_tokens`), while `pi`'s exact Anthropic SSE + usage/cache shape remains to be verified in Probe P2.
- **Gemini and fine-tuned vLLM** are just more `ModelSpec`s (`google-generative-ai`, `openai-completions` with `auth:"none"`/`env`). No code change; this is the Phase 4 plug point.
- **Catalog:** `octopi models --json` prints `catalog.default.json` merged with `<stateDir>/octopi/models.json` (the owner's custom/fine-tuned endpoints). The plugin's `models()` exposes these, and `buildRunConfig` copies the chosen entry into `RunConfigV1.model` after substituting `baseUrl` with `req.modelProxy.url` when a proxy is present. `req.model === null` → catalog default.
- **Cost/usage metadata:** `contextWindow` and `cost` are required in `ModelSpec`, or `context` and `cost` frames would be wrong (G12, G13).

### 3.5 Event Mapping Contract (`pi` → frames)

`events.ts` is a pure reducer: `(state, piEvent) → { state, frames[] }`, with injected clock and id source, so every row below is a golden test (`fixtures/frames/*.json`, seeded from the spike's sanitized wire shapes).

| pi event (SDK `session.subscribe`) | Frame(s) | Rule |
|---|---|---|
| session opened | `conversation {id}` | Once, after `ready`. `id` = pi session id (UUID v7). On `fork:true` it is the **new** id. |
| `message_start/end` with `role:"system"` | none | G4: skip; also skipped in `agent_end.messages`. |
| `message_start` assistant | — | allocates `messageId = <runId>:<turn>:<n>` |
| `message_update` `text_delta` | `text {messageId, text:<chunk>, delta:true}` | thinking blocks are not emitted in Phase 1. No re-emit of full text at `message_end`. (`delta` verified as `boolean` in `polvo-bot` `harness.ts`.) |
| `toolcall_*` | none | tool frames are driven by gate and execution. |
| gate hook (§3.3) | `tool {phase:"start", callId, name, origin, stepKind, summary, input?}` | `origin:"app"` for bridge tools, else `"harness"`. |
| `tool_execution_update` | `tool {phase:"update", output:{text}}` | bounded (8 KB tail); `bash` streams here. |
| `tool_execution_end` | `tool {phase:"end", ok:!isError, output:{text, exitCode?}, diff?, blocked?}` | `diff` for `edit`/`write` (below). `exitCode` from bash `details` (P9). |
| `turn_start` | `turn {n}` | `n` counts from 1 across the run, not the session. |
| assistant `message_end`, usage non-zero | `usage {mode:"delta", inputTokens: input+cacheRead+cacheWrite, outputTokens: output, cacheReadTokens, cacheWriteTokens}`, `cost {mode:"delta", microusd: round(usage.cost.total·1e6), estimated:true}`, `context {usedTokens: usage.totalTokens, limitTokens: model.contextWindow}` | Usage is read **only** from `message_end`, never from `message_update` (G14). `context` uses the latest assistant `totalTokens` (G13). Zero-usage `aborted` messages emit none of the three (G8); cost authority is the host proxy meter, hence capability `cost:"estimated"`. |
| compaction start/end events | `compacted {trigger, preTokens?}` | Exact event names/shape are P3 (unobserved). Emit on end only. Right after compaction no `context` frame until the next assistant message (pi reports `null`). |
| assistant `stopReason:"error"` | `error {message: errorMessage, fatal:true}` | emitted after pi's own auto-retries finish (`agent_end.willRetry:false`). |
| `agent_settled {aborted}` | `result {ok, text, stopReason, numTurns, durationMs}` | **The only completion signal** (G7). `text` = last assistant text. `stopReason`: `stop→"end_turn"`, `length→"max_tokens"`, `aborted→"cancelled"`, `error→"error"`, limits → `"max_turns"`/`"budget"`. `ok = stopReason==="end_turn"`. |

**Mapper state machine** (per run): `Init → Ready → Running{turn, openMessage, openTools} → Settling → Done`. `abort` (command, SIGTERM, stdin EOF, limit) moves `Running → Settling` and calls `session.abort()`; the runtime waits for `agent_settled` bounded by `limits.killGraceMs − 500 ms`, then emits `result {ok:false, stopReason:"cancelled"}` itself and exits. The abort *response* is never awaited (G7); pending `permission` requests resolve `cancel`. `result` is always the last frame; nothing is emitted after it.

**`stepKind`:** `read→"read"`, `grep|find|ls→"search"`, `bash→"terminal"`, `edit|write→"edit"`, read of a path under `<runDir>/skills` → `"skill"`, bridge tools → `"app"`, pack tools declare theirs (default `"other"`, `"web"` for browsers).

**`HarnessDiff[]` extraction** (`edit`/`write`; `path` is workspace-relative when inside `cwd`):
- `edit`: from the `tool_call` input (`path`, `oldText`/`newText`, or the `edits[]` form) → one `{path, oldText, newText}` per edit. Never parse rendered diff text. Shape of the input is P5.
- `write`: `newText = content`; `oldText` = the file's previous content captured **in the gate before execution** (≤ 256 KB, else omitted), `undefined` for a new file.
- Only emitted on `ok:true`.

### 3.6 Session, Fork, Compaction & Prompt-Cache Contract

- **Layout:** `<stateDir>/octopi/sessions/` is one flat dir. `pi` names files `<timestamp>_<id>.jsonl` (G5). `conversationId` = the pi session id. Validation: `/^[0-9a-f-]{36}$/` (path traversal impossible). The host stores only the id; octopi resolves `sessions/*_<id>.jsonl` with an exact suffix match and **errors (exit 5) on 0 or >1 matches**.
- **Resume:** open that file by path (`--session <path>` semantics, **never** `--session-id`, which is cwd-scoped and silently forks a second file, G5). A header `cwd` ≠ `RunConfig.cwd` raises a `log` frame (`code:"cwd_changed"`), not a failure.
- **Fork (`fork:true`):** copy semantics of CLI `--fork` (G6): new file, header `parentSession` set, original byte-identical, new id announced via `conversation`. RPC `fork(entryId)` (rewinds to before a message) is **not** used.
- **No `stateDir`:** `session.dir:null` → in-memory session; `capabilities.resume` is then impossible for that run and the plugin reports so.
- **Concurrency:** one run per session at a time (host guarantees); octopi takes an advisory `flock` on `<file>.lock` and exits 5 if held.
- **Prompt cache (G1–G3):**
  1. System prompt = `compose(instructions, skills(sorted by name), pi tool sections)`; **no date, no run ids, no tokens**. `req.context` goes in the *user turn* (`<context>…</context>` prefix), never the system prompt.
  2. `<cwd>`: octopi must not let `<cwd>` vary per run. Preferred: strip/replace the `cwd` section with a constant through pi's prompt hooks (P1). If P1 shows that is impossible, the **plugin is required** to keep `workdir` stable per `conversationId` and octopi logs `cwd_changed` otherwise.
  3. Drift detection: octopi stores `sha256(composed system prompt)` and `sha256(tool declarations)` as a `custom` session entry on first run; on resume a mismatch emits `log {code:"prompt_drift"}` (G3: pi would append a patch system entry and lose the whole cache). It still proceeds; we never silently rewrite history.
  4. Tool declaration order is sorted; Polvo `tools/list` descriptions are described as "per-run dynamic": if they vary between runs of one conversation they bust the cache from the tool block on (P8 measures this; if real, the plugin pins descriptions per `conversationId`).
  5. The set of declared tools is constant across `permission`/`profile`/`network` (§3.3).
- **Compaction:** `capabilities.compaction:"self"`; `pi` auto-compacts and octopi emits `compacted`. Manual compaction is out of scope for Phase 1.
- **`purpose:"summary"`:** `session.dir:null`, no tools (bridge not started, built-ins disabled), no skills, no packs, `maxTurns:1`, system prompt = `instructions` only. Used if the host ever picks `compaction:"engine"`.

### 3.7 Frame contract with the plugin (`frame → HarnessEvent`)

Because `HarnessEvent` members are emitted as-is, the plugin's mapper is: validate frame (typebox from `octopi/protocol`), drop `ready`/`log` (log them), translate `permission_request` → `RunPermissions.request(...)` and reply with `permission_response`, pass everything else through, and treat a stream that ends without `result` as a fatal `error`. The plugin must not interpret `pi` fields at all; if it needs one, the field is added to the protocol (version bump), not scraped.

### 3.8 Extension Seams for Phase 3 and Phase 4 (interfaces frozen now, implemented later)

**Capability packs (Phase 3).** Packs are in-repo modules, statically registered (`packs/registry.ts`); no third-party dynamic loading until a concrete need appears. Enabled per run via `RunConfigV1.packs`.

```ts
interface OctopiPack {
  id: string;                                   // "browser"
  version: string;
  tools(ctx: PackContext): PackTool[];          // registered through the same pi.registerTool path as the bridge
  guidelines?: string[];                        // → promptGuidelines
  dispose?(): Promise<void>;                    // always called on settle/abort
}
interface PackTool {
  definition: ToolDefinition;                   // pi ToolDefinition (TypeBox params, execute(signal, onUpdate))
  policy: {
    effect: "read" | "write" | "exec" | "net";
    paths?: (input: unknown) => string[];       // paths the gate must check
    untrustedSafe?: boolean;                    // default false
    approval?: "never" | "ask";                 // `ask` -> allowed under autonomy
  };
  stepKind: StepKind;                           // "web" for browsing
}
interface PackContext { cwd: string; runDir: string; policy: RunConfigV1["policy"]; options: Record<string, unknown>; signal: AbortSignal; log(msg: string): void }
```
The gate treats pack tools exactly like built-ins via `policy`; an undeclared pack tool is denied. Images from packs are `{type:"image", data, mimeType}` content blocks and flow to the model unchanged (image *input* via attachments is probe P4).

**Trajectory export + evals (Phase 4).**
- `runtime/projection.ts` exports `projectForModel(entries): Message[]`, used by the runtime's `context` hook (identity in Phase 1). The exporter imports the same function. Keeping it from day one is what makes training data equal to runtime input.
- CLI: `octopi export --session <file> --format sft|pairs --redact <policy.json> [--out dir]`: reads pi v3 JSONL, filters thinking/compaction/`custom` entries, redacts secrets (the same `redact.ts` plus pattern rules), emits one example per root→leaf path (branches become preference pairs). Pure function over files; no network.
- Evals: `evals/` using `vitest-evals` with Docker arms (pattern from `pi`'s `packages/evals`), driven by `octopi exec --events jsonl` against a `ModelSpec` file (frontier baseline vs custom vLLM checkpoint). Observations are frames, so the same assertions run in CI against fake LLMs and in lift reports against real ones.

---

## 4. Failure Modes, Invariants & Remaining Probes

### 4.1 Invariants

1. stdout carries only valid frames; the last frame of a successful run is `result`; nothing follows it.
2. No secret appears on argv, env, disk, stdout or stderr (redaction test injects tokens into tool output and asserts `[redacted]`).
3. Every tool call passes the gate; unknown tools are denied; a missing gate fails startup.
4. Idempotence: re-running `octopi run` with the same config on the same session id produces a new turn appended, never a second file; fork produces exactly one new file; a crash mid-run leaves a parseable session file (pi appends line-by-line).
5. Abort is bounded: after `abort`/SIGTERM the process exits within `killGraceMs` or the host SIGKILLs; no tool ignores `signal`.
6. Cost is never overstated as exact: `estimated:true` always; the host proxy meter is authoritative.
7. octopi never writes outside `runDir`, `stateDir/octopi/`, and the roots the tools legitimately touch.

### 4.2 Failure modes → behaviour

| Failure | Behaviour |
|---|---|
| Tool proxy unreachable/401 at startup | `fatal`, exit 3 (G16/G17) |
| Tool proxy dies mid-run | tool call throws → model sees isError; 3 consecutive transport errors in a hold abort the hold |
| Model proxy 401/5xx | pi retries; final failure → `error fatal:true`, then `result ok:false` |
| Plugin dies / stdin EOF | abort path; process exits |
| Corrupt session file / id not found | exit 5 with message; plugin falls back to a fresh conversation only by explicit host decision |
| `init` not received in 10 s | exit 2 |
| Unknown config field / `v` ≠ 1 | exit 2 (strict) |

### 4.3 Remaining unverified probes (S0 output → `docs/research/phase-1-probes.md`)

| # | Probe | Method | Decides | Lands in |
|---|---|---|---|---|
| P1 | Can the `<cwd>` section be removed/constant, and the system prompt composed exactly via SDK hooks (`before_agent_start`, `context_with_system`, or loader override)? | Two runs, different cwd, compare system message bytes | §3.6 point 2; reversal trigger 1 | S0 → `runtime/prompt.ts` (S6) |
| P2 | Anthropic-compatible path through a fake proxy (`anthropic-messages` against `/v1/messages`): which auth header is sent, SSE shape, usage fields, cache tokens | Extend `fake-llm` with an Anthropic dialect | `ModelSpec.headers` default for anthropic; plugin proxy contract (O5) | S0 → S5 |
| P3 | `compacted` wire shape: event names, trigger, `preTokens`, post-compaction `contextUsage:null` | Tiny `contextWindow` + `reserveTokens`, force auto-compaction, record events | §3.5 `compacted` row | S0 → S7 |
| P4 | Image attachments: prompt `images` base64 through the SDK; a model with `input:["text"]` rejects/ignores how? | Fake LLM asserts content part | `capabilities.images`, attachment handling | S0 → S6 |
| P5 | `HarnessDiff`: exact `edit`/`write` tool input shapes (single vs `edits[]`), result `details`, partial failure | Real `edit` runs, snapshot inputs/results | §3.5 diff rule | S0 → S2 (fixtures) |
| P6 | `promptSnippet`/`promptGuidelines` rendering in the system prompt sections, and token cost per tool | Bridge tool with and without snippet; inspect `sections.tools` | §3.2 point 2 | S0 → S4 |
| P7 | SDK parity: inline factories, in-memory settings, no discovery, own `PermissionBroker` (no `ctx.ui`), zero writes outside run dir/`stateDir` (fs-watch), startup p50/p95 vs RPC | New `test/integration/sdk-parity.test.ts` re-running spike tests 1, 3, 4, 6 through `createAgentSession` | **Shape B go/no-go** | S0 |
| P8 | Real tool proxy: stateless bare `tools/list`; `wait` while pending; are `tools/list` descriptions deterministic across runs of one conversation? | Run once against a real `polvo-bot` dev instance (owner-side, Vero + plugin dev) | §3.2, §3.6 point 4 | S9/S10 |
| P9 | `bash` result `details` (exit code, truncation), process env actually seen by `bash` (no `OCTOPI_*`, no tokens) | Real `bash` run | §3.5 `exitCode`; invariant 2 | S0 → S2 |
| P10 | How `pi` renders `skills` when the system prompt is composed by octopi; do skills need `<runDir>/skills` read access in `roots` | Materialize one skill; check prompt | `runtime/skills.ts` | S0 → S6 |
| P11 | Parallel tool calls: does `pi` run the `tool_call` hook sequentially and in order per call? (start-frame ordering) | Fake LLM returns two calls in one message | §3.3 | S0 → S3 |

**Polvo-side confirmations (verified against `polvo-bot` source):**
- **O1 (`unaskedWrites`, `toolCallHoldMs`):** `unaskedWrites: true` is for harnesses that cannot enforce `permission: "read"` (Antigravity). Because `octopi` gates writes and supports `read`, `@polvo/plugin-octopi` sets `unaskedWrites: false` (or omits it). For `toolCallHoldMs`, a moderate value (e.g. `60_000`–`120_000` ms) keeps individual proxy HTTP requests bounded while the native bridge transparently loops `wait(handle)` and emits `onUpdate` progress.
- **O2 (`WAIT_TOOL`, `PERMISSION_TOOL`):** Verified as `"wait"` (`proxy.ts`) and `"permission"` (`permission.ts`).
- **O3 (`knowledgeDir`):** Verified `rw` for trusted runs (`harness.ts`, `launch-spec.ts`); `null` for untrusted runs.
- **O4 (`text.delta`):** Verified `boolean` (`harness.ts`).
- **O5 (`modelProxy`):** Verified (`model-proxy.ts`, `claude/src/auth.ts`): accepts both `Authorization: Bearer <runToken>` and `x-api-key: <runToken>` and forwards allowlisted routes (`POST /v1/messages`, `POST /v1/messages/count_tokens`, etc.).

---

## 5. Implementation DAG (Phase 1 → Phase 4)

Parallelism = absence of an edge. Shared-file warnings are explicit. TDD means each slice starts with the listed failing tests. "Vero verifies" = the listed commands/tests, run clean on a fresh checkout.

### Phase 1 — Minimum Viable Harness

```text
S1 protocol+config ──┬─► S2 mapper ─────────┐
                     ├─► S3 policy ─────────┤
S0 probes ───────────┼─► S4 bridge ─────────┼─► S6 runtime ─► S7 sessions/fork/compaction/summary ─┐
                     ├─► S5 providers ──────┘                                                      ├─► S10 e2e + conformance
                     ├─► S8 packaging/probe ───────────────────────────────────────────────────────┤
                     ├─► S9 plugin (polvo-bot repo, against a fake octopi) ────────────────────────┘
                     └─► S11 standalone exec (after S6)
```

| Slice | Owner scope (files; no one else edits them) | Depends on | Tests first | Done when |
|---|---|---|---|---|
| **S0 Probes & go/no-go** | `test/integration/sdk-parity.test.ts`, `docs/research/phase-1-probes.md`, probe fixtures | none | P1–P7, P9–P11 as listed in §4.3 | Probes recorded with verdicts; **Shape B confirmed or §1.3 trigger 1 invoked** (then stop; Iza amends plan). Latency table (SDK vs RPC) in the doc. |
| **S1 Protocol, config, repo move** | `src/protocol/**`, `test/unit/{codec,run-config}.test.ts`, `fixtures/frames/` skeleton, spike → `test/support`/`pi-canary` move, `package.json` scripts, `tsconfig*.json` | none (parallel with S0) | codec: LF-only framing, U+2028 safe, oversize line rejection; schema accepts a full valid config, rejects extra field/`v:2`/relative `cwd` | `pnpm typecheck && pnpm test` green; spike tests still pass from `test/pi-canary/`; `octopi/protocol` exports types + JSON Schema |
| **S2 Event mapper** | `src/runtime/events.ts`, `fixtures/frames/**`, `test/unit/events.test.ts` | S1 (types); P5/P9 fixtures from S0 | golden: prompt→settle, tool turn, bridge hold, denied tool, abort (zero usage), usage cache split, system-message skip, error stop | Every row of §3.5 has a golden; a property test asserts `result` is last and unique; no `pi` import outside type-only |
| **S3 Policy engine** | `src/policy/**`, `test/unit/policy/**` | S1 (config types) | matrix table-driven (every row, both `autonomy` values); symlink escape, `..`, protected path, `ro` root write, unknown tool deny | 100 % of matrix rows covered; fuzz of paths never returns allow for an out-of-root realpath |
| **S4 Polvo bridge** | `src/extension/polvo-bridge/**`, `test/unit/bridge.test.ts`, `test/support/fake-polvo-proxy.ts` (extend) | S1; P6 | discovery fail-fast on 401/unreachable/collision; filtering of `wait`/permission tool; hold loop rounds + `onUpdate`; abort cancels the in-flight `fetch`; error→throw | Spike test 6 assertions re-pass against the new module; `spike/` deleted |
| **S5 Providers** | `src/providers/**`, `test/unit/providers.test.ts`, `test/support/fake-llm.ts` (Anthropic dialect added) | S1; P2 | ModelSpec → registration for openai/anthropic; no token in any file; `auth:none` sends dummy key; cost metadata present | Header/auth assertions per dialect against fakes; `octopi models --json` stable output |
| **S6 Runtime** | `src/runtime/{run,host,jsonl-host,session,prompt,limits,redact,skills}.ts`, `src/cli.ts` (`run`), `test/integration/run.test.ts` | S2, S3, S4, S5, S0 verdicts | e2e via spawning `octopi run` against fake-llm + fake proxy: init-frame handshake, `ready` ordering, gate emits start before ask, abort within grace, limits, redaction, stdout purity, no `HOME/.pi` writes | A real prompt→tool→result run emits the §3.5 frames in order; exit codes match §3.0; `abort` test < `killGraceMs` |
| **S7 Sessions, fork, compaction, summary** | `src/runtime/session.ts` (S6 owns until merged; **serialize after S6**), `test/integration/session.test.ts` | S6; P3 | resume appends to same file; id→file resolution (0/1/2 matches); fork leaves original byte-identical; `purpose:"summary"` has no tools/session; compaction emits `compacted`; prompt-drift log | Cache-prefix test: second request's body begins with the first's whole transcript (spike test 3, ported) |
| **S8 Packaging & `probe`** | `scripts/build-release.sh`, `src/cli.ts` (`probe`, `models` subcommands; **shared file with S6: coordinate via two separate functions in `src/cli/`**), `test/integration/release.test.ts` | S1 | tarball contains pinned node + prod deps, no build scripts executed, `octopi.release.json` matches; `probe --json` shape | Fresh unpack in a clean dir runs `probe` and a fake-LLM `run` with no network except loopback and no write outside run/state dirs |
| **S9 `@polvo/plugin-octopi`** (polvo-bot repo) | plugin package only | S1 (protocol package + fixtures); starts against `test/support/fake-octopi` (replays conformance fixtures) | `buildRunConfig` per `RunRequest` variant (permission/profile/network/autonomy/extraDirs/fork/summary/computer); init frame write; permission bridge; stream-without-result → fatal; capabilities table | Harness v2 conformance suite passes against the fake octopi, then against the real build (after S6/S7/S8) |
| **S10 E2E & conformance (Vero)** | `test/conformance/**`, plugin conformance run | S6, S7, S8, S9 | multi-turn chat with resume, cancel, approval card (`hostPrompts`), computer run incl. git credential broker, delegate hold, read-only refusal, untrusted refusal | Brief's Phase 1 gate: plugin passes `polvo-bot` Harness v2 conformance; P8 verified against a real proxy |
| **S11 Standalone `exec`** | `src/runtime/tty-host.ts`, `src/cli/exec.ts` | S6 | `octopi exec "…" --model-config file` streams text, prompts on TTY, `--events jsonl` emits frames | Works with a local OpenAI-compatible endpoint, no Polvo anywhere |

**Recommended execution order:** (1) S0 and S1 in parallel (two Ayans); (2) S2, S3, S4, S5 in parallel after S1 (and the relevant S0 probe outputs: S2←P5/P9, S4←P6, S5←P2); S8 and S9 also start here; (3) S6 as the join; (4) S7 serialized after S6, S11 alongside S7; (5) S10. **Shared-file warnings:** `src/cli.ts` (S6/S8: keep subcommands in separate modules), `src/runtime/session.ts` (S6 then S7), `test/support/fake-llm.ts` (S5 owns; S4/S6 only read), `package.json` (S1 owns, others add scripts through S1 or a rebase-trivial PR).

### Phase 2 — Native tools, delegation, GitHub experience (all after S10)
- **B1 Prompt guidance:** fill `guidelines.ts` per Polvo tool; measure token cost per tool (P6). Done when a lead run uses `delegate` without any `mcp__polvo__*` text anywhere in frames.
- **B2 Hold UX:** richer `onUpdate` (note text, elapsed) and `update` frames; Done when the approval-gated delegate shows progress in the UI and cancels in < `killGraceMs`.
- **B3 Output shaping:** tool output limits, diff polish, git/GitHub flows, computer + credential broker polish. Independent of B1/B2.
- **B4 Codemode evaluation (opt-in):** adapter flag `packs:[{id:"codemode"}]` only if it passes gate parity: nested calls must carry `parentToolCallId` into the gate. Done when token-savings and approval ergonomics are measured; default stays off.
- Phase gate: lead agent delegates, runs checks, opens a PR; no duplicate rows (`origin:"app"` dedup test).

### Phase 3 — Computer-use packs (after S10; interfaces in §3.8)
- **C1 Pack runtime:** `packs/interface.ts`, `registry.ts`, gate integration for `PackTool.policy`, `dispose` on settle/abort. Tests with a fake pack (effects, `untrustedSafe`, `network:false`, abort cleanup).
- **C2 Browser pack:** headless browser, screenshots as image blocks; `effect:"net"`, `stepKind:"web"`; depends on C1 and P4.
- **C3 Light/dark inspection eval:** local dev server run, screenshots in both schemes. Depends on C2.
- Phase gate: an agent opens a local dev server, inspects UI in light/dark, returns screenshots/findings in a sandboxed run.

### Phase 4 — Trajectories, evals, fine-tuning (D1 can start after S7; D2 after S10)
- **D1 Trajectory exporter** (`src/trajectory/`, `octopi export`): golden sessions → SFT/pairs; redaction fuzz; projection shared with runtime (§3.8).
- **D2 Eval harness** (`evals/`): vitest-evals + Docker arms, frames as observations, fake-LLM CI tier plus real-model tier.
- **D3 Custom provider catalog:** `<stateDir>/octopi/models.json` entries for vLLM/self-hosted checkpoints (no code beyond S5); paired comparison config.
- **D4 Lift report:** baseline vs checkpoint over the Polvo task set. Phase gate: redacted trajectories exported from real runs, a custom checkpoint plugged in, a repeatable lift report.
