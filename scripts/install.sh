#!/usr/bin/env bash
#
# install.sh — one-shot setup of pi-feishu-link on a new machine.
#
#   Installs (when missing): pi, lark-cli (@larksuite/cli), pi-feishu-link
#   Then runs an interactive wizard:
#     1. pick the Feishu chat that will be the command channel
#     2. resolve your open_id for the allowlist
#     3. write ~/.pi/agent/feishu-link.jsonc
#     4. smoke-test the event subscription
#
# Usage:
#   bash <(curl -fsSL https://raw.githubusercontent.com/<you>/pi-feishu-link/main/scripts/install.sh)
#
#   PI_FEISHU_SOURCE=git:github.com/<you>/pi-feishu-link \
#       bash install.sh                                  # custom package source
#   PI_FEISHU_CHAT=oc_xxx PI_FEISHU_OPEN_ID=ou_xxx \
#       bash install.sh                                  # skip the wizard (headless)
#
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

PI_FEISHU_SOURCE="${PI_FEISHU_SOURCE:-npm:pi-feishu-link}"
PI_FEISHU_CHAT="${PI_FEISHU_CHAT:-}"
PI_FEISHU_OPEN_ID="${PI_FEISHU_OPEN_ID:-}"
CONFIG_PATH="${HOME}/.pi/agent/feishu-link.jsonc"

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
  ok "lark-cli already installed"
else
  info "installing lark-cli (@larksuite/cli) …"
  npm install -g @larksuite/cli
  ok "lark-cli installed"
fi

# ---------------------------------------------------------------------------
# 3. lark-cli app config (one-time, interactive)
# ---------------------------------------------------------------------------
if lark-cli config show >/dev/null 2>&1; then
  ok "lark-cli app config present"
else
  info "lark-cli has no app config — starting config init."
  info "Open the link / scan the QR code it prints, complete it in the browser,"
  info "then come back here — the command continues automatically."
  lark-cli config init --new
  ok "lark-cli app configured"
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
# 5. channel wizard
# ---------------------------------------------------------------------------
CHAT="$PI_FEISHU_CHAT"
if [ -z "$CHAT" ]; then
  info "chats visible to the bot:"
  if command -v python3 >/dev/null 2>&1; then
    lark-cli im +chat-list --as bot 2>/dev/null \
      | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(1)
chats = data.get("data", {}).get("chats", [])
for i, c in enumerate(chats):
    name = c.get("name") or "(no name)"
    cid = c.get("chat_id", "")
    print("  [%d] %s  %s" % (i, name, cid))
' || warn "could not list chats (is the bot in any chat? see README)"
  else
    lark-cli im +chat-list --as bot 2>/dev/null | grep -E '"(chat_id|name)"' || true
  fi
  read -r -p "Enter the chat_id (oc_xxx) to use as the channel: " CHAT || true
fi
[ -z "$CHAT" ] && fail "no chat_id given — re-run with PI_FEISHU_CHAT=oc_xxx"

# ---------------------------------------------------------------------------
# 6. allowlist (your open_id)
# ---------------------------------------------------------------------------
OPEN_ID="$PI_FEISHU_OPEN_ID"
if [ -z "$OPEN_ID" ]; then
  OPEN_ID="$(lark-cli contact +get-user --as user 2>/dev/null \
    | grep -o '"open_id": *"[^"]*"' | head -1 | sed -E 's/.*"open_id": *"([^"]*)"/\1/' || true)"
  if [ -z "$OPEN_ID" ]; then
    warn "could not auto-resolve your open_id (user auth not set up?)."
    warn "Leaving the allowlist empty works for a private chat, but anyone who"
    warn "can post in the channel would be able to command pi."
    read -r -p "Your Feishu open_id (ou_xxx, empty to skip): " OPEN_ID || true
  else
    ok "resolved your open_id: ${OPEN_ID}"
  fi
fi

# ---------------------------------------------------------------------------
# 7. write config
# ---------------------------------------------------------------------------
mkdir -p "$(dirname "$CONFIG_PATH")"
if [ -f "$CONFIG_PATH" ]; then
  cp "$CONFIG_PATH" "${CONFIG_PATH}.bak.$(date +%s)"
  warn "existing config backed up"
fi
ALLOWLIST="[]"
[ -n "$OPEN_ID" ] && ALLOWLIST="[\"${OPEN_ID}\"]"
cat > "$CONFIG_PATH" <<EOF
{
  "chatId": "${CHAT}",
  "prefix": "@pi",
  "identity": "bot",
  "allowlist": ${ALLOWLIST},
  "allowBots": false,
  "maxMessageLen": 4000,
  "autoReply": true,
  "tag": "feishu-link"
}
EOF
ok "config written to ${CONFIG_PATH}"

# ---------------------------------------------------------------------------
# 8. smoke test
# ---------------------------------------------------------------------------
info "smoke-testing the event subscription (10s) …"
lark-cli event consume im.message.receive_v1 --as bot --timeout 10s --max-events 1 2>&1 \
  | grep -E "\[event\] (ready|exited)" || warn "smoke test produced no ready marker — check lark-cli config"

# ---------------------------------------------------------------------------
# 9. done
# ---------------------------------------------------------------------------
cat <<EOF

${C_GREEN}✔ pi-feishu-link is set up.${C_RESET}

Next steps:
  1. Start pi in your project directory:  cd <project> && pi
  2. In Feishu, send:                      @pi <your task>
  3. Inside pi, check the bridge with:     /feishu-status

Notes:
  • The extension listens for "@pi" commands in chat ${CHAT}
    (allowlist: ${ALLOWLIST})
  • Config lives at ${CONFIG_PATH} — edit and /reload to change it
EOF
