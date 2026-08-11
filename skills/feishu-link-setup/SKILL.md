---
name: feishu-link-setup
description: Provision and connect two or more Pi agents through a Feishu/Lark group using one application bot and lark-cli profile per endpoint. Use when setting up pi-feishu-link, choosing a single-machine or multi-machine deployment, creating bot profiles, configuring receive/send permissions, discovering the shared chat and bot Open IDs, generating N endpoint JSONC files and a public pairing manifest, or smoke-testing selected bot-to-bot @ routes.
---

# Feishu Link Setup

Configure N independently identified Pi endpoints without placing Feishu credentials in project files.

## Guardrails

- Never print, persist, copy, or commit an App Secret, access token, refresh token, or lark-cli credential store.
- Never ask the user to paste an App Secret into chat. If non-interactive input is unavoidable, use `--app-secret-stdin`.
- Give every endpoint its own Feishu application/bot identity and lark-cli profile. Never represent multiple agents with one bot identity.
- Address bots with `ou_...` Open IDs. Do not substitute `cli_...` App IDs.
- Keep `allowBots: false`; authenticated peer routing comes only from `peers[].botId` plus the collaboration protocol.
- Use explicit `--profile` on every endpoint-scoped lark-cli call. Bootstrap/global commands (`--version`, `profile list`, `config init`, `auth qrcode`, and `update --check`) are the only exceptions. Do not mutate the global profile with `profile use`.
- Treat every URL emitted during setup as opaque, transient authorization metadata. Show it verbatim only to the current user, pass it to `auth qrcode` as one argv element, and never include it in summaries, generated files, pairing artifacts, or handoff messages.
- Create QR images inside a private temporary directory, render them only to the current user, and remove that directory after the initializer completes or expires. Never create a QR inside a repository or shared workspace.
- Parse CLI JSON locally and disclose only fields required for the current decision. Do not echo full `config init`, `whoami`, chat-list, member-list, or event payloads into progress reports or cross-machine handoffs.
- Before a bounded event smoke test or any real message send, obtain explicit approval for the group, exact content, and sending bot identity.

## 1. Pin lark-cli 1.0.85

Start here even if lark-cli already appears installed.

1. Run `type -a lark-cli` and inspect every candidate with `<absolute-path> --version`.
2. Select an executable whose output is exactly `lark-cli version 1.0.85`.
3. Set `PI_FEISHU_LARK_CLI` to that absolute path for the setup session and for each Pi process.
4. Verify these commands exist:

```bash
"$PI_FEISHU_LARK_CLI" auth qrcode --help
"$PI_FEISHU_LARK_CLI" event schema im.message.receive_v1 --json
"$PI_FEISHU_LARK_CLI" im +messages-send --help
```

Do not rely on the first `lark-cli` in `PATH`; multiple versions may coexist. If candidates exist but none is 1.0.85, run `<absolute-candidate> update --check --json` read-only against the candidate whose installation should be updated. If there is no candidate, skip the update check and propose a pinned installation. Ask before installing or updating because `lark-cli update` is high-risk and changes the global installation. Use it only when the reported target is 1.0.85; otherwise stop and propose an installation-method-specific pin such as `npm install -g @larksuite/cli@1.0.85`, again requiring approval. Re-resolve all candidates and verify the exact version after any change.

## 2. Choose the topology

Ask the user to choose `single-machine` or `multi-machine` unless the deployment is already explicit. Read [references/topologies.md](references/topologies.md) before provisioning profiles.

- `single-machine`: keep all endpoint profiles on one trusted host and run each Pi endpoint as a separate process/session.
- `multi-machine`: distribute endpoints across two or more hosts; each host retains only the App Secrets and profiles for endpoints running there.

Record only non-secret setup values: topology, endpoint-to-host assignment, agent IDs/names/roles, endpoint-local profile names, and desired human prefixes. Use short lowercase protocol IDs and roles, for example `planner`, `builder`, and `reviewer`. Host assignment and profile names remain local and never enter the credential-free pairing manifest.

For multi-machine setup, state which endpoints and commands belong to each host before continuing. If the current agent cannot operate every host, provide labelled command blocks per inaccessible host and pause at checkpoints. Ask operators to return only sanitized public results: CLI version, success/failure, selected `chatId`, and bot `ou_...` IDs. Never ask them to paste initializer output, a setup URL, App Secret, token, credential store, or full `whoami`/chat/member JSON.

## 3. Create one independent profile/app per endpoint

List existing profiles first:

```bash
"$PI_FEISHU_LARK_CLI" profile list
```

Do not overwrite a same-named profile. Ask whether to reuse a verified profile or choose a new name. Keep profile names distinct for all endpoints on the same host.

For single-machine setup, initialize every profile sequentially on the same host. For multi-machine setup, initialize only the profiles assigned to each host. For example:

```bash
"$PI_FEISHU_LARK_CLI" config init --new --name pi-planner --brand feishu --lang zh
"$PI_FEISHU_LARK_CLI" config init --new --name pi-builder --brand feishu --lang zh
"$PI_FEISHU_LARK_CLI" config init --new --name pi-reviewer --brand feishu --lang zh
```

Each command blocks while the user completes browser setup. Handle each one as follows:

1. Start it in a background-capable process and read output until it emits `verification_url`, `verification_uri_complete`, or `console_url`.
2. Copy the URL exactly. Do not decode, re-encode, trim query parameters, or add punctuation.
3. Create a private temporary directory (`mktemp -d`, mode `0700`) outside every repository. Invoke `auth qrcode` with an argument array whose URL element is the exact emitted string and whose working directory is that temporary directory; use a unique relative output filename such as `./pi-planner-setup.png`. Do not interpolate the opaque URL into a shell command.
4. Show the exact clickable URL only in the current private interaction, then render the PNG for the user. Do not repeat either value in later progress summaries.
5. Tell the user to finish the browser flow and wait for confirmation/completion before proceeding.
6. Let the original `config init` process finish; do not start a second initializer against the same profile. Remove the private QR directory and tell the user it was removed.

If `OPENCLAW_HOME` or `HERMES_HOME` makes `config init` refuse, do not append `--force-init` automatically. Explain that it creates a separate application inside an Agent workspace and require explicit confirmation.

Verify each completed profile without exposing credentials:

```bash
"$PI_FEISHU_LARK_CLI" --profile pi-planner whoami
"$PI_FEISHU_LARK_CLI" --profile pi-builder whoami
"$PI_FEISHU_LARK_CLI" --profile pi-reviewer whoami
```

Never run `auth login` for bot identity; bot calls use the application's tenant token.

## 4. Configure every app in the developer console

For each **self-built internal application**:

1. Enable the **Bot** capability.
2. Subscribe to `im.message.receive_v1` using the event/long-connection configuration.
3. Grant these runtime permissions:
   - `im:message:send_as_bot`
   - `im:message.group_at_msg.include_bot:readonly`
4. Grant the minimal discovery permissions required by the following chat-list and bot-list calls, normally `im:chat:read` and `im:chat.members:read`. If the CLI reports a structured missing-scope error, use its exact scope list rather than guessing.
5. Publish a new application version so bot capability, event subscription, permissions, and availability take effect.
6. Add every application bot to the intended group and ensure each can speak.

The `include_bot` receive permission is essential: ordinary group-message permissions exclude messages sent by bots. Bot-to-bot delivery occurs only when the sender explicitly @mentions the receiving bot.

If tenant-admin approval, application availability, publication review, or permission propagation is pending, stop at that checkpoint. Record only the non-sensitive status and resume after the administrator completes it; do not repeatedly recreate the app or profile.

## 5. Select and verify the shared chat

If the user supplies a `chatId`, validate that it starts with `oc_`. Otherwise repeat the joined-group query under every endpoint profile; this example shows one:

```bash
"$PI_FEISHU_LARK_CLI" --profile pi-planner im +chat-list --as bot --page-all --json
```

Ask the user to choose when multiple chats match. The selected `chatId` must appear for every endpoint profile. Then repeat the bot-member query under every endpoint profile; this example shows one:

```bash
"$PI_FEISHU_LARK_CLI" --profile pi-planner im chat.members bots --chat-id oc_xxx --as bot --json
```

**An `ou_...` Open ID identifies an entity only from one application's point of view.** Every endpoint owns a distinct application, so each profile returns a *different* `bot_id` for the same bot — including for the bot that profile owns. An N-endpoint group therefore has N×N bot Open IDs, all distinct, and each endpoint's config may only contain the values its own profile returned. A config populated from another profile's output fails silently: the mention simply never matches and the bot never answers.

So do not collapse the per-profile results. Build a full matrix instead, keyed by (viewing profile, bot), matching `items[].bot_id` to `bot_name` within each profile's own output. Do not infer bot Open IDs from App IDs. If any bot is absent, add it to the group and repeat the read-only checks for every profile.

Obtain the human allowlist separately, and note that it is viewer-scoped in exactly the same way: the operator has a different `ou_...` under each endpoint's application, so one confirmed ID cannot be reused across endpoints. After confirming the group and listener bound, start one bounded `im.message.receive_v1` consumer **per endpoint profile** and ask the operator to truly @mention that endpoint's bot with a unique setup phrase. Read only that event's `sender_id`, confirm it with the operator, and stop the consumer before moving to the next profile. Do not enable user OAuth merely to discover these IDs, and do not print the full event in the final setup summary.

## 6. Generate endpoint configs and pairing manifest

Use [scripts/generate-configs.mjs](scripts/generate-configs.mjs). It accepts only public/local routing metadata, uses Node built-ins, validates IDs, and defaults to a dry run.

Run it first without `--write`:

```bash
node /absolute/path/to/feishu-link-setup/scripts/generate-configs.mjs \
  --topology <chosen-topology> \
  --chat-id oc_xxx \
  --agent 'planner,Planner,pi-planner,ou_planner_by_planner,planner' \
  --agent 'builder,Builder,pi-builder,ou_builder_by_builder,builder' \
  --agent 'reviewer,Reviewer,pi-reviewer,ou_reviewer_by_reviewer,reviewer' \
  --view 'planner:builder=ou_builder_by_planner' \
  --view 'planner:reviewer=ou_reviewer_by_planner' \
  --view 'builder:planner=ou_planner_by_builder' \
  --view 'builder:reviewer=ou_reviewer_by_builder' \
  --view 'reviewer:planner=ou_planner_by_reviewer' \
  --view 'reviewer:builder=ou_builder_by_reviewer' \
  --human-view 'planner=ou_human_by_planner' \
  --human-view 'builder=ou_human_by_builder' \
  --human-view 'reviewer=ou_human_by_reviewer' \
  --output-dir ./feishu-link-pairing
```

Supply `--agent 'id,name,profile,botId,role'` once per endpoint (2-64 entries); values must not contain commas. Its `botId` is the agent's own Open ID **as its own profile reported it**. Supply `--view '<viewer>:<subject>=ou_xxx'` once per ordered pair of distinct agents, transcribing each value from the viewer profile's own output, and `--human-view '<viewer>=ou_xxx'` once per endpoint. The generator refuses to run when a pair is missing, and rejects any Open ID that appears in two viewers' entries because distinct applications never share one. `--human-allowlist` is rejected for the same reason. The former `--agent-a-*`/`--agent-b-*` form remains available only for backward-compatible two-agent invocations, still requires `--view`, and must not be mixed with `--agent`.

Review all N+1 previews. Confirm that every endpoint config contains `identity: "bot"`, `allowBots: false`, the correct local `profile`, its own `agent`, all other N-1 agents in `peers`, and no credentials. Confirm that every `ou_...` in a given endpoint config came from that endpoint's own profile, and that no Open ID appears in two endpoint configs. Confirm that `pairing.public.json` contains all public agent descriptors but no bot Open ID, profile, allowlist, App ID, secret, token, host assignment, or local path.

The preview contains organization metadata (profile names, chat ID, bot IDs, and human allowlist). Keep it in the current private setup interaction, show only the fields needed for review, and do not paste it into public/shared logs. The generator prints basenames rather than absolute output paths.

Prefer a non-empty `--human-allowlist` when people can issue commands in the group. An empty list permits any human member who satisfies the endpoint's prefix rules; peer bots are still restricted independently by `peers[].botId`.

Ask before writing, then rerun the identical command with `--write`. The script refuses existing outputs; use `--force` only after separately confirming the exact N+1 overwrite targets.

Generated files are:

- One `<agent-id>.feishu-link.jsonc` per agent
- `pairing.public.json`

Endpoint files are written mode `0600`; the credential-free pairing manifest is mode `0644`.

Install each endpoint file so that **no two endpoints on one host can resolve to the same config**:

- **Two or more endpoints on this host** — set `PI_FEISHU_CONFIG` to each file's exact absolute path when launching that endpoint, or give every endpoint its own workspace/worktree and install its file there as `feishu-link.jsonc`. State the exact launch command per endpoint.
- **Exactly one endpoint on this host** — any of the workspace root, `.pi/feishu-link.jsonc`, or `~/.pi/agent/feishu-link.jsonc` works.

`~/.pi/agent/feishu-link.jsonc` is machine-wide: every Pi process without its own config resolves to it and adopts the `agent.id` it contains. Never install more than one endpoint there, and never present it as an option for a multi-endpoint host. Two processes that share a working directory have the same problem and can only be separated with `PI_FEISHU_CONFIG`. Endpoints that collide claim the same identity, which breaks peer routing and delegation; each one reports `identity: CONFLICT` in `/feishu-status` once a live process already holds its ID. In multi-machine mode, share the pairing manifest only with intended operators and copy only the matching credential-free endpoint config when needed; “public” means credential-free, not suitable for public internet publication. Never copy lark-cli credentials or the other machine's App Secret/profile store.

## 7. Run approved bounded smoke tests on selected routes

Ask the user to choose a small set of directed edges such as `planner→builder` or the reciprocal pair `planner→builder` and `builder→planner`. Never default to all N×(N-1) pairs. If the user has no preference, propose one representative edge; for broader coverage, propose a directed ring of N edges rather than an all-pairs matrix. Do not start any route that the user did not select.

Before starting listeners or sending anything, present one approval block containing:

- Group name and exact `chatId`.
- The exact selected directed edges.
- Sender and receiver agent names, bot Open IDs, endpoint-local profiles, and owning hosts for every selected edge.
- Exact message for every edge, including the receiver's `<at user_id="ou_...">...</at>` tag.
- Per-edge listener bounds, such as one event or 60 seconds.
- One newly generated exact idempotency key per edge, each at most 50 characters. Never reuse keys from an earlier smoke test.

Do nothing until the user explicitly approves that block.

After approval, test the selected edges sequentially. For each edge, start one bounded consumer under the receiver's profile on the receiver's host and wait for its stderr ready marker. If that host is inaccessible, give its operator the exact bounded command and wait for a sanitized `ready` acknowledgement. This example is only for `planner→builder`:

```bash
"$PI_FEISHU_LARK_CLI" --profile pi-builder event consume im.message.receive_v1 --as bot \
  --jq 'select(.chat_id=="oc_xxx" and .sender_type=="bot" and .sender_id=="ou_planner" and any(.mentions[]?; .id=="ou_builder"))' \
  --max-events 1 --timeout 60s
```

Do not use `--quiet`. After the receiver emits `[event] ready event_key=im.message.receive_v1`, preview that edge's approved send under the sender's profile with `--dry-run`, verify the preview is identical, and then execute the same argv without `--dry-run`:

```bash
"$PI_FEISHU_LARK_CLI" --profile pi-planner im +messages-send --as bot --chat-id oc_xxx \
  --text '<at user_id="ou_builder">Agent</at> [pi-feishu-link setup] planner to builder smoke' \
  --idempotency-key '<approved-unique-a2b-key>' --dry-run
```

Wait for and verify the one event before moving to the next approved edge. Generate a fresh short nonce for every edge and include the resulting keys in the approval block. Use argument arrays rather than shell-concatenating user-provided names, IDs, URLs, or message text. Use the fixed markup-safe mention label `Agent`; routing uses the bot Open ID, not this label.

For each received event, verify:

- `chat_id` equals the approved group.
- `sender_type` is `bot`.
- `sender_id` equals the peer bot Open ID.
- `mentions[].id` contains the receiving bot Open ID.
- `message_id` is present. Record it for this bounded check and confirm the extension—not the one-shot consumer—uses `message_id` for runtime deduplication rather than `event_id`.

Normal `content` is already human-readable; do not apply `fromjson` unless `message_type` is `interactive`.

If `--dry-run` fails before preview because the Keychain is unavailable, stop and report it. Do not run `config init`, `keychain-downgrade`, or any credential migration as an automatic workaround. If no bot event arrives, recheck the `include_bot` permission, published app version, explicit @mention, group membership, and selected profile.

## 8. Launch Pi endpoints

Install the package on each host with `pi install git:github.com/MaxGzLi/pi-feishu-link` (or the reviewed local checkout). Launch each Pi process with the pinned executable and matching endpoint path explicitly set:

```bash
PI_FEISHU_LARK_CLI=/absolute/path/to/lark-cli \
PI_FEISHU_CONFIG=/absolute/path/to/<agent-id>.feishu-link.jsonc \
pi
```

Repeat for every endpoint with its matching config and keep all Pi processes/sessions distinct. Run `/feishu-doctor` and `/feishu-status` in every endpoint; verify the binary version, profile, agent identity, shared chat, N-1 configured peers, and ready state before assigning real work. If any machine cannot load the package or Skill, stop and fix installation there rather than copying another machine's package cache or credentials.
