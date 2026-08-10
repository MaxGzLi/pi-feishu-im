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
    --agent 'planner,Planner,pi-planner,ou_xxx,planner' \\
    --agent 'builder,Builder,pi-builder,ou_yyy,builder' \\
    [--agent 'reviewer,Reviewer,pi-reviewer,ou_zzz,reviewer'] \\
    [options]

Required:
  --topology <value>          single-machine or multi-machine
  --chat-id <oc_xxx>          Shared Feishu group chat ID
  --agent <csv>               Repeat 2-64 times. Fields are:
                              id,name,profile,botId,role
                              Values must not contain commas.

Options:
  --human-allowlist <ids>     Comma-separated human ou_ IDs; repeatable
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

const REPEATABLE_VALUE_OPTIONS = new Set(["agent", "human-allowlist"]);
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
    } else if (key === "human-allowlist") {
      humanAllowlist.push(value);
    } else {
      if (values.has(key)) fail(`--${key} may only be supplied once`);
      values.set(key, value);
    }
  }

  if (force && !write) fail("--force requires --write");
  return { help: false, values, humanAllowlist, agentSpecs, write, force };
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

function publicAgent(agent) {
  return { id: agent.id, name: agent.name, botId: agent.botId, role: agent.role };
}

function peerAgent(agent) {
  return { id: agent.id, name: agent.name, botId: agent.botId };
}

function makeEndpoint({ chatId, self, agents, humanAllowlist, maxPeerHops, autoReplyPeers, maxMessageLen, autoReply }) {
  return {
    chatId,
    prefix: self.prefix,
    identity: "bot",
    profile: self.profile,
    agent: publicAgent(self),
    peers: agents.filter((agent) => agent.id !== self.id).map(peerAgent),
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

function deterministicPairingId(chatId, agents) {
  const canonical = [chatId, ...agents.map((agent) => `${agent.id}:${agent.botId}`).sort()].join("|");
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
  assertUnique(agents, "botId", "bot open_ids");

  const humanAllowlist = [...new Set(
    parsed.humanAllowlist
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => validateOpenId("--human-allowlist entry", value)),
  )];
  const botIds = new Set(agents.map((agent) => agent.botId));
  if (humanAllowlist.some((id) => botIds.has(id))) {
    fail("--human-allowlist is for human open_ids only; peer bot trust comes from peers[].botId");
  }

  const maxPeerHops = parseInteger(values, "max-peer-hops", 4, 1, 16);
  const maxMessageLen = parseInteger(values, "max-message-len", 4000, 1024, 30_000);
  const autoReplyPeers = parseBoolean(values, "auto-reply-peers", true);
  if (!autoReplyPeers) {
    fail("--auto-reply-peers=false is incompatible with peer mode because accepted requests would never receive a terminal response");
  }
  const autoReply = parseBoolean(values, "auto-reply", true);
  const pairingId = validatePairingId(
    optional(values, "pairing-id", deterministicPairingId(chatId, agents)),
  );

  const endpoints = agents.map((self) => ({
    agent: self,
    config: makeEndpoint({
      chatId,
      self,
      agents,
      humanAllowlist,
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
