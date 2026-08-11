# Deployment topologies

Use this reference after choosing `single-machine` or `multi-machine`.

## Invariants

- Give every Pi endpoint a distinct Feishu application bot and lark-cli profile.
- Keep all endpoint bots in the same `oc_...` group.
- Address a peer with its bot `ou_...` Open ID, never its `cli_...` App ID.
- Treat every `ou_...` as valid only inside the application that reported it. Because each endpoint owns a distinct application, the same bot has a different Open ID per endpoint; put only an endpoint's own values in its config, and never copy IDs between endpoints.
- Keep peer trust narrow: `peers[].botId` is authoritative; keep legacy `allowBots` set to `false`.
- Keep credentials in lark-cli storage. Endpoint JSONC and the pairing manifest must never contain an App Secret, access token, or refresh token.
- Select the verified CLI binary with `PI_FEISHU_LARK_CLI`. Do not rely on an ambiguous `PATH`.

## Comparison

| Property | Single machine | Multi machine |
|---|---|---|
| Pi processes | N sessions/processes on one host | N endpoints distributed across two or more hosts |
| lark-cli profiles | All endpoint profiles stored locally | Each host stores only profiles for its local endpoints |
| App Secrets | All remain in the trusted host's lark-cli credential store | Each App Secret remains on its endpoint's owning host |
| Endpoint configs | Install one generated JSONC per Pi process/workspace | Install only the matching endpoint JSONCs on each host |
| Pairing manifest | Keep or share with intended operators as coordination metadata | Share with intended endpoint operators only |
| Event buses | Separate by profile/App ID on one host | Separate by profile/App ID across hosts |

## Artifact boundary

| Artifact | Contents | Handling |
|---|---|---|
| lark-cli profile/credential store | App ID, App Secret, tokens | Secret; never copy, print, commit, or place in generated files |
| `<agent>.feishu-link.jsonc` | Local profile name, group ID, self bot ID, every trusted peer bot ID, optional human allowlist | Mode `0600`; contains no credential, but treat as local configuration because it exposes routing and user IDs |
| `pairing.public.json` | Pairing/protocol versions, topology, group ID, public agent descriptors | Credential-free coordination metadata for intended operators; contains no profile, allowlist, App ID, secret, token, or local path |

Bot Open IDs and chat IDs are not authentication secrets, but they are organization metadata. “Public” means credential-free, not appropriate for unrestricted publication; share the manifest only with intended operators.

## Single-machine layout

Use one independently launched Pi process/session per endpoint; this example has three:

```text
host
├── lark-cli profile: pi-planner  -> Feishu app/bot A
├── lark-cli profile: pi-builder  -> Feishu app/bot B
├── lark-cli profile: pi-reviewer -> Feishu app/bot C
├── workspace-a/feishu-link.jsonc -> planner endpoint config
├── workspace-b/feishu-link.jsonc -> builder endpoint config
└── workspace-c/feishu-link.jsonc -> reviewer endpoint config
```

Run every endpoint-scoped lark-cli operation with an explicit `--profile`; bootstrap/global commands are the exception. Do not use `lark-cli profile use` as shared mutable state. Pass the same verified `PI_FEISHU_LARK_CLI` absolute path into every Pi process environment.

## Multi-machine layout

Provision only locally owned applications on each machine. Any host may own one or more endpoints; this example distributes three endpoints across two hosts:

```text
machine A
├── profiles pi-planner + pi-builder
├── App Secrets A/B (local only)
└── planner + builder endpoint JSONCs

machine B
├── profile pi-reviewer
├── App Secret C (local only)
└── reviewer endpoint JSONC

pairing.public.json <---- credential-free operator handoff ----> all owning hosts
```

Exchange only the values needed by the generator: shared `chatId`, every public agent descriptor and bot Open ID, plus the endpoint-local profile name used in each private config. Generate all endpoint files on one trusted host if convenient, but install only the matching files on each owning host. A profile name in an endpoint config refers to a profile local to that endpoint's host and is omitted from the public manifest.

Never solve a multi-machine setup by copying the lark-cli configuration directory, Keychain material, App Secret, or tokens. If a profile is missing on any host, initialize that host's own app/profile there.

## Choosing a topology

Choose single-machine when every Pi process and application credential is intentionally administered on one trusted host. Choose multi-machine when endpoints run on different hosts or credential isolation is required. Do not silently collapse multiple agents onto one Feishu application: they would share one bot identity and could not be strictly routed by `peers[].botId`.
