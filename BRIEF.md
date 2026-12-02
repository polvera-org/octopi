# octopi — Brief & Plan

**octopi** is Polvo's own modular coding-agent and computer-use harness, built on top of [`earendil-works/pi`](https://github.com/earendil-works/pi).

Research backing this brief: [`docs/research/pi.md`](docs/research/pi.md) (inspected at `pi` `main` `72115db` / `v1.7.0`, and `polvo-bot` Harness v2).

---

## 1. Goals

1. **First-class `polvo-bot` harness.** Implement every capability of Polvo's Harness v2 contract cleanly, without working around third-party CLI quirks, breaking prompt caches, or translating through ACP.
2. **Native Polvo tools (beyond raw MCP).** Expose Polvo's tools (`delegate`, `search_web`, `ask_web`, GitHub, pages, etc.) as native `pi` tools backed by Polvo's loopback tool proxy — keeping Polvo's host security boundary (grants, approvals, budget, redaction, audit log) while giving the agent unprefixed tool names, Polvo-specific guidance, and a smooth delegation and GitHub workflow.
3. **Modular computer-use foundation.** Start with `pi`'s core coding tools plus Polvo's agent-computer environment (shell, test DB, git credential broker), and make browser/GUI computer-use capabilities pluggable extensions behind the same permission gate.
4. **Stable base for fine-tuning models.** Control the system prompt, tool schemas, session logs (Pi v3 JSONL trees), and eval harness so Polvera can collect clean trajectories, run repeatable benchmarks, and fine-tune models specifically to operate well inside `octopi`.

## 2. Architecture Sketch

**Strategy: wrap and extend `pi` (exact-version pinned), do not fork.** `pi` releases rapidly (six releases in 25 days around `v1.7.0`) and exposes clean extension, provider, tool-override, and RPC/SDK surfaces. Fork only if we later need an in-core enforced sandbox or a custom session format.

```text
polvo-bot (host process)
  ├─ @polvo/plugin-octopi (Harness v2 adapter)
  │     ├── spawns octopi CLI in RPC mode (JSONL duplex over stdin/stdout)
  │     ├── bridges extension_ui_request -> RunPermissions (hostPrompts)
  │     └── maps pi events -> HarnessEvent (text, tool, diff, usage, cost, context, compacted)
  ├─ Tool Proxy (loopback POST /mcp + POST /broker/git-credential)
  └─ Model Proxy (loopback; holds real provider keys host-side)
        ▲
        │ HTTP (Bearer run token)
        ▼
octopi (child process, built on pinned @earendil-works/pi-coding-agent)
  ├─ Core extension: polvo-bridge
  │     ├── Native Polvo tools (pi.registerTool over POST /mcp; handles wait holds)
  │     ├── Policy & permission gate (tool_call hook: read/edit, untrusted, extraDirs/memoryDir, host prompts)
  │     ├── Provider / modelProxy wiring (baseUrl + run token header; custom/fine-tuned endpoints)
  │     └── Hard budget / turn guard + clean system-prompt / per-run context split
  ├─ Optional modules
  │     ├── Codemode (pi-codemode QuickJS-WASM sandbox, opt-in)
  │     └── Computer-use extensions (browser / GUI control, Phase 3)
  └─ Trajectory & eval tooling (Pi v3 JSONL -> redacted SFT/RL datasets + vitest-evals)
```

### Why native tools over raw MCP

`polvo-bot`'s tool proxy is a stateless loopback JSON-RPC endpoint (`POST /mcp`, Bearer run token). `pi` supports Streamable HTTP MCP out of the box, which is great for an initial spike, but bypassing `pi-mcp` with a small native `pi.registerTool` bridge gives us:

- Clean tool names (`delegate` instead of `mcp__polvo__delegate`) and stable schemas for fine-tuning.
- Native handling of Polvo's long-call hold protocol (`wait(handle)` + streaming `onUpdate`), so `delegate` and owner-approval waits feel natural instead of exposing raw `{"status":"pending","handle":"..."}` JSON to the model.
- First-class `promptSnippet` / `promptGuidelines` per Polvo tool and clean `origin: "app"` tagging so Polvo does not render duplicate tool rows.
- Zero security-boundary change: every call still passes through Polvo's engine pipeline on the host.

## 3. Plan to Make `octopi` Real

### Phase 0 — Scaffold & Feasibility Spike
Validate the load-bearing assumptions by actually running `pi` (nothing in `docs/research/pi.md` was executed yet).

- Initialize TypeScript workspace (`package.json`, pinned `@earendil-works/pi-coding-agent`, `pi-ai`, `pi-agent-core`, `tsconfig`, `vitest`).
- Run a minimal script driving `pi --mode rpc` over stdin/stdout: verify streaming deltas, `usage`/`cost`, `abort`, session `resume`/`fork`, and `extension_ui_request`/`response`.
- Smoke-test both `pi-mcp` Streamable HTTP and direct `fetch()` against `polvo-bot`'s `POST /mcp` proxy (verify `initialize`, `tools/list`, `tools/call`, and Bearer auth).
- **Done when:** a runnable spike test passes locally against a mock/local Polvo tool proxy and confirms RPC + extension UI + proxy round-trip with no blockers.

### Phase 1 — Minimum Viable Harness (`octopi` + `@polvo/plugin-octopi`)
Get `octopi` running end-to-end inside `polvo-bot` as a selectable harness.

- Ship the `octopi` CLI wrapper with the `polvo-bridge` extension:
  - Per-run `modelProxy` provider redirection (`baseUrl` + token header) and direct OpenAI/Anthropic-compatible provider support.
  - Permission & policy gate on `tool_call`: enforce `permission: "read"` vs `"edit"`, `profile: "untrusted"`, `network: false`, `autonomy`, and path allowlists covering `workdir`, `extraDirs`, `memoryDir`, and `knowledgeDir`.
  - Prompt cache discipline: `req.instructions` as stable system prompt; `req.context` prepended per turn; `req.skills` materialized into `req.runDir`.
  - Session storage under `req.stateDir/octopi/`, supporting `resume`, `fork`, `compaction: "self"`, and `purpose: "summary"`.
- Build `@polvo/plugin-octopi` in `polvo-bot` using `runHarnessDuplex` over `pi --mode rpc`, mapping events to `HarnessEvent` (including `stepKind` and `HarnessDiff[]`) and bridging `extension_ui_request` to `RunPermissions` (`capabilities.hostPrompts: true`).
- **Done when:** `@polvo/plugin-octopi` passes `polvo-bot`'s Harness v2 conformance suite and completes a real multi-turn coding chat (including resume, cancel, approval card, and computer run with git credential broker).

### Phase 2 — Native Polvo Tools, Delegation & GitHub Experience
Make `octopi` feel noticeably better than generic third-party harnesses inside Polvo.

- Replace raw MCP config with the native `pi.registerTool` bridge over Polvo's loopback proxy (`tools/list` at `session_start`, unprefixed names, custom `promptGuidelines`).
- Add transparent hold/progress handling for `delegate` and approval-gated calls (eliminating manual `wait(handle)` juggling where safe, while still respecting cancellation and timeouts).
- Tune built-in tool output shaping, diffs, and git/GitHub workflows (clean handling of `computer` runs and Polvo's credential broker).
- Evaluate `pi-codemode` (QuickJS-WASM) as an opt-in mode for multi-tool batching; measure token savings vs approval-prompt ergonomics.
- **Done when:** a lead agent running on `octopi` delegates to a specialist, runs checks, and opens a PR cleanly with zero `mcp__polvo__*` noise and no duplicate tool rows in Polvo's UI.

### Phase 3 — Modular Computer-Use Extensions
Extend `octopi` beyond terminal + filesystem into broader computer use.

- Define a small module interface for optional `octopi` capability packs (each registering tools + policy metadata for the `tool_call` gate).
- Build the first computer-use module (browser automation / visual inspection, e.g. headless browser with screenshots returned as image blocks) gated by `network` and `RunPermissions`.
- Keep core coding harness lean: computer-use packs load only when enabled for a run/agent.
- **Done when:** an agent on `octopi` can open a local dev server, inspect rendered UI in light/dark mode, and return screenshots/findings inside a sandboxed run.

### Phase 4 — Trajectories, Evals & Fine-Tuning Loop
Turn `octopi` into Polvera's controlled platform for model post-training.

- Build a trajectory exporter over Pi's v3 JSONL session trees: project through the exact prompt/context hooks used at runtime, strip/redact secrets, and emit clean SFT and preference-pair (branching) datasets.
- Stand up a containerized `vitest-evals` suite (following `pi`'s `packages/evals` pattern) covering real Polvo workflows: repo editing, `delegate`, GitHub PR flow, permission refusals, and tool discipline.
- Wire a custom OpenAI-compatible provider config for fine-tuned / self-hosted checkpoints (vLLM / hosted endpoints) and run paired eval comparisons against frontier baselines.
- **Done when:** we can export redacted trajectories from real `octopi` runs, train/plug in a custom checkpoint, and produce a repeatable lift report on Polvo tasks.

## 4. Open Decisions Before Phase 0

1. **Process boundary (`pi --mode rpc` vs in-process SDK):** `polvo-bot` isolates every run as a child process (`uid` drop, `prlimit`, Sandcrab). Recommendation: `octopi` runs as a child CLI speaking `pi --mode rpc` (or embedding `pi`'s SDK inside the `octopi` binary while still speaking a clean JSONL duplex protocol to `polvo-bot`).
2. **Native tool bridge on day 1 vs MCP first:** MCP (`exposure: "direct"`) is fastest to test in Phase 0; native `pi.registerTool` over `POST /mcp` is small enough (~100 lines) that we can move to it early in Phase 1/2 once the proxy protocol is verified.
3. **Codemode default:** Keep `codemode` **off by default** initially (explicit tool calls are simpler to audit, approve, and use as fine-tuning trajectories); enable opt-in for benchmarking in Phase 2.
4. **Upgrade cadence:** Pin `@earendil-works/pi-*` to an exact release tag (starting at `1.7.0`) and upgrade deliberately behind our conformance + eval suite.
