# pi-feishu-link

> Run your **Pi** coding agent from **Feishu** IM — like Claude Code on Slack, but Feishu.

Send a message starting with `@pi` in your Feishu chat, and your local Pi session picks it up,
does the work (reads files, edits code, runs commands), and replies the result back to your message.
Your terminal stays the primary workspace; Feishu becomes a remote control in your pocket.

- 🧩 **Zero runtime dependencies** — one TypeScript extension, powered by `lark-cli`
- 📨 **Inbound**: `lark-cli event consume im.message.receive_v1` (real-time websocket push, no polling)
- 📤 **Outbound**: send text / markdown / files; auto-reply to the originating message (threaded)
- 🔐 **Pairing**: no ports, no tunnels — Feishu's app + chat membership *is* the channel; add a sender
  allowlist and command prefix for access control
- 🛡️ **Safe by default**: bot-loop protection, message dedup, graceful degradation, idempotent replies

## How it works

```
Feishu chat                 your machine
┌────────────┐   @pi task   ┌─────────────────────────────────────┐
│  you send  │ ───────────► │ pi (interactive session)            │
│  "@pi …"   │              │   └─ extension (this package)       │
└────────────┘              │        ├─ lark-cli event consume ◄──┼─ watch chat
      ▲                     │        │     (websocket, NDJSON)    │
      │   result reply      │        ├─ pi.sendUserMessage(task)  │  agent works:
      │   (threaded)        │        │     → current session      │  read/edit/bash
└────────────┘              │        └─ agent_settled → reply ◄───┼─ final answer
                            └─────────────────────────────────────┘
```

- **Inbound**: the extension spawns `lark-cli event consume im.message.receive_v1`, waits for the
  `[event] ready` marker on stderr, then reads NDJSON events. Events are filtered by chat id,
  sender allowlist, and command prefix, then injected into the current pi session via
  `pi.sendUserMessage()` (queued as `steer` while pi is busy).
- **Outbound**: when the agent settles, the final assistant text is replied to the originating
  Feishu message (`+messages-reply`, idempotent by message id). The agent can also push
  intermediate updates or files with the `feishu_send` / `feishu_reply` tools.

## Prerequisites

- [pi](https://github.com/earendil-works/pi) `>= 0.74`
- `lark-cli` installed and authenticated (see [lark-shared skill docs](https://github.com/earendil-works/pi-coding-agent/tree/main/docs) for auth setup)
- A Feishu application (bot) that is a member of the channel chat

### Feishu app setup

1. Create an app in the [Feishu Open Platform](https://open.feishu.cn) (or use an existing one).
2. **Bot**: enable the bot capability under *App Features → Bot*.
3. **Event subscription**: add the event `im.message.receive_v1`
   (developer console → *Event & Callback*). `lark-cli event consume` uses the websocket
   connection, so no public callback URL is needed.
4. **Scopes** (console → *Permission*):
   - `im:message.p2p_msg:readonly` (receiving events)
   - `im:message:send_as_bot` / `im:message:send_msg` (sending)
5. Add the bot to the chat you want to use as the channel.

Verify with:

```bash
lark-cli event consume im.message.receive_v1 --as bot --timeout 10s
```

You should see `[event] ready event_key=im.message.receive_v1` and a clean exit.

## Install

```bash
pi install npm:pi-feishu-link   # once published
# or from git / local:
pi install git:github.com/<you>/pi-feishu-link
pi install /path/to/pi-feishu-link
```

### One-shot setup on a new machine

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/<you>/pi-feishu-link/main/scripts/install.sh)
```

The script installs pi, lark-cli, and the extension (when missing), then runs an
interactive wizard: pick the channel chat, resolve your open_id for the allowlist,
writes `~/.pi/agent/feishu-link.jsonc`, and smoke-tests the event subscription.

Useful environment variables:

```bash
PI_FEISHU_SOURCE=git:github.com/<you>/pi-feishu-link bash install.sh   # custom package source
PI_FEISHU_CHAT=oc_xxx PI_FEISHU_OPEN_ID=ou_xxx bash install.sh        # skip the wizard (headless)
```

## Configure

The extension looks for `feishu-link.jsonc` in the project root, `.pi/feishu-link.jsonc`,
then `~/.pi/agent/feishu-link.jsonc`. If none exists, a commented template is written to the
project root on first start.

```jsonc
{
  "chatId": "oc_xxxxxxxx",        // required — the command channel
  "prefix": "@pi",                // messages starting with this trigger pi; "" = everything
  "identity": "bot",              // lark-cli identity: bot | user
  "allowlist": ["ou_xxxx"],       // sender open_ids allowed to command; [] = anyone in chat
  "allowBots": false,             // loop protection
  "maxMessageLen": 4000,          // outbound text truncation
  "autoReply": true,              // reply to the originating message when done
  "tag": "feishu-link"            // status bar label
}
```

Restart pi (or `/reload`) after changing the config. Check the bridge with
`/feishu-status`.

## Usage

**From Feishu:**

- `@pi 帮我看看这个项目的 README` → pi reads and replies
- `@pi 修复 tests 里失败的用例` → pi works and replies the result (threaded reply)
- `@pi` (empty) → pi summarizes the current session state

**From pi:**

- `/feishu-send <text>` — send a message to the channel
- `/feishu-status` — config / connection / counters
- `feishu_send` tool — the agent can push progress, markdown, or project files to the chat
- `feishu_reply` tool — answer the specific Feishu message that triggered the current task

## Security

- Anyone who can post in the channel chat with the prefix can make your pi act. **Use a
  private chat or a group with an `allowlist`.** The allowlist filters by sender `open_id`.
- The bot's event scope is read-only for messages; outbound is only what this extension sends.
- Messages transit Feishu servers — do not command pi to paste secrets into the chat.

## Limitations (v0.1)

- One channel chat per pi session; one outstanding reply slot (newest command wins the reply).
- Long answers are truncated at `maxMessageLen` (send a file for full output).
- Inbound files are not downloaded yet (text extraction works; file download is planned).
- One consumer per EventKey at a time: running two pi sessions with this extension in the
  same lark-cli account may conflict (the second consumer degrades gracefully).

## Development

```bash
npm install
npm test          # vitest
npm run check     # tsc --noEmit
```

The extension is plain TypeScript loaded by pi via jiti — no build step. Pure logic lives in
`src/core.ts` (unit-tested); `src/extension.ts` is the pi glue.

## License

MIT
