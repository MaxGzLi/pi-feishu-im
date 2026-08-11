#!/usr/bin/env node

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import process from "node:process";

const HELP = `generate-configs.mjs

Generate N pi-feishu-link endpoint configs plus a public pairing manifest.
The default is a dry run: nothing is written unless --write is present.

Usage:
  node generate-configs.mjs \\
    --topology single-machine|multi-machine \\
    --chat-id oc_xxx \\
    --agent 'planner,Planner,pi-planner,ou_planner_self,planner' \\
    --agent 'builder,Builder,pi-builder,ou_builder_self,builder' \\
    --view 'planner:builder=ou_builder_seen_by_planner' \\
    --view 'builder:planner=ou_planner_seen_by_builder' \\
    [--human-view 'planner=ou_human_seen_by_planner'] \\
    [options]

Feishu scopes every open_id to the (entity, viewing application) pair, and this
tool gives each endpoint its own application. The same bot therefore has a
different ou_ ID in every endpoint's view. Query group membership once per
lark-cli profile and transcribe the values that profile itself returns; never
reuse one profile's IDs in another endpoint's config.

Required:
  --topology <value>          single-machine or multi-machine
  --chat-id <oc_xxx>          Shared Feishu group chat ID
  --agent <csv>               Repeat 2-64 times. Fields are:
                              id,name,profile,botId,role
                              botId is the agent's own open_id as seen by its
                              OWN application. Values must not contain commas.
  --view <viewer:subject=ou_> Repeat once per ordered pair of distinct agents:
                              the subject's open_id as the viewer's application
                              sees it.

Options:
  --human-view <viewer=ids>   Comma-separated human ou_ IDs as the viewer's
                              application sees them; repeat once per endpoint
  --human-allowlist <ids>     Rejected. An open_id is viewer-specific, so a
                              single global list cannot be right; use --human-view
  --max-peer-hops <n>         Peer protocol hop cap (default: 4; range: 1-16)
  --max-message-len <n>       Outbound text cap (default: 4000; range: 1024-30000)
  --auto-reply-peers <bool>   Must be true for peer mode (default: true)
  --auto-reply <bool>         true or false (default: true)
  --pairing-id <id>           Public pairing ID (default: deterministic hash)
  --output-dir <path>         Output directory (default: ./feishu-link-pairing)
  --write                     Write N+1 files; otherwise preview only
  --force                     Overwrite the N+1 known outputs; requires --write
  -h, --help                  Show this help

Legacy compatibility:
  The former --agent-a-* and --agent-b-* options are still accepted for exactly
  two agents. Do not combine them with --agent.

Outputs:
  <agent-id>.feishu-link.jsonc  (one per agent; 0600 endpoint-local metadata)
  pairing.public.json           (one manifest; 0644 credential-free metadata)
`;

const VALUE_OPTIONS = new Set([
  "topology",
  "chat-id",
  "agent-a-id",
  "agent-a-name",
  "agent-a-profile",
  "agent-a-bot-id",
  "agent-a-role",
  "agent-a-prefix",
  "agent-a-tag",
  "agent-b-id",
  "agent-b-name",
  "agent-b-profile",
  "agent-b-bot-id",
  "agent-b-role",
  "agent-b-prefix",
  "agent-b-tag",
  "max-peer-hops",
  "max-message-len",
  "auto-reply-peers",
  "auto-reply",
  "pairing-id",
  "output-dir",
]);

const REPEATABLE_VALUE_OPTIONS = new Set(["agent", "human-allowlist", "view", "human-view"]);
const LEGACY_AGENT_OPTIONS = new Set([
  "agent-a-id",
  "agent-a-name",
  "agent-a-profile",
  "agent-a-bot-id",
  "agent-a-role",
  "agent-a-prefix",
  "agent-a-tag",
  "agent-b-id",
  "agent-b-name",
  "agent-b-profile",
  "agent-b-bot-id",
  "agent-b-role",
  "agent-b-prefix",
  "agent-b-tag",
]);

function fail(message) {
  process.stderr.write(`error: ${message}\nRun with --help for usage.\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const values = new Map();
  const humanAllowlist = [];
  const agentSpecs = [];
  const viewSpecs = [];
  const humanViewSpecs = [];
  let write = false;
  let force = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg === "--write") {
      if (write) fail("--write may only be supplied once");
      write = true;
      continue;
    }
    if (arg === "--force") {
      if (force) fail("--force may only be supplied once");
      force = true;
      continue;
    }
    if (!arg.startsWith("--")) fail(`unexpected positional argument ${JSON.stringify(arg)}`);

    const equalsAt = arg.indexOf("=");
    const key = arg.slice(2, equalsAt === -1 ? undefined : equalsAt);
    if (!VALUE_OPTIONS.has(key) && !REPEATABLE_VALUE_OPTIONS.has(key)) {
      fail(`unknown option --${key}`);
    }

    let value;
    if (equalsAt !== -1) {
      value = arg.slice(equalsAt + 1);
    } else {
      i += 1;
      value = argv[i];
      if (value === undefined || value.startsWith("--")) fail(`--${key} requires a value`);
    }

    if (key === "agent") {
      agentSpecs.push(value);
    } else if (key === "view") {
      viewSpecs.push(value);
    } else if (key === "human-view") {
      humanViewSpecs.push(value);
    } else if (key === "human-allowlist") {
      humanAllowlist.push(value);
    } else {
      if (values.has(key)) fail(`--${key} may only be supplied once`);
      values.set(key, value);
    }
  }

  if (force && !write) fail("--force requires --write");
  return { help: false, values, humanAllowlist, agentSpecs, viewSpecs, humanViewSpecs, write, force };
}

function required(values, key) {
  const value = values.get(key);
  if (value === undefined || value.trim() === "") fail(`--${key} is required`);
  return value.trim();
}

function optional(values, key, fallback) {
  const value = values.get(key);
  return value === undefined ? fallback : value.trim();
}

function validateText(label, value, max = 80) {
  if (value.length === 0) fail(`${label} must not be empty`);
  if (value.length > max) fail(`${label} must be at most ${max} characters`);
  if (/[\u0000-\u001f\u007f]/u.test(value)) fail(`${label} must not contain control characters`);
  return value;
}

function validateAgentId(label, value) {
  if (!/^[a-z][a-z0-9-]{0,62}$/u.test(value)) {
    fail(`${label} must start with a lowercase letter and contain only lowercase letters, digits, or hyphens`);
  }
  return value;
}

function validateRole(label, value) {
  if (!/^[a-z][a-z0-9-]{0,62}$/u.test(value)) {
    fail(`${label} must start with a lowercase letter and contain only lowercase letters, digits, or hyphens`);
  }
  return value;
}

function validateProfile(label, value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)) {
    fail(`${label} must be 1-64 characters using letters, digits, dot, underscore, or hyphen`);
  }
  return value;
}

function validateChatId(value) {
  if (!/^oc_[A-Za-z0-9_-]{3,128}$/u.test(value)) fail("--chat-id must look like oc_xxx");
  return value;
}

function validateOpenId(label, value) {
  if (!/^ou_[A-Za-z0-9_-]{3,128}$/u.test(value)) fail(`${label} must look like ou_xxx`);
  return value;
}

function parseInteger(values, key, fallback, min, max) {
  const raw = optional(values, key, String(fallback));
  if (!/^[0-9]+$/u.test(raw)) fail(`--${key} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`--${key} must be between ${min} and ${max}`);
  }
  return value;
}

function parseBoolean(values, key, fallback) {
  const raw = optional(values, key, String(fallback));
  if (raw !== "true" && raw !== "false") fail(`--${key} must be true or false`);
  return raw === "true";
}

function makeLegacyAgent(values, side) {
  const prefix = `agent-${side}`;
  const id = validateAgentId(`--${prefix}-id`, required(values, `${prefix}-id`));
  const name = validateText(`--${prefix}-name`, required(values, `${prefix}-name`));
  const profile = validateProfile(`--${prefix}-profile`, required(values, `${prefix}-profile`));
  const botId = validateOpenId(`--${prefix}-bot-id`, required(values, `${prefix}-bot-id`));
  const role = validateRole(`--${prefix}-role`, required(values, `${prefix}-role`));
  const humanPrefix = validateText(
    `--${prefix}-prefix`,
    optional(values, `${prefix}-prefix`, `@${name}`),
    120,
  );
  const tag = validateText(
    `--${prefix}-tag`,
    optional(values, `${prefix}-tag`, `feishu-link:${id}`),
    120,
  );
  return { id, name, profile, botId, role, prefix: humanPrefix, tag };
}

function makeAgentFromSpec(spec, index) {
  const fields = spec.split(",").map((value) => value.trim());
  if (fields.length !== 5 || fields.some((value) => value === "")) {
    fail(`--agent #${index + 1} must contain exactly five non-empty comma-separated fields: id,name,profile,botId,role`);
  }
  const [rawId, rawName, rawProfile, rawBotId, rawRole] = fields;
  const label = `--agent #${index + 1}`;
  const id = validateAgentId(`${label} id`, rawId);
  const name = validateText(`${label} name`, rawName);
  const profile = validateProfile(`${label} profile`, rawProfile);
  const botId = validateOpenId(`${label} botId`, rawBotId);
  const role = validateRole(`${label} role`, rawRole);
  return {
    id,
    name,
    profile,
    botId,
    role,
    prefix: `@${name}`,
    tag: `feishu-link:${id}`,
  };
}

function makeAgents(parsed) {
  const legacyKeys = [...parsed.values.keys()].filter((key) => LEGACY_AGENT_OPTIONS.has(key));
  if (parsed.agentSpecs.length > 0 && legacyKeys.length > 0) {
    fail("do not combine repeatable --agent with legacy --agent-a-* or --agent-b-* options");
  }
  if (parsed.agentSpecs.length > 0) {
    if (parsed.agentSpecs.length < 2 || parsed.agentSpecs.length > 64) {
      fail("--agent must be supplied 2-64 times");
    }
    return parsed.agentSpecs.map(makeAgentFromSpec);
  }
  return [makeLegacyAgent(parsed.values, "a"), makeLegacyAgent(parsed.values, "b")];
}

function assertUnique(agents, property, label) {
  const seen = new Set();
  for (const agent of agents) {
    const value = agent[property];
    if (seen.has(value)) fail(`${label} must be distinct (duplicate: ${value})`);
    seen.add(value);
  }
}

// An open_id identifies an entity only from one application's point of view, and every
// endpoint owns a distinct application. views maps viewer id -> subject id -> open_id;
// an endpoint config may only ever contain IDs drawn from its own viewer row.
function makeViews(agents, viewSpecs) {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const views = new Map(agents.map((agent) => [agent.id, new Map([[agent.id, agent.botId]])]));

  viewSpecs.forEach((spec, index) => {
    const label = `--view #${index + 1}`;
    const equalsAt = spec.indexOf("=");
    if (equalsAt === -1) fail(`${label} must look like viewer:subject=ou_xxx`);
    const pair = spec.slice(0, equalsAt).trim();
    const colonAt = pair.indexOf(":");
    if (colonAt === -1) fail(`${label} must look like viewer:subject=ou_xxx`);
    const viewer = pair.slice(0, colonAt).trim();
    const subject = pair.slice(colonAt + 1).trim();
    const openId = validateOpenId(`${label} open_id`, spec.slice(equalsAt + 1).trim());
    if (!byId.has(viewer)) fail(`${label} viewer ${JSON.stringify(viewer)} is not a configured agent id`);
    if (!byId.has(subject)) fail(`${label} subject ${JSON.stringify(subject)} is not a configured agent id`);
    if (viewer === subject) {
      fail(`${label} must not restate an agent's own open_id; supply that as the botId field of --agent`);
    }
    const view = views.get(viewer);
    if (view.has(subject)) fail(`${label} duplicates ${viewer}:${subject}`);
    view.set(subject, openId);
  });

  const missing = agents.flatMap((viewer) =>
    agents
      .filter((subject) => subject.id !== viewer.id && !views.get(viewer.id).has(subject.id))
      .map((subject) => `${viewer.id}:${subject.id}`),
  );
  if (missing.length > 0) {
    fail(
      `every ordered pair of distinct agents needs a --view entry; ${missing.length} missing: ${missing.join(", ")}. ` +
        "Run the bot-member query once per lark-cli profile and transcribe that profile's own values.",
    );
  }
  return views;
}

function makeHumanViews(agents, humanViewSpecs) {
  const byId = new Set(agents.map((agent) => agent.id));
  const humanViews = new Map(agents.map((agent) => [agent.id, []]));

  humanViewSpecs.forEach((spec, index) => {
    const label = `--human-view #${index + 1}`;
    const equalsAt = spec.indexOf("=");
    if (equalsAt === -1) fail(`${label} must look like viewer=ou_xxx[,ou_yyy]`);
    const viewer = spec.slice(0, equalsAt).trim();
    if (!byId.has(viewer)) fail(`${label} viewer ${JSON.stringify(viewer)} is not a configured agent id`);
    if (humanViews.get(viewer).length > 0) fail(`${label} repeats the ${viewer} view; list every ID in one entry`);
    const ids = [...new Set(spec.slice(equalsAt + 1).split(",").map((value) => value.trim()).filter(Boolean))];
    if (ids.length === 0) fail(`${label} must list at least one open_id`);
    humanViews.set(viewer, ids.map((value) => validateOpenId(`${label} entry`, value)));
  });

  const covered = agents.filter((agent) => humanViews.get(agent.id).length > 0);
  if (covered.length > 0 && covered.length !== agents.length) {
    const missing = agents.map((agent) => agent.id).filter((id) => humanViews.get(id).length === 0);
    fail(`--human-view must cover every endpoint or none; missing ${missing.join(", ")}`);
  }
  return humanViews;
}

// No open_id can legitimately appear in two viewer rows: distinct applications never
// hand out the same ID. A collision means one profile's values were copied to another,
// which would otherwise fail silently at runtime as an unmatched mention.
function assertViewerScopedIds(views, humanViews) {
  const owner = new Map();
  const claim = (openId, viewer, subject) => {
    const previous = owner.get(openId);
    if (previous && previous.viewer !== viewer) {
      fail(
        `open_id ${openId} appears in both the ${previous.viewer} view (as ${previous.subject}) and the ` +
          `${viewer} view (as ${subject}). Each endpoint has its own application, so no open_id can appear ` +
          "in two views; this normally means one profile's values were copied into another endpoint.",
      );
    }
    if (previous) fail(`open_id ${openId} is used for both ${previous.subject} and ${subject} in the ${viewer} view`);
    owner.set(openId, { viewer, subject });
  };

  for (const [viewer, entries] of views) {
    for (const [subject, openId] of entries) claim(openId, viewer, subject);
  }
  for (const [viewer, ids] of humanViews) {
    for (const openId of ids) {
      const previous = owner.get(openId);
      if (previous) {
        fail(
          `human open_id ${openId} in the ${viewer} view already identifies bot ${previous.subject} in the ` +
            `${previous.viewer} view; --human-view is for human open_ids only`,
        );
      }
      claim(openId, viewer, "human");
    }
  }
}

function publicAgent(agent) {
  return { id: agent.id, name: agent.name, role: agent.role };
}

function makeEndpoint({ chatId, self, agents, view, humanAllowlist, maxPeerHops, autoReplyPeers, maxMessageLen, autoReply }) {
  return {
    chatId,
    prefix: self.prefix,
    identity: "bot",
    profile: self.profile,
    agent: { id: self.id, name: self.name, botId: view.get(self.id), role: self.role },
    peers: agents
      .filter((agent) => agent.id !== self.id)
      .map((agent) => ({ id: agent.id, name: agent.name, botId: view.get(agent.id) })),
    maxPeerHops,
    autoReplyPeers,
    allowlist: humanAllowlist,
    allowBots: false,
    maxMessageLen,
    autoReply,
    tag: self.tag,
  };
}

function endpointJsonc(endpoint) {
  return [
    "// Generated by feishu-link-setup/scripts/generate-configs.mjs.",
    "// Contains routing metadata only; lark-cli stores credentials outside this file.",
    `${JSON.stringify(endpoint, null, 2)}\n`,
  ].join("\n");
}

function deterministicPairingId(chatId, views) {
  const canonical = [
    chatId,
    ...[...views]
      .flatMap(([viewer, entries]) => [...entries].map(([subject, openId]) => `${viewer}>${subject}:${openId}`))
      .sort(),
  ].join("|");
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
  return `pair_${digest}`;
}

function validatePairingId(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    fail("--pairing-id must be 1-128 characters using letters, digits, dot, underscore, colon, or hyphen");
  }
  return value;
}

function writeOutputs(outputs, outputDir, force) {
  if (fs.existsSync(outputDir)) {
    const outputDirStat = fs.lstatSync(outputDir);
    if (outputDirStat.isSymbolicLink() || !outputDirStat.isDirectory()) {
      fail(`output path must be a real directory, not a symlink or other file: ${outputDir}`);
    }
  }

  const existing = outputs.filter((output) => fs.existsSync(output.path));
  for (const output of existing) {
    const targetStat = fs.lstatSync(output.path);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      fail(`refusing unsafe overwrite target (must be a regular file, not a symlink): ${output.path}`);
    }
  }
  if (existing.length > 0 && !force) {
    fail(`refusing to overwrite existing file(s): ${existing.map((item) => item.path).join(", ")} (add --force with --write)`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  for (const output of outputs) {
    if (!force) {
      fs.writeFileSync(output.path, output.content, {
        encoding: "utf8",
        flag: "wx",
        mode: output.mode,
      });
      fs.chmodSync(output.path, output.mode);
      continue;
    }

    // Never open an existing force target for writing: that would follow a
    // symlink introduced between validation and write. Replace its directory
    // entry atomically with a newly created same-directory regular file.
    const tempPath = path.join(
      outputDir,
      `.${path.basename(output.path)}.${process.pid}.${Date.now()}.tmp`,
    );
    try {
      fs.writeFileSync(tempPath, output.content, {
        encoding: "utf8",
        flag: "wx",
        mode: output.mode,
      });
      fs.chmodSync(tempPath, output.mode);
      fs.renameSync(tempPath, output.path);
    } finally {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    }
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(HELP);
    return;
  }

  const { values } = parsed;
  const topology = required(values, "topology");
  if (topology !== "single-machine" && topology !== "multi-machine") {
    fail("--topology must be single-machine or multi-machine");
  }

  const chatId = validateChatId(required(values, "chat-id"));
  const agents = makeAgents(parsed);
  assertUnique(agents, "id", "agent IDs");
  assertUnique(agents, "name", "agent names");
  if (topology === "single-machine") {
    assertUnique(agents, "profile", "single-machine lark-cli profiles");
  }
  assertUnique(agents, "botId", "self-view bot open_ids");

  if (parsed.humanAllowlist.length > 0) {
    fail(
      "--human-allowlist cannot be correct: an open_id is scoped to the viewing application, so every endpoint " +
        "sees a different ID for the same person. Use --human-view '<agent-id>=ou_xxx' once per endpoint.",
    );
  }
  const views = makeViews(agents, parsed.viewSpecs);
  const humanViews = makeHumanViews(agents, parsed.humanViewSpecs);
  assertViewerScopedIds(views, humanViews);

  const maxPeerHops = parseInteger(values, "max-peer-hops", 4, 1, 16);
  const maxMessageLen = parseInteger(values, "max-message-len", 4000, 1024, 30_000);
  const autoReplyPeers = parseBoolean(values, "auto-reply-peers", true);
  if (!autoReplyPeers) {
    fail("--auto-reply-peers=false is incompatible with peer mode because accepted requests would never receive a terminal response");
  }
  const autoReply = parseBoolean(values, "auto-reply", true);
  const pairingId = validatePairingId(
    optional(values, "pairing-id", deterministicPairingId(chatId, views)),
  );

  const endpoints = agents.map((self) => ({
    agent: self,
    config: makeEndpoint({
      chatId,
      self,
      agents,
      view: views.get(self.id),
      humanAllowlist: humanViews.get(self.id),
      maxPeerHops,
      autoReplyPeers,
      maxMessageLen,
      autoReply,
    }),
  }));
  const manifest = {
    schema: "pi-feishu-link/pairing",
    version: 1,
    protocolVersion: 1,
    pairingId,
    topology,
    chatId,
    agents: agents.map(publicAgent),
  };

  const outputDir = path.resolve(optional(values, "output-dir", "./feishu-link-pairing"));
  const outputs = [
    ...endpoints.map(({ agent, config }) => ({
      path: path.join(outputDir, `${agent.id}.feishu-link.jsonc`),
      content: endpointJsonc(config),
      mode: 0o600,
    })),
    {
      path: path.join(outputDir, "pairing.public.json"),
      content: `${JSON.stringify(manifest, null, 2)}\n`,
      mode: 0o644,
    },
  ];

  if (!parsed.write) {
    process.stdout.write("DRY RUN — no files written.\n");
    if (new Set(agents.map((agent) => agent.prefix)).size !== agents.length) {
      process.stdout.write("WARNING: multiple endpoints use the same human prefix; rely on explicit bot mentions or choose distinct prefixes.\n");
    }
    for (const output of outputs) {
      process.stdout.write(`\n--- ${path.basename(output.path)} (mode ${output.mode.toString(8)}) ---\n${output.content}`);
    }
    process.stdout.write("\nReview the preview, then rerun the identical command with --write.\n");
    return;
  }

  writeOutputs(outputs, outputDir, parsed.force);
  process.stdout.write(`Wrote ${outputs.length} files:\n${outputs.map((output) => `- ${output.path}`).join("\n")}\n`);
}

main();
