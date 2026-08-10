# AGENTS.md — pi-feishu-link

Guidelines for AI agents and humans contributing to this repository.

## Product contract

`pi-feishu-link` is an end-to-end Feishu collaboration link for multiple independent Pi
coding-agent sessions. Two endpoints are the minimum useful example; the supported topology is:

- one Pi process per endpoint;
- one distinct Feishu self-built app/application bot per endpoint;
- one local `lark-cli` profile per app;
- one shared Feishu group;
- real bot-to-bot `@` mentions;
- no inbound TCP listener, callback server, tunnel, or direct machine-to-machine connection.

Both single-machine and multi-machine deployments are first-class. On one machine, multiple
processes may share a cwd by setting different `PI_FEISHU_CONFIG` paths; recommend separate git
worktrees for multiple writers. On multiple machines, each endpoint configures only its own profile and
communicates through its outbound Feishu WebSocket connection.

## Non-negotiable protocol invariants

- Each app subscribes to `im.message.receive_v1` and has
  `im:message.group_at_msg.include_bot:readonly` plus `im:message:send_as_bot`.
- An agent-to-agent message must truly mention the target bot. Never authenticate routing from a
  rendered display name or string prefix.
- Verify the configured chat, `sender_id`, target bot mention, peer ID, destination agent ID,
  protocol version, wire ID, and hop limits before dispatch. The exact unversioned
  `[pi-collab ...]` form is a deprecated receive-only alias for the complete v1 schema; never
  interpret a missing version as the newest version and never emit the alias.
- Only peer `request` messages create new peer work. A `response` may resume the one in-memory job
  waiting on its `parentId` only when the expected peer and conversation also match. Informational
  `note` messages stay out of model context and never become requests.
- Suppress recent duplicate Feishu deliveries by `message_id`, not `event_id`, and recent peer
  frames by wire ID. In v0.2 these are bounded, process-local `RecentSet` instances.
- Independent jobs run FIFO. Do not overwrite a pending reply or steer an unrelated running job.
- The first terminal reply to a human origin wins. An explicit `feishu_reply`, or
  `feishu_send` with `replyTo` equal to that origin, must atomically claim the same outbox and
  idempotency key used by settle-time auto-reply. Pending and delivered claims both suppress a
  second payload; progress sends without `replyTo` do not.
- Interactive, RPC, and extension-injected prompts must not steer a Feishu-origin job; isolate them
  as local work, and bind `before_agent_start` only to the exact current dispatch marker.
- `feishu_delegate` must terminate the current turn, store the parent in the in-memory waiting map,
  and resume that same job only from a `response` whose `parentId` matches the child request ID.
- `maxPeerHops` bounds nested delegation, and a child inherits the stricter upstream/local bound.
  A terminal response does not increment the hop count.
- Keep a separate per-job delegation-count cap so sequential request/response cycles cannot evade
  the nested-hop limit.
- Peer mode requires `autoReplyPeers: true`; accepting a request without a terminal response would
  strand the sender's waiter.
- Bot trust comes from exact `peers[].botId` entries. Do not use the legacy `allowBots` switch for
  peer trust; generated paired configs keep it `false`.
- N-agent topologies are supported. Every permitted collaboration edge must be represented
  reciprocally in the two endpoint configs; generators may default to a full mesh.

## Credential and pairing rules

- `profile` is an endpoint-local `lark-cli` profile name.
- Endpoint config contains `profile`, `agent: { id, name, botId, role }`, `peers[]`,
  `maxPeerHops`, and `autoReplyPeers`.
- Pairing manifest version 1 contains schema/version, `protocolVersion`, `pairingId`, topology,
  shared `chatId`, and public agent descriptors (`id`, `name`, `botId`, `role`).
- Never put app secrets, tokens, OAuth/device codes, verification URLs, profile names, credential
  paths, environment values, human allowlists, or workspace paths in a pairing manifest.
- Never log or print secrets. Feed secrets to `lark-cli` through stdin and leave credential storage
  to `lark-cli`.

## Repo layout

- `src/core.ts` — pure, dependency-free config, event, routing, protocol, dedup, and state-machine
  logic. No Pi imports or I/O; everything here must be unit-testable.
- `src/extension.ts` — Pi extension glue: lifecycle, `lark-cli` subprocesses, in-memory FIFO/waiting
  state, commands, and tools.
- `test/core.test.ts` — unit tests for pure logic, including peer request/response loop protection.
- `test/extension.test.ts` — package-surface and extension guardrail regression tests.
- `config/feishu-link.example.jsonc` — generic endpoint template.
- `config/feishu-link.planner.example.jsonc` — planner endpoint example.
- `config/feishu-link.builder.example.jsonc` — builder endpoint example.
- `config/feishu-link.reviewer.example.jsonc` — reviewer endpoint in the three-agent example.
- `config/pairing-manifest.example.jsonc` — public, secret-free pairing example.
- `skills/feishu-link-setup/` — bundled setup Skill invoked by `/feishu-setup`.

## Conventions

- **Zero runtime dependencies.** Only `node:*` built-ins are allowed in `src/`. Development
  dependencies such as TypeScript and Vitest are fine.
- Type-only imports from `@earendil-works/pi-coding-agent` are erased at runtime by jiti. Do not
  import runtime values from it unless the package contract explicitly requires them.
- Add pure logic to `core.ts` with tests; keep extension glue thin.
- Honor `profile` on every `lark-cli` consume/send/reply invocation. Never switch the user's global
  active profile as a side effect.
- Buffer subprocess stdout/stderr by complete lines; NDJSON and the ready marker may span chunks.
- Start long-running consumers in `session_start` and clean them up in `session_shutdown`.
- Honor `PI_FEISHU_CONFIG` as a fail-closed explicit endpoint-config override (never fall back to
  another config when the requested file is missing or invalid), and
  `PI_FEISHU_LARK_CLI` as the exact executable override.
- Peer mode requires the exact supported `lark-cli` version; do not silently downgrade a paired
  endpoint to the legacy subscriber.
- Stop `lark-cli event consume` with SIGTERM or stdin close, never SIGKILL, so server-side
  subscriptions are cleaned up.
- Extensions must degrade gracefully: never throw out of handlers or break Pi. Log with the
  `[feishu-link]` prefix and expose actionable failures through `/feishu-status`.
- General-purpose send/reply surfaces must reject the entire reserved `[pi-collab` namespace,
  including legacy and unknown versions. Only the internal peer sender may emit a protocol frame.
- File sends must resolve both cwd and target with `realpath`, stay inside cwd, and reject
  symlinks, non-regular files, missing paths, and remote URLs.
- Terminal delivery failures stay in the bounded-attempt, process-local outbox under the same
  idempotency key. Automatic retries must stop well before Feishu's idempotency window; a human
  may explicitly resume them with `/feishu-retry` after correcting the cause.
- Preserve the user's unrelated worktree changes. Multiple live Pi writers should use separate git
  worktrees or an explicit single-writer policy.

## Required test coverage

At minimum, maintain tests for:

- endpoint config and secret-free pairing manifests;
- structural mention validation and exact peer bot-ID matching;
- malformed, wrong-version, spoofed, self-sent, and over-hop messages;
- bounded in-process `message_id` and peer wire-ID duplicate suppression;
- request-only creation of new peer work, response-only waiter resumption, and informational note
  handling;
- FIFO behavior for concurrent human and peer jobs;
- terminating `feishu_delegate`, waiting-map correlation, response continuation, and
  `maxPeerHops` termination;
- stdout/stderr records split across arbitrary subprocess chunks;
- profile isolation in every generated `lark-cli` argument vector;
- graceful SIGTERM shutdown and non-restarting consumer-conflict failures.
- explicit human-origin replies suppressing settle-time auto-reply, including uncertain delivery
  retries with identical payload and idempotency key.

Run:

```bash
npm run check
npm test
```

## Future hardening

The following are desirable but are **not implemented in v0.2** and must not be documented as
current guarantees:

- durable message/wire deduplication across reloads and process restarts;
- persisted FIFO, waiting jobs, outbox state, or cached terminal-response replay;
- protocol deadline/expiry fields and stale-message rejection;
- exactly-once execution across crashes or dedup-window eviction.

Add explicit protocol versioning and migration tests before shipping any of these changes.

## Public surface

- Setup: `/feishu-setup` backed by the bundled setup Skill
- Commands: `/feishu-doctor`, `/feishu-status`, `/feishu-retry`, `/feishu-send`
- Tools: `feishu_delegate`, `feishu_send`, `feishu_reply`
- Config: `feishu-link.jsonc` using the endpoint shape documented in README
- Pairing protocol: `pi-feishu-link/pairing`, version `1`

Do not expose raw peer envelope construction as a general-purpose model tool. Peer requests should
be built from the active job by the extension so models cannot spoof sender, destination,
correlation IDs, hop counts, or arbitrary Feishu reply targets.

## Release

Bump `version` in `package.json`, run `npm run check && npm test`, then `npm publish`. Keep the `pi`
field in `package.json`; it makes `pi install` discover both the extension and bundled resources.
