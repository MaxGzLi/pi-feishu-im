#!/usr/bin/env bash
#
# install.sh — one-shot setup of pi-feishu-link on a new machine.
#
#   Installs (when missing): pi, lark-cli (@larksuite/cli), pi-feishu-link
#   Then asks you to run /feishu-setup inside Pi. The bundled setup Skill
#   guides all requested app/profile setups, pairs the endpoints, selects a group, and
#   writes private endpoint configs without storing app secrets in the project.
#
# Usage:
#   bash <(curl -fsSL https://raw.githubusercontent.com/MaxGzLi/pi-feishu-link/main/scripts/install.sh)
#
#   PI_FEISHU_SOURCE=/absolute/path/to/pi-feishu-link \
#       bash install.sh                                  # custom package source
# Requirements: node + npm (macOS / Linux; on Windows use WSL).
#
set -euo pipefail

C_RESET=$'\033[0m'
C_GREEN=$'\033[32m'
C_YELLOW=$'\033[33m'
C_CYAN=$'\033[36m'
C_RED=$'\033[31m'
info() { printf "${C_CYAN}[setup]${C_RESET} %s\n" "$*"; }
ok()   { printf "${C_GREEN}[ ok ]${C_RESET} %s\n" "$*"; }
warn() { printf "${C_YELLOW}[warn]${C_RESET} %s\n" "$*"; }
fail() { printf "${C_RED}[fail]${C_RESET} %s\n" "$*" >&2; exit 1; }

PI_FEISHU_SOURCE="${PI_FEISHU_SOURCE:-git:github.com/MaxGzLi/pi-feishu-link}"
REQUIRED_LARK_VERSION="1.0.85"
LARK_CLI_BIN=""

# ---------------------------------------------------------------------------
# 0. platform checks
# ---------------------------------------------------------------------------
case "$(uname -s)" in
  Darwin | Linux) ;;
  *) fail "Unsupported OS: $(uname -s) (macOS / Linux only; on Windows use WSL)" ;;
esac
command -v node >/dev/null 2>&1 || fail "node.js is required — install it first (https://nodejs.org), then re-run"
command -v npm  >/dev/null 2>&1 || fail "npm is required — install it first, then re-run"

# ---------------------------------------------------------------------------
# 1. pi
# ---------------------------------------------------------------------------
if command -v pi >/dev/null 2>&1; then
  ok "pi already installed ($(pi --version 2>/dev/null || echo '?'))"
else
  info "installing pi (this can take a minute) …"
  npm install -g --ignore-scripts @earendil-works/pi-coding-agent
  ok "pi installed"
fi

# ---------------------------------------------------------------------------
# 2. lark-cli
# ---------------------------------------------------------------------------
if command -v lark-cli >/dev/null 2>&1; then
  ok "lark-cli already installed ($(lark-cli --version 2>/dev/null || echo '?'))"
else
  info "installing lark-cli (@larksuite/cli) …"
  npm install -g "@larksuite/cli@${REQUIRED_LARK_VERSION}"
  hash -r
  ok "lark-cli installed"
fi

# ---------------------------------------------------------------------------
# 3. lark-cli exact-version discovery
# ---------------------------------------------------------------------------
while IFS= read -r candidate; do
  [ -x "$candidate" ] || continue
  candidate_version="$("$candidate" --version 2>/dev/null || true)"
  if [ "$candidate_version" = "lark-cli version ${REQUIRED_LARK_VERSION}" ]; then
    LARK_CLI_BIN="$candidate"
    break
  fi
done < <(type -a -p lark-cli 2>/dev/null | awk '!seen[$0]++')

if [ -n "$LARK_CLI_BIN" ]; then
  ok "found supported lark-cli: ${LARK_CLI_BIN} (version ${REQUIRED_LARK_VERSION})"
  info "use this for every Pi endpoint: export PI_FEISHU_LARK_CLI=${LARK_CLI_BIN}"
else
  warn "no lark-cli version ${REQUIRED_LARK_VERSION} executable was found in PATH"
  warn "run /feishu-setup for a read-only version audit; approve an install/update only if needed"
  warn "restart Pi after changing lark-cli so the bundled setup Skill is reloaded"
fi

# ---------------------------------------------------------------------------
# 4. pi-feishu-link extension
# ---------------------------------------------------------------------------
if pi list 2>/dev/null | grep -q "pi-feishu-link"; then
  ok "pi-feishu-link already installed"
else
  info "installing pi-feishu-link from ${PI_FEISHU_SOURCE} …"
  pi install "${PI_FEISHU_SOURCE}"
  ok "pi-feishu-link installed"
fi

# ---------------------------------------------------------------------------
# 5. done
# ---------------------------------------------------------------------------
cat <<EOF

${C_GREEN}✔ pi-feishu-link is set up.${C_RESET}

Next steps:
  1. Start pi in your project directory:  cd <project> && pi
  2. Start the guided setup inside Pi:     /feishu-setup
  3. Follow the bot/profile/group pairing checklist
  4. Verify either endpoint with:           /feishu-doctor

Notes:
  • Single-machine mode runs one Pi process and config file per endpoint.
  • Multi-machine mode needs no inbound TCP port; all endpoints connect
    outbound to Feishu and exchange messages through the selected group.
  • App secrets remain in each machine's lark-cli profile. Pairing files contain
    only credential-free chat, agent, and bot Open IDs.
  • Peer mode requires lark-cli ${REQUIRED_LARK_VERSION}. Set PI_FEISHU_LARK_CLI
    to the exact executable shown above before starting each Pi endpoint.
EOF
