# octopi

Polvo's modular coding-agent and computer-use harness, built on pinned [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) (`1.7.0`).

Runs two ways from one binary:
- **Standalone TUI and CLI** (`octopi`, `octopi exec`) on macOS or Linux, with built-in policy gates and modular computer-use packs (`desktop` and `browser`).
- **Polvo host runtime** (`octopi run --config <path>`), speaking the versioned `octopi/1` JSONL duplex protocol for `@polvo/plugin-octopi`.

---

## Install (macOS & Linux)

Requires **Node.js >= 22.19** and **git** (`pnpm` 9 or newer is used if installed; otherwise Corepack or `npx pnpm`).

```bash
curl -fsSL https://raw.githubusercontent.com/polvera-org/octopi/main/install.sh | bash
```

To install from a specific branch (e.g. a PR branch before merge):

```bash
curl -fsSL https://raw.githubusercontent.com/polvera-org/octopi/<branch>/install.sh | OCTOPI_REF=<branch> bash
```

This clones/updates `octopi` into `~/.octopi/app`, builds `dist/`, links `~/.local/bin/octopi`, and verifies `octopi probe --json`. Re-run the same command to update.

Uninstall:

```bash
rm -rf ~/.octopi/app ~/.local/bin/octopi
```

(`~/.octopi/agent` keeps your saved logins, custom `models.json`, and session history.)

---

## Quickstart

Set a provider API key:

```bash
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY
```

Credentials, by mode:
- **Interactive TUI (`octopi`):** an API key from the environment, or run `/login` inside the TUI to save OAuth or API credentials in `~/.octopi/agent`.
- **One-shot CLI (`octopi exec`):** an API key from the environment, or a custom endpoint from `--model-config <file>` or `~/.octopi/agent/models.json`. `/login` credentials are for the TUI only.

### Interactive TUI (default)

```bash
octopi
```

Starts the interactive terminal UI in the current folder (`~/.octopi/agent` holds logins and sessions, isolated from `~/.pi`). Inside the TUI, `/login` configures OAuth/API credentials and `/model` switches models.

Common flags:

```bash
octopi --read-only                  # no edits or shell commands
octopi --autonomy                   # skip approval prompts for gated tools
octopi --untrusted                  # no commands, edits, or network
octopi --no-network                 # disable network tools (including browser pack)
octopi --add-dir ../other-repo      # allow another folder (repeatable)
octopi --pack desktop               # enable only selected packs (repeatable)
octopi --no-packs                   # coding tools only
octopi --model anthropic/claude-sonnet-5-5
octopi --continue                   # resume the latest TUI session
```

### One-shot CLI (`octopi exec`)

```bash
octopi exec "summarize this repository"
octopi exec --read-only "find all TODOs in src/"
octopi exec --continue "now check the tests for the first one"
octopi exec --events jsonl "list the files here"
octopi exec --model-config ./local-vllm.json "explain this diff"
```

Prints the assistant's answer on stdout and compact tool progress on stderr (or raw `octopi/1` frames with `--events jsonl`). Prompts on the terminal for approval-gated actions unless `--autonomy` is set.

### Computer-use packs

Loaded by default in standalone mode (`desktop` + `browser` on macOS; `browser` on Linux). Every pack tool goes through `octopi`'s policy gate and cleans up on exit.

- **`desktop` (macOS):** `desktop_screenshot` (returns PNG image blocks via `screencapture`), `desktop_list_apps`, `desktop_open_app`, `desktop_applescript`, `desktop_clipboard_read`, `desktop_clipboard_write`. Requires Screen Recording / Accessibility permissions in macOS System Settings for screenshots and UI scripting.
- **`browser` (macOS & Linux):** lightweight Chrome DevTools Protocol client (Node built-in `WebSocket`, no Playwright download). Auto-detects local Chrome/Chromium/Brave/Edge (or connects via `OCTOPI_BROWSER_CDP_URL`). Tools: `browser_navigate`, `browser_screenshot` (PNG image blocks), `browser_text`, `browser_click`, `browser_type`, `browser_eval`.

---

## Polvo runtime & utilities

```bash
octopi probe --json                 # versions: octopi, protocol, pi, node
octopi models --json                # model catalog (default + optional user models.json)
octopi run --config <run-config>    # single-run octopi/1 JSONL duplex protocol for polvo-bot
```

In `octopi run` mode, secrets (`modelToken`, `mcpToken`) are accepted only in the stdin `init` frame (never on `argv`, `env`, or disk) and are redacted from outbound frames, stderr, and persisted sessions.

---

## Development

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
```

## Architecture & docs

- [`BRIEF.md`](BRIEF.md) — goals and phased plan
- [`docs/plans/architecture.md`](docs/plans/architecture.md) — Shape B blueprint, frozen `octopi/1` contracts, and implementation DAG
- [`docs/research/pi.md`](docs/research/pi.md) — static analysis of `earendil-works/pi` and Polvo Harness v2 fit
- [`docs/research/phase-0-spike.md`](docs/research/phase-0-spike.md) — Phase 0 RPC & proxy spike findings
- [`docs/research/phase-1-probes.md`](docs/research/phase-1-probes.md) — S0 SDK parity & TUI probe findings
