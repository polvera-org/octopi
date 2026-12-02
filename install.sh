#!/usr/bin/env bash
# Installs octopi from source: clones (or updates) it, installs its
# dependencies, builds it, and links the `octopi` command.
#
#   curl -fsSL https://raw.githubusercontent.com/polvera-org/octopi/main/install.sh | bash
#
# Settings (environment variables):
#   OCTOPI_REF      branch, tag or commit to install      (default: main)
#   OCTOPI_REPO     git URL or local repository path       (default: https://github.com/polvera-org/octopi.git)
#   OCTOPI_HOME     where octopi lives                     (default: $HOME/.octopi)
#   OCTOPI_BIN_DIR  where the `octopi` command is linked   (default: $HOME/.local/bin)
#
# Needs Node.js >= 22.19 and git. Uses pnpm if installed (version 9 or newer),
# else Corepack's pnpm, else `npx pnpm`. Re-running it updates an existing install.
set -euo pipefail

OCTOPI_REF="${OCTOPI_REF:-main}"
OCTOPI_REPO="${OCTOPI_REPO:-https://github.com/polvera-org/octopi.git}"
OCTOPI_HOME="${OCTOPI_HOME:-$HOME/.octopi}"
OCTOPI_BIN_DIR="${OCTOPI_BIN_DIR:-$HOME/.local/bin}"
PNPM_VERSION="10.30.3"
MIN_NODE="22.19.0"

say() { printf '==> %s\n' "$*"; }
die() {
	printf 'octopi install: %s\n' "$*" >&2
	exit 1
}

# --- prerequisites -----------------------------------------------------------

command -v git >/dev/null 2>&1 || die "git is required (on macOS: xcode-select --install)"
command -v node >/dev/null 2>&1 || die "Node.js >= $MIN_NODE is required (https://nodejs.org, or: brew install node)"

node_version="$(node -p 'process.versions.node')"
if ! node -e '
	const want = process.argv[1].split(".").map(Number);
	const have = process.versions.node.split(".").map(Number);
	for (let i = 0; i < 3; i++) { if (have[i] !== want[i]) process.exit(have[i] > want[i] ? 0 : 1); }
' "$MIN_NODE"; then
	die "Node.js >= $MIN_NODE is required, found $node_version"
fi

# The lockfile is v9: only pnpm 9 or newer can install from it.
MIN_PNPM_MAJOR=9
# Prints why the pnpm run by "$@" cannot be used (nothing, and success, when it can).
pnpm_unusable() {
	local version major
	version="$("$@" --version 2>/dev/null)" || {
		echo "not runnable"
		return 0
	}
	major="${version%%.*}"
	if ! [[ "$major" =~ ^[0-9]+$ ]]; then
		echo "unknown version"
	elif ((major < MIN_PNPM_MAJOR)); then
		echo "older than $MIN_PNPM_MAJOR"
	else
		return 1
	fi
}

PNPM=()
skipped=""
if command -v pnpm >/dev/null 2>&1; then
	if skipped="$(pnpm_unusable pnpm)"; then
		skipped="pnpm on PATH ($skipped)"
	else
		PNPM=(pnpm)
	fi
fi
if [ ${#PNPM[@]} -eq 0 ] && command -v corepack >/dev/null 2>&1 && ! COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm_unusable corepack pnpm >/dev/null; then
	PNPM=(corepack pnpm)
	export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
fi
if [ ${#PNPM[@]} -eq 0 ] && command -v npx >/dev/null 2>&1; then
	PNPM=(npx --yes "pnpm@$PNPM_VERSION")
fi
[ ${#PNPM[@]} -gt 0 ] || die "pnpm >= $MIN_PNPM_MAJOR is required: install it (npm install -g pnpm@$PNPM_VERSION) or use a Node.js that ships corepack or npx"
[ -z "$skipped" ] || say "$skipped cannot read this lockfile; using ${PNPM[*]}"

# --- fetch -------------------------------------------------------------------

mkdir -p "$OCTOPI_HOME"
OCTOPI_HOME="$(cd "$OCTOPI_HOME" && pwd -P)"
APP="$OCTOPI_HOME/app"
MARKER=".octopi-source"

if [ -d "$OCTOPI_REPO" ]; then
	# A local repository (an unpushed checkout, or offline use): export the
	# ref's files with `git archive`. No network and no git transport.
	src="$(cd "$OCTOPI_REPO" && pwd -P)"
	rev="$(git -C "$src" rev-parse --verify --quiet "$OCTOPI_REF^{commit}")" || die "$OCTOPI_REF is not a commit in $src"
	say "Exporting octopi $OCTOPI_REF ($(git -C "$src" rev-parse --short "$rev")) from $src into $APP"
	stage="$(mktemp -d "$OCTOPI_HOME/.stage.XXXXXX")"
	trap 'rm -rf "$stage"' EXIT
	git -C "$src" archive --format=tar "$rev" | tar -x -C "$stage" || die "cannot export $OCTOPI_REF from $src"
	# Keep installed dependencies across updates (pnpm prunes what the lockfile drops).
	[ -d "$APP/node_modules" ] && mv "$APP/node_modules" "$stage/node_modules"
	printf '%s %s\n' "$src" "$rev" >"$stage/$MARKER"
	rm -rf "$APP"
	mv "$stage" "$APP"
	trap - EXIT
else
	say "Fetching octopi $OCTOPI_REF from $OCTOPI_REPO into $APP"
	if [ -e "$APP" ] && [ ! -d "$APP/.git" ]; then
		# Only replace what this installer made.
		[ -f "$APP/$MARKER" ] || die "$APP exists but is not an octopi install; move it away and re-run"
		rm -rf "$APP"
	fi
	if [ ! -d "$APP/.git" ]; then
		git init -q "$APP"
		git -C "$APP" remote add origin "$OCTOPI_REPO"
	else
		git -C "$APP" remote set-url origin "$OCTOPI_REPO"
	fi
	git -C "$APP" fetch -q --depth 1 origin "$OCTOPI_REF" || die "cannot fetch $OCTOPI_REF from $OCTOPI_REPO"
	git -C "$APP" -c advice.detachedHead=false checkout -q --force FETCH_HEAD
	git -C "$APP" clean -q -fdx -e node_modules -e dist
	say "At commit $(git -C "$APP" rev-parse --short HEAD)"
fi

# --- build -------------------------------------------------------------------

say "Installing dependencies (${PNPM[*]})"
(cd "$APP" && "${PNPM[@]}" install --frozen-lockfile --reporter=silent) || die "dependency install failed"

say "Building"
(cd "$APP" && "${PNPM[@]}" run --silent build) || die "build failed"

# --- link and check -----------------------------------------------------------

mkdir -p "$OCTOPI_BIN_DIR"
ln -sfn "$APP/dist/cli.js" "$OCTOPI_BIN_DIR/octopi"
say "Linked $OCTOPI_BIN_DIR/octopi"

probe="$("$OCTOPI_BIN_DIR/octopi" probe --json)" || die "the installed octopi does not run (octopi probe --json failed)"
say "octopi works: $probe"

cat <<EOF

octopi is installed.

EOF
case ":$PATH:" in
*":$OCTOPI_BIN_DIR:"*) ;;
*)
	cat <<EOF
$OCTOPI_BIN_DIR is not on your PATH. Add it (then open a new terminal):

  echo 'export PATH="$OCTOPI_BIN_DIR:\$PATH"' >> ~/.zshrc

EOF
	;;
esac
cat <<EOF
Next steps:
  export ANTHROPIC_API_KEY=...       # or OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY
  octopi                             # interactive TUI in the current folder (/login works too)
  octopi exec "summarize this repo"  # one prompt, answer on stdout
  octopi --help

Update: re-run this installer.
Uninstall: rm -rf "$APP" "$OCTOPI_BIN_DIR/octopi"  ($OCTOPI_HOME/agent keeps your logins and sessions)
EOF
