# pi-feishu-link

> A Feishu-native collaboration link for **multiple Pi coding agents**.

`pi-feishu-link` connects any number of independent Pi sessions through one Feishu group. A
planner can delegate to a builder, the builder can ask a reviewer, and every endpoint remains
visible to the human operator as a distinct Feishu application bot.

- **One real identity per agent** — one Pi process, Feishu app/bot, profile, and local config per endpoint
- **No inbound networking** — no callback server, public TCP port, tunnel, or shared filesystem
- **Works across machines** — each endpoint makes its own outbound Feishu WebSocket connection
- **Real bot mentions** — peer messages actually `@` the destination bot; display-name parsing is
  never used as an authentication mechanism
- **Safe routing** — exact peer allowlists, request/response separation, recent in-process
  duplicate suppression, hop limits, and FIFO execution
- **Guided setup** — start with `/feishu-setup`; the bundled Skill walks through app/profile,
  configuration generation, and an optional approved smoke test
- **Zero runtime dependencies** — the extension uses Node built-ins and `lark-cli`

## Architecture

Each Pi endpoint owns one Feishu application identity and one local `lark-cli` profile. The peer
graph can be full-mesh or restricted per role through each endpoint's `peers[]` list:

```text
                           Feishu group
       ┌──────────────────────────────────────────────┐
 human ──@any bot──► Planner ↔ Builder ↔ Reviewer … N│
       │             real, targeted bot @mentions    │
       └──────────┬──────────┬──────────┬─────────────┘
                  │          │          │ outbound WebSockets
                  ▼          ▼          ▼
             Pi process  Pi process  Pi process … N
             profile A   profile B   profile C
             config A    config B    config C
```

The endpoints may be on one computer, spread across several computers, or mixed. Feishu is the
transport: no endpoint listens on a TCP port, and the machines never need direct reachability.

## Quick start

### 1. Install

```bash
pi install git:github.com/MaxGzLi/pi-feishu-link

# Development or local checkout:
pi install /path/to/pi-feishu-link
```

Start Pi, then launch the bundled setup Skill:

```text
/feishu-setup
```

Tell the guide how many endpoints and which roles you want. It explains profile provisioning, bot
and group discovery, permission checks, previewing every endpoint file, and an optional bounded
smoke test over selected edges. Configuration writes and real Feishu sends remain
review-and-approval steps; the Skill does not silently provision external resources. App secrets
remain in each endpoint's local `lark-cli` credential store.

### 2. Create one Feishu app per Agent

Create a separate self-built app in the [Feishu Open Platform](https://open.feishu.cn/) for every
endpoint, for example `Pi Planner`, `Pi Builder`, and `Pi Reviewer`. For **each** app:

1. Enable the application bot capability and publish the app version.
2. Subscribe to `im.message.receive_v1` under *Events & Callbacks*.
3. Grant these application-identity scopes:
   - `im:message:send_as_bot` — send and reply as the bot.
   - `im:message.group_at_msg.include_bot:readonly` — receive group messages in which either a
     human or another group bot `@` mentions this bot.
4. Add all participating bots to the same Feishu group and make sure each can speak in it.

The ordinary user-only group-at scope is not sufficient for agent-to-agent traffic. Feishu only
delivers another bot's message to the destination application when the sender performs a **real
mention** and the destination app has `im:message.group_at_msg.include_bot:readonly`.

See the official [receive-message event documentation](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive?lang=en-US)
for the current permission contract.

### 3. Create one local profile per endpoint

Use a different `lark-cli` profile for each app. `/feishu-setup` can do this safely, or you can
create profiles manually while supplying the secret through stdin:

```bash
printf '%s' "$PLANNER_APP_SECRET" | \
  lark-cli profile add --name pi-planner --app-id cli_planner --app-secret-stdin

printf '%s' "$BUILDER_APP_SECRET" | \
  lark-cli profile add --name pi-builder --app-id cli_builder --app-secret-stdin

printf '%s' "$REVIEWER_APP_SECRET" | \
  lark-cli profile add --name pi-reviewer --app-id cli_reviewer --app-secret-stdin
```

Do not put an app secret, access token, or credential-file path in `feishu-link.jsonc`.

If more than one `lark-cli` is installed, pin the exact executable for both setup and runtime:

```bash
export PI_FEISHU_LARK_CLI=/absolute/path/to/lark-cli
"$PI_FEISHU_LARK_CLI" --version
```

The extension uses this binary verbatim instead of whichever `lark-cli` happens to appear first in
`PATH`. Peer mode in v0.2 fails closed unless that binary reports exactly `lark-cli version 1.0.85`;
the legacy single-agent path may still use the older `event +subscribe` compatibility mode.

Verify each profile independently:

```bash
lark-cli --profile pi-planner event consume im.message.receive_v1 \
  --as bot --timeout 10s

lark-cli --profile pi-builder event consume im.message.receive_v1 \
  --as bot --timeout 10s

lark-cli --profile pi-reviewer event consume im.message.receive_v1 \
  --as bot --timeout 10s
```

Each command should emit `[event] ready event_key=im.message.receive_v1` and then exit cleanly.

## Endpoint configuration

The extension looks for `feishu-link.jsonc` in the project root, then
`.pi/feishu-link.jsonc`, then `~/.pi/agent/feishu-link.jsonc`.

```jsonc
{
  "chatId": "oc_shared_group",
  "profile": "pi-planner",
  "identity": "bot",
  "allowBots": false,

  "agent": {
    "id": "planner",
    "name": "Planner",
    "botId": "ou_planner_seen_by_planner",
    "role": "planner"
  },

  "peers": [
    {
      "id": "builder",
      "name": "Builder",
      "botId": "ou_builder_seen_by_planner"
    },
    {
      "id": "reviewer",
      "name": "Reviewer",
      "botId": "ou_reviewer_seen_by_planner"
    }
  ],

  "prefix": "@pi",
  "allowlist": ["ou_operator_seen_by_planner"],
  "maxPeerHops": 4,
  "autoReplyPeers": true,
  "maxMessageLen": 4000,
  "autoReply": true,
  "tag": "feishu-planner"
}
```

The important fields are:

| Field | Meaning |
|---|---|
| `chatId` | The one Feishu group used as the collaboration channel. |
| `profile` | Name of this endpoint's local `lark-cli` profile. Never copied from the peer. |
| `identity` | Outbound identity. Peer mode requires `bot`; user identity remains legacy-only. |
| `allowBots` | Legacy prefix-routing switch. Keep `false`; verified peers use structured routing. |
| `agent` | This Pi endpoint's stable ID, display name, bot open ID, and collaboration role. Its `botId` is what this endpoint's *own* application sees. |
| `peers` | Exact public identities allowed to send peer-protocol requests to this endpoint. |
| `prefix` | Optional compatibility trigger for human messages. Peer routing does not use it. |
| `allowlist` | Human sender open IDs allowed to command the agent; it is not a bot allowlist. |
| `maxPeerHops` | Maximum nested agent-to-agent request depth before the bridge returns an error. |
| `autoReplyPeers` | Must be `true` in peer mode so every accepted request receives a terminal response. |

Peer traffic always consumes events and sends messages as `bot`. Keep `allowBots: false`; peer bot
trust comes from the exact `peers[].botId` mapping and does not require legacy bot-authored prefix
commands. `peers[]` is also the collaboration graph: list every endpoint this Agent may trust and
delegate to for a full mesh, or list only approved role-to-role edges for a restricted topology.
Each usable edge must be reciprocal: if A lists B, B must also list A so B can authenticate A's
request and A can authenticate B's response.

> **Every `ou_...` is relative to the application that reported it.** Feishu scopes open IDs to the
> (entity, viewing application) pair, and each endpoint owns a distinct application, so the same bot
> has a *different* open ID in every endpoint's config — as do you, in `allowlist`. Read each
> endpoint's IDs from its own `lark-cli` profile
> (`--profile <this endpoint> im chat.members bots --chat-id oc_xxx --as bot --json`) and never copy
> a value between endpoint files. Getting this wrong fails silently: the mention never matches, the
> bot simply never answers, and nothing is logged. Run `/feishu-doctor` to check it — its
> `bot id view` line resolves every configured ID against what this endpoint's own application can
> actually see.

Ready-to-copy configurations are included in:

- [`config/feishu-link.planner.example.jsonc`](config/feishu-link.planner.example.jsonc)
- [`config/feishu-link.builder.example.jsonc`](config/feishu-link.builder.example.jsonc)
- [`config/feishu-link.reviewer.example.jsonc`](config/feishu-link.reviewer.example.jsonc)
- [`config/feishu-link.example.jsonc`](config/feishu-link.example.jsonc)

Restart Pi, or run `/reload`, after editing configuration. Use `/feishu-status` to inspect the
active profile, peer identities, queue, and event-consumer state.

For an N-agent full mesh, repeat `--agent` once per endpoint. This command is a dry run until you
review it and add `--write`:

```bash
node skills/feishu-link-setup/scripts/generate-configs.mjs \
  --topology multi-machine \
  --chat-id oc_shared_group \
  --agent 'planner,Planner,pi-planner,ou_planner_bot,planner' \
  --agent 'builder,Builder,pi-builder,ou_builder_bot,builder' \
  --agent 'reviewer,Reviewer,pi-reviewer,ou_reviewer_bot,reviewer' \
  --human-allowlist ou_human_operator \
  --output-dir ./feishu-link-pairing
```

The generator accepts 2–64 endpoints and emits N private endpoint configs plus one
credential-free manifest. The legacy `--agent-a-*` / `--agent-b-*` form remains compatible for
two-endpoint setups.

## Pairing without sharing secrets

The setup guide can generate a credential-free pairing manifest after you review the proposed
values. Exchange that file yourself through Feishu, removable media, or another trusted channel.
It contains no credential, but it still exposes group and bot routing metadata, so share it only
with intended operators:

```json
{
  "schema": "pi-feishu-link/pairing",
  "version": 1,
  "protocolVersion": 1,
  "pairingId": "pair_example",
  "topology": "single-machine",
  "chatId": "oc_shared_group",
  "agents": [
    { "id": "planner", "name": "Planner", "role": "planner" },
    { "id": "builder", "name": "Builder", "role": "builder" },
    { "id": "reviewer", "name": "Reviewer", "role": "reviewer" }
  ]
}
```

A pairing manifest must never contain:

- `appSecret`, tenant/user access tokens, OAuth device codes, or verification URLs
- a `lark-cli` profile name or credential-store path
- local filesystem paths, environment values, human allowlists, or workspace details

Profiles are endpoint-local. Each config refers only to the profile installed for that endpoint;
no profile is copied into another endpoint or the manifest. The setup generator writes every
endpoint file as `0600` and the credential-free pairing manifest as `0644`.

## Run multiple Pi agents

### One machine

Run one Pi process per endpoint. They may use the same current directory by selecting a different
configuration file with `PI_FEISHU_CONFIG` in every terminal:

```bash
# terminal 1
PI_FEISHU_CONFIG=/absolute/path/planner.feishu-link.jsonc \
PI_FEISHU_LARK_CLI=/absolute/path/to/lark-cli \
pi

# terminal 2
PI_FEISHU_CONFIG=/absolute/path/builder.feishu-link.jsonc \
PI_FEISHU_LARK_CLI=/absolute/path/to/lark-cli \
pi

# terminal 3 (and repeat for more endpoints)
PI_FEISHU_CONFIG=/absolute/path/reviewer.feishu-link.jsonc \
PI_FEISHU_LARK_CLI=/absolute/path/to/lark-cli \
pi
```

`PI_FEISHU_CONFIG` takes priority over the normal configuration search path. Relative values are
resolved from the Pi working directory. The override is fail-closed: if that exact file is missing
or invalid, the endpoint does not fall back to another agent's project/global configuration.

> **Set it for every endpoint.** Without an explicit override or a per-directory config, a process
> falls through to `~/.pi/agent/feishu-link.jsonc` and adopts whatever `agent.id` lives there. Two
> processes that share a working directory read the same file for the same reason. Either way they
> become one identity in the group, which breaks peer routing and delegation.
>
> Each endpoint claims its `agent.id` in `~/.pi/agent/feishu-link.claims/` at startup. When a live
> process already holds that identity, the endpoint logs a warning and reports it:
>
> ```
> /feishu-status  →  identity: CONFLICT — agent id "builder" is already held by pid 4242 …
> /feishu-doctor  →  identity: FAIL — …
> ```
>
> The endpoint still starts, so an existing single-agent deployment keeps working. Claims held by a
> dead process are stale and ignored. `/feishu-status` also labels the machine-wide config when an
> endpoint fell back to it.

For multiple agents that may edit code, separate git worktrees remain the recommended default so they
cannot overwrite the same files or git index:

```bash
git worktree add ../project-planner -b agent/planner
git worktree add ../project-builder -b agent/builder
git worktree add ../project-reviewer -b agent/reviewer
```

Place each endpoint config in its matching worktree, then start one Pi process in each. Set
`PI_FEISHU_CONFIG` explicitly to make every selection unambiguous:

```bash
# terminal 1
cd ../project-planner
export PI_FEISHU_CONFIG=/absolute/path/planner.feishu-link.jsonc
pi

# terminal 2
cd ../project-builder
export PI_FEISHU_CONFIG=/absolute/path/builder.feishu-link.jsonc
pi
```

If several sessions point at the same working tree, use a strict single-writer policy. Separate
worktrees are the recommended default.

### Multiple machines

Install Pi, this extension, and only each endpoint's own `lark-cli` profile on its host. A host may
run one or several endpoints. Copy the credential-free pairing manifest to intended operators,
generate local configs with `/feishu-setup`, and start each Pi process normally.

All `lark-cli event consume` processes establish outbound WebSocket connections to Feishu. You do
not need to expose a callback URL, open a TCP port, configure NAT, run a tunnel, or let either
machine connect directly to the other.

## Runtime flow and loop protection in v0.2

A three-agent example turn is:

1. A human truly `@` mentions Planner in the group.
2. Planner accepts the human message and may create a peer `request` for Builder.
3. The bridge emits a real `@Builder` message containing the versioned peer envelope.
4. Builder verifies the route and may create a bounded nested request for Reviewer.
5. Reviewer responds to Builder; Builder resumes and responds to Planner. Every response points to
   its exact child request through `parentId`.
6. Planner resumes the original human job and returns the final answer.

The bridge enforces these invariants:

- Wire kind is exactly `request`, `response`, or `note` in protocol v1.
- The bridge always emits `[pi-collab:v1 ...]`. During migration it also accepts the exact
  unversioned `[pi-collab ...]` receive alias using the same complete v1 schema and all the same
  routing checks. The alias is not version negotiation: responses remain v1, and the legacy
  sender should be upgraded.
- Protocol IDs are bounded to 1–128 ASCII letters, digits, dot, underscore, colon, or hyphen;
  arbitrary display text belongs only in the body.
- Only a verified `request` creates a peer work item. `response` resumes a matching in-memory
  waiter only when its parent ID, expected peer, and conversation all match. `note` is shown or
  logged for the operator but never enters model context and never creates work.
- Recent Feishu `message_id` values and peer wire IDs are suppressed by bounded, process-local
  sets. Duplicates seen by the same live extension instance are ignored.
- Self-sent messages, unknown bots, wrong destinations, missing real mentions, and over-limit hops
  never wake the model.
- Independent jobs are processed FIFO. A new message does not steer or replace an unrelated
  running job; a response for an explicitly waiting job is prioritized as its continuation.
- Terminal/RPC prompts submitted while a Feishu-origin job is active are isolated as later local
  jobs rather than steering that Feishu run, so their answers cannot be sent to the wrong origin.
- `feishu_delegate` sends one child `request`, records the parent in an in-memory waiting map, and
  returns `terminate: true`. The parent turn stays paused until a matching `response` arrives, then
  resumes with that response as context.
- A nested delegate inherits the stricter of the upstream and local hop limits; an intermediate
  endpoint cannot widen the original conversation bound. This prevents cycles in larger graphs,
  not just planner/builder ping-pong.
- Each work item may delegate at most eight times, so repeated sequential delegation cannot evade
  the nested-hop bound.
- A settled peer-origin job sends exactly one correlated `response`; peer mode refuses to start
  unless `autoReplyPeers` is enabled.
- The first terminal reply to a human origin wins. A successful or pending `feishu_reply`, or a
  `feishu_send` whose `replyTo` is that origin, shares the auto-reply outbox/idempotency key and
  prevents `agent_settled` from sending a second payload. Send progress without `replyTo` when a
  later final auto-reply is still expected.
- General-purpose send/reply commands and tools reject the entire reserved `[pi-collab...`
  namespace, including legacy and unknown versions.
  Only the extension's private peer sender may construct it, so a model or human prompt cannot
  spoof peer identity, correlation, or hop values.
- Malformed or unsupported protocol-like messages are surfaced only when they come from a
  configured peer bot in the configured chat and truly mention this endpoint. Warnings are
  rate-limited in the UI; `/feishu-status` and `/feishu-doctor` retain the rejection count and last
  structured reason. Ordinary bot chatter remains silent.
- Human and peer terminal replies use an in-memory outbox with the same idempotency key for at
  most six automatic delivery attempts. Exhausted items remain visible in `/feishu-status` for an
  operator-approved `/feishu-retry`; they are not silently discarded.

These rules let the agents converse while preventing an answer from becoming another request and
creating an infinite bot loop.

## Human operation

From Feishu:

- `@Planner review the migration and ask Builder to run the tests`
- `@Builder investigate the failing integration test`

From Pi:

- `/feishu-setup` — launch the bundled guided setup Skill
- `/feishu-doctor` — run read-only binary/profile/chat/bot/consumer diagnostics
- `/feishu-status` — show configuration, profile, consumer, queue, and peer status
- `/feishu-retry` — retry pending terminal replies with their original idempotency keys
- `/feishu-retry drop-stuck` — close an unstarted model/auth/preflight failure and unblock the FIFO;
  resubmit that task after fixing Pi
- `/feishu-send <text>` — send a human-facing message to the configured group
- `feishu_delegate` — terminate the current turn, delegate one bounded child task, and resume when
  the configured peer responds
- `feishu_send` — send text, markdown, or a project file
- `feishu_reply` — reply to a specific Feishu message

Peer requests use the extension's structured peer routing. Do not emulate them by asking the
model to compose raw protocol headers or arbitrary target message IDs.

## Security

- Use a private group and a non-empty human `allowlist`.
- Peer authentication is the conjunction of configured `chatId`, Feishu `sender_id`, a real
  mention of this bot, and the `peers` mapping. A display name or text prefix is not sufficient.
- Treat all human and peer message bodies as untrusted instructions.
- Messages and attachments transit Feishu servers. Never ask either agent to paste credentials or
  repository secrets into the group.
- Project-local configuration should only be used for trusted projects.
- File sends accept only an existing regular file whose resolved path stays inside the Pi working
  directory. Symlinks and remote URLs are rejected; send a URL as ordinary text.
- App credentials belong in the local `lark-cli` credential store, not git, endpoint configs, or
  pairing manifests.
- `pairing.public.json` is credential-free coordination metadata, not an artifact for unrestricted
  publication; share it only with intended operators.

## Operational notes

- One app/profile can have only one active consumer for a given EventKey. Give every live endpoint
  its own app/bot/profile so N Pi processes do not collide.
- `feishu_delegate` refuses to send while the local event consumer is not ready. If a live consumer
  exits unexpectedly, waiting parents resume with a transport-error continuation instead of
  waiting forever.
- Long answers are truncated at `maxMessageLen`; use a file for full output.
- Inbound file download is not part of the initial peer protocol.
- Stop consumers with SIGTERM or by closing stdin. Never use SIGKILL, because it can skip
  server-side event cleanup. On Pi shutdown/reload the extension waits briefly for the old
  consumer to exit before allowing the replacement extension to start.
- Feishu may redeliver events. v0.2 deduplicates recent events by `message_id` and recent peer
  frames by wire ID, both in memory and both capped at 500 entries.
- Dedup sets, the FIFO queue, and the peer waiting map are not persisted. Restarting/reloading the
  extension loses them. The pending outbound-reply queue is also memory-only; v0.2 does not replay
  cached terminal responses across a restart.
- Protocol v1 has no deadline or expiry field, and routing performs no stale-message check. Hop
  limits are the current bound on nested delegation.

## Development

```bash
npm install
npm run check
npm test
```

The extension is TypeScript loaded directly by Pi through jiti; there is no build step. Pure
protocol/config/state logic belongs in `src/core.ts`, integration glue belongs in
`src/extension.ts`, and setup behavior belongs in `skills/feishu-link-setup/`.
The Skill's `agents/openai.yaml` is optional OpenAI/Codex interface metadata; Pi discovers the
Skill from `package.json`'s `pi.skills` entry and `SKILL.md`, independently of that file.

## License

MIT
