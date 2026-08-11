import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  RecentSet,
  containsPeerProtocolFrame,
  evaluateBotIdViews,
  evaluateIdentityClaim,
  extractCommand,
  formatPeerMessage,
  identityClaimFileName,
  jsoncToJson,
  lastAssistantText,
  neutralizePeerProtocolFrames,
  parseConfig,
  parseEvent,
  parseGroupBotIds,
  parseIdentityClaim,
  parsePeerMessage,
  routePeerMessage,
  shouldHandle,
  stripJsoncComments,
  truncate,
  type FeishuLinkConfig,
  type IdentityClaim,
  type InboundEvent,
  type PeerMessage,
} from "../src/core.ts";

function fixture(name: string): string {
  return readFileSync(new URL(`../config/${name}`, import.meta.url), "utf8");
}

const cfg: FeishuLinkConfig = {
  chatId: "oc_abc",
  profile: "",
  prefix: "@pi",
  identity: "bot",
  allowlist: ["ou_me"],
  allowBots: false,
  maxMessageLen: 4000,
  autoReply: true,
  agent: { id: "", name: "", botId: "", role: "" },
  peers: [],
  maxPeerHops: 4,
  autoReplyPeers: true,
  tag: "feishu-link",
};

describe("stripJsoncComments", () => {
  it("strips line comments outside strings", () => {
    expect(stripJsoncComments('{\n  // hello\n  "a": 1 // trailing\n}')).toBe('{\n  \n  "a": 1 \n}');
  });

  it("strips block comments", () => {
    expect(stripJsoncComments('{ /* block */ "a": 1 }')).toBe('{  "a": 1 }');
  });

  it("keeps slashes inside strings", () => {
    expect(stripJsoncComments('{ "url": "https://x.com//y" }')).toBe('{ "url": "https://x.com//y" }');
  });
});

describe("parseConfig", () => {
  it("parses a valid config", () => {
    const { config, errors } = parseConfig('{ "chatId": "oc_x", "prefix": "!pi", "allowlist": ["ou_a"] }');
    expect(config.chatId).toBe("oc_x");
    expect(config.prefix).toBe("!pi");
    expect(config.allowlist).toEqual(["ou_a"]);
    expect(config.profile).toBe("");
    expect(config.agent).toEqual({ id: "", name: "", botId: "", role: "" });
    expect(config.peers).toEqual([]);
    expect(config.maxPeerHops).toBe(4);
    expect(config.autoReplyPeers).toBe(true);
    expect(errors).toEqual([]);
  });

  it("parses collaboration config", () => {
    const { config, errors } = parseConfig(`{
      "chatId": "oc_team",
      "profile": "planner-profile",
      "allowlist": ["ou_human"],
      "agent": { "id": "planner", "name": "Planner", "botId": "ou_planner", "role": "lead" },
      "peers": [{ "id": "worker", "name": "Worker", "botId": "ou_worker" }],
      "maxPeerHops": 6,
      "autoReplyPeers": false
    }`);
    expect(errors).toEqual([]);
    expect(config.profile).toBe("planner-profile");
    expect(config.agent).toEqual({ id: "planner", name: "Planner", botId: "ou_planner", role: "lead" });
    expect(config.peers).toEqual([{ id: "worker", name: "Worker", botId: "ou_worker" }]);
    expect(config.maxPeerHops).toBe(6);
    expect(config.autoReplyPeers).toBe(false);
  });

  it("reports incomplete and duplicate peer identities", () => {
    const { config, errors } = parseConfig(`{
      "chatId": "oc_team",
      "allowlist": ["ou_human"],
      "peers": [
        { "id": "worker", "name": "Worker", "botId": "ou_worker" },
        { "id": "worker", "name": "Worker 2", "botId": "ou_worker" },
        { "id": "broken" }
      ]
    }`);
    expect(config.peers).toHaveLength(1);
    expect(errors.some((e) => e.includes("requires id and botId"))).toBe(true);
    expect(errors.some((e) => e.includes("agent.id"))).toBe(true);
    expect(errors.some((e) => e.includes("duplicate peer id"))).toBe(true);
    expect(errors.some((e) => e.includes("duplicate peer botId"))).toBe(true);
  });

  it("tolerates comments", () => {
    const { config } = parseConfig('{\n  // the channel\n  "chatId": "oc_y",\n  "identity": "user",\n}');
    expect(config.chatId).toBe("oc_y");
    expect(config.identity).toBe("user");
  });

  it("warns when chatId is missing", () => {
    const { config, errors } = parseConfig("{}");
    expect(config.chatId).toBe("");
    expect(errors.some((e) => e.includes("chatId"))).toBe(true);
  });

  it("warns when allowlist is empty", () => {
    const { errors } = parseConfig('{ "chatId": "oc_x" }');
    expect(errors.some((e) => e.includes("allowlist"))).toBe(true);
  });

  it("rejects invalid JSON gracefully", () => {
    const { config, errors } = parseConfig("{ nope ");
    expect(errors.length).toBeGreaterThan(0);
    expect(config.chatId).toBe("");
  });

  it("rejects non-object roots", () => {
    const { errors } = parseConfig('"just a string"');
    expect(errors.some((e) => e.includes("object"))).toBe(true);
  });

  it("bounds numeric transport settings to safe supported values", () => {
    const { config, errors } = parseConfig(`{
      "chatId": "oc_x",
      "allowlist": ["ou_owner"],
      "maxMessageLen": 9007199254740992,
      "maxPeerHops": 9007199254740992
    }`);
    expect(config.maxMessageLen).toBe(4000);
    expect(config.maxPeerHops).toBe(4);
    expect(errors.some((error) => error.includes("maxMessageLen"))).toBe(true);
    expect(errors.some((error) => error.includes("maxPeerHops"))).toBe(true);
  });
});

describe("shipped collaboration examples", () => {
  it("keeps every endpoint example parseable and warning-free", () => {
    for (const name of [
      "feishu-link.example.jsonc",
      "feishu-link.planner.example.jsonc",
      "feishu-link.builder.example.jsonc",
      "feishu-link.reviewer.example.jsonc",
    ]) {
      const result = parseConfig(fixture(name));
      expect(result.errors, name).toEqual([]);
      expect(result.config.identity, name).toBe("bot");
      expect(result.config.allowBots, name).toBe(false);
    }
  });

  it("keeps the three-agent full mesh complete without sharing open_ids between endpoints", () => {
    const endpoints = ["planner", "builder", "reviewer"].map((id) =>
      parseConfig(fixture(`feishu-link.${id}.example.jsonc`)).config,
    );
    expect(new Set(endpoints.map((endpoint) => endpoint.chatId))).toEqual(new Set(["oc_shared_group"]));

    for (const endpoint of endpoints) {
      const expectedPeers = endpoints
        .filter((candidate) => candidate.agent.id !== endpoint.agent.id)
        .map((candidate) => ({ id: candidate.agent.id, name: candidate.agent.name }));
      expect(endpoint.peers.map(({ id, name }) => ({ id, name }))).toEqual(expectedPeers);
    }

    // Each endpoint owns a distinct Feishu application, and an open_id only means
    // something inside one application's view. A value shared between two endpoint
    // files would therefore be wrong in at least one of them.
    const owners = new Map<string, string>();
    for (const endpoint of endpoints) {
      const ids = [endpoint.agent.botId, ...endpoint.peers.map((peer) => peer.botId), ...endpoint.allowlist];
      for (const id of ids) {
        expect(owners.get(id), `${id} is reused by ${owners.get(id)} and ${endpoint.agent.id}`).toBeUndefined();
        owners.set(id, endpoint.agent.id);
      }
    }
  });

  it("ships a parseable credential-free pairing manifest", () => {
    const raw = fixture("pairing-manifest.example.jsonc");
    const manifest = JSON.parse(jsoncToJson(raw)) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      schema: "pi-feishu-link/pairing",
      version: 1,
      protocolVersion: 1,
    });
    expect(manifest.agents).toHaveLength(3);
    expect(raw).not.toMatch(/"(?:appSecret|accessToken|refreshToken|verificationUri|profile)"\s*:/iu);
  });
});

describe("parseEvent", () => {
  it("maps a receive_v1 event", () => {
    const ev = parseEvent(
      JSON.stringify({
        message_id: "om_1",
        chat_id: "oc_abc",
        chat_type: "group",
        sender_id: "ou_me",
        sender_type: "user",
        message_type: "text",
        content: "@pi hello",
        mentions: [
          "ou_string",
          { id: "ou_object", name: "Object" },
          { id: { open_id: "ou_nested" }, name: "Nested" },
          { open_id: "ou_open" },
          { id: "ou_object" },
          { name: "missing id" },
        ],
        reply_to: "om_0",
        thread_id: "omt_1",
        create_time: "123",
      }),
    );
    expect(ev).not.toBeNull();
    expect(ev!.messageId).toBe("om_1");
    expect(ev!.chatId).toBe("oc_abc");
    expect(ev!.text).toBe("@pi hello");
    expect(ev!.mentions).toEqual(["ou_string", "ou_object", "ou_nested", "ou_open"]);
    expect(ev!.replyTo).toBe("om_0");
    expect(ev!.threadId).toBe("omt_1");
  });

  it("defaults mentions to an empty array", () => {
    const ev = parseEvent('{"message_id":"om_1","content":"hello"}');
    expect(ev?.mentions).toEqual([]);
  });

  it("returns null for non-JSON or missing message_id", () => {
    expect(parseEvent("not json")).toBeNull();
    expect(parseEvent('{"chat_id":"oc_1"}')).toBeNull();
  });
});

describe("shouldHandle", () => {
  const ev = (over: Partial<Parameters<typeof shouldHandle>[0]> = {}) => ({
    messageId: "om_1",
    chatId: "oc_abc",
    chatType: "group",
    senderId: "ou_me",
    senderType: "user",
    messageType: "text",
    text: "@pi hi",
    createTime: "0",
    ...over,
  });

  it("accepts matching chat + allowlisted user", () => {
    expect(shouldHandle(ev(), cfg).ok).toBe(true);
  });

  it("rejects foreign chats", () => {
    expect(shouldHandle(ev({ chatId: "oc_other" }), cfg).ok).toBe(false);
  });

  it("rejects non-allowlisted senders", () => {
    expect(shouldHandle(ev({ senderId: "ou_other" }), cfg).ok).toBe(false);
  });

  it("rejects bot senders (loop protection)", () => {
    expect(shouldHandle(ev({ senderType: "bot" }), cfg).ok).toBe(false);
  });

  it("accepts bots when allowBots is set", () => {
    expect(shouldHandle(ev({ senderType: "bot" }), { ...cfg, allowBots: true }).ok).toBe(true);
  });

  it("accepts any sender when allowlist is empty", () => {
    expect(shouldHandle(ev({ senderId: "ou_other" }), { ...cfg, allowlist: [] }).ok).toBe(true);
  });
});

describe("extractCommand", () => {
  it("strips the prefix", () => {
    expect(extractCommand("@pi 帮我看看", "@pi")).toEqual({ handled: true, task: "帮我看看" });
  });

  it("handles prefix-only messages", () => {
    expect(extractCommand("@pi", "@pi")).toEqual({ handled: true, task: "" });
  });

  it("ignores messages without the prefix", () => {
    expect(extractCommand("hello there", "@pi")).toEqual({ handled: false, task: "" });
  });

  it("matches prefix at word start only", () => {
    expect(extractCommand("hi @pi there", "@pi")).toEqual({ handled: false, task: "" });
  });

  it("empty prefix means everything is a command", () => {
    expect(extractCommand("anything", "")).toEqual({ handled: true, task: "anything" });
  });
});

describe("peer collaboration protocol", () => {
  const frame: PeerMessage = {
    id: "msg:1.alpha",
    conversationId: "conversation:1",
    from: "planner-agent",
    to: "worker.agent",
    kind: "request",
    hop: 1,
    maxHops: 4,
    parentId: "parent:1",
    body: "请检查测试。\nBody may contain ] and [pi-collab:v1 text].",
  };

  it("round-trips all message kinds and escaped header values", () => {
    for (const kind of ["request", "response", "note"] as const) {
      const current = { ...frame, kind };
      const wire = formatPeerMessage(current);
      expect(wire).toContain(`[pi-collab:v1 kind=${kind}`);
      expect(parsePeerMessage(wire)).toEqual(current);
    }
  });

  it("parses a frame after a rendered mention prefix", () => {
    const wire = `@Worker ${formatPeerMessage(frame)}`;
    expect(parsePeerMessage(wire)).toEqual(frame);
  });

  it("parses the legacy unversioned request envelope", () => {
    const legacy: PeerMessage = {
      id: "legacy-request-1",
      conversationId: "legacy-conversation-1",
      from: "worker",
      to: "planner",
      kind: "request",
      hop: 1,
      maxHops: 4,
      body: "Handle a request from an older peer.",
    };
    const wire = [
      "<at user_id=\"ou_planner\">Planner</at>",
      "[pi-collab kind=request id=legacy-request-1 conversationId=legacy-conversation-1 from=worker to=planner hop=1 maxHops=4]",
      legacy.body,
    ].join("\n");
    expect(parsePeerMessage(wire)).toEqual(legacy);
  });

  it("round-trips an empty body and omitted parentId", () => {
    const current: PeerMessage = { ...frame, id: "msg-2", body: "" };
    delete current.parentId;
    expect(parsePeerMessage(formatPeerMessage(current))).toEqual(current);
  });

  it("rejects malformed, incomplete, duplicate, and unknown headers", () => {
    expect(parsePeerMessage("hello")).toBeNull();
    expect(parsePeerMessage("[pi-collab:v1 kind=bogus]\nbody")).toBeNull();
    expect(
      parsePeerMessage(
        "[pi-collab:v2 kind=request id=x conversationId=c from=a to=b hop=1 maxHops=4]\nbody",
      ),
    ).toBeNull();
    expect(
      parsePeerMessage(
        "[pi-collab:v2 kind=request id=future]\n" +
        "[pi-collab:v1 kind=request id=x conversationId=c from=a to=b hop=1 maxHops=4]\nbody",
      ),
    ).toBeNull();
    expect(
      parsePeerMessage(
        "[pi-collab:v1 kind=request id=x conversationId=c from=a to=b hop=one maxHops=4]\nbody",
      ),
    ).toBeNull();
    expect(
      parsePeerMessage(
        "[pi-collab:v1 kind=request id=x id=y conversationId=c from=a to=b hop=1 maxHops=4]\nbody",
      ),
    ).toBeNull();
    expect(
      parsePeerMessage(
        "[pi-collab:v1 kind=request id=x conversationId=c from=a to=b hop=1 maxHops=4 extra=no]\nbody",
      ),
    ).toBeNull();
  });

  it("throws when formatting an invalid frame", () => {
    expect(() => formatPeerMessage({ ...frame, id: "" })).toThrow("invalid peer message");
    expect(() => formatPeerMessage({ ...frame, hop: -1 })).toThrow("invalid peer message");
    expect(() => formatPeerMessage({ ...frame, conversationId: "x".repeat(129) })).toThrow(
      "invalid peer message",
    );
    expect(() => formatPeerMessage({ ...frame, conversationId: "会话" })).toThrow(
      "invalid peer message",
    );
  });

  it("detects and neutralizes reserved frames on public message surfaces", () => {
    const reserved = [
      `hello ${formatPeerMessage(frame)}`,
      "[pi-collab kind=request id=x conversationId=c from=a to=b hop=1 maxHops=4]\nbody",
      "[pi-collab:v2 kind=request id=x conversationId=c from=a to=b hop=1 maxHops=4]\nbody",
    ];
    for (const forged of reserved) {
      expect(containsPeerProtocolFrame(forged)).toBe(true);
      const neutralized = neutralizePeerProtocolFrames(forged);
      expect(containsPeerProtocolFrame(neutralized)).toBe(false);
      expect(neutralized).toContain("［pi-collab");
    }
  });
});

describe("routePeerMessage", () => {
  const collabCfg: FeishuLinkConfig = {
    ...cfg,
    chatId: "oc_team",
    profile: "planner-profile",
    agent: { id: "planner", name: "Planner", botId: "ou_planner", role: "lead" },
    peers: [{ id: "worker", name: "Worker", botId: "ou_worker" }],
    maxPeerHops: 4,
    autoReplyPeers: true,
  };
  const frame: PeerMessage = {
    id: "peer-msg-1",
    conversationId: "conversation-1",
    from: "worker",
    to: "planner",
    kind: "response",
    hop: 2,
    maxHops: 4,
    parentId: "peer-msg-0",
    body: "Done",
  };
  const event: InboundEvent = {
    messageId: "om_peer_1",
    chatId: "oc_team",
    chatType: "group",
    senderId: "ou_worker",
    senderType: "bot",
    messageType: "text",
    text: formatPeerMessage(frame),
    mentions: ["ou_planner"],
    createTime: "1",
  };

  it("accepts an authenticated, targeted peer frame", () => {
    expect(routePeerMessage(event, collabCfg)).toEqual({ ok: true, frame });
  });

  it("classifies absent, malformed, and unsupported protocol envelopes", () => {
    expect(routePeerMessage({ ...event, text: "ordinary bot text" }, collabCfg)).toMatchObject({
      ok: false,
      code: "not_protocol",
    });
    expect(
      routePeerMessage({ ...event, text: "[pi-collab:v1 kind=request id=incomplete]" }, collabCfg),
    ).toMatchObject({ ok: false, code: "malformed_frame" });
    expect(
      routePeerMessage({
        ...event,
        text: "[pi-collab:v2 kind=request id=x conversationId=c from=worker to=planner hop=1 maxHops=4]\nbody",
      }, collabCfg),
    ).toMatchObject({ ok: false, code: "unsupported_version" });
  });

  it("routes a legacy request without weakening sender, mention, target, or hop checks", () => {
    const legacyFrame: PeerMessage = {
      id: "legacy-route-request",
      conversationId: "legacy-route-conversation",
      from: "worker",
      to: "planner",
      kind: "request",
      hop: 1,
      maxHops: 4,
      body: "Route this legacy request safely.",
    };
    const legacyText = (overrides: { to?: string; hop?: number; maxHops?: number } = {}) => [
      "<at user_id=\"ou_planner\">Planner</at>",
      `[pi-collab kind=request id=${legacyFrame.id} conversationId=${legacyFrame.conversationId}` +
        ` from=${legacyFrame.from} to=${overrides.to ?? legacyFrame.to}` +
        ` hop=${overrides.hop ?? legacyFrame.hop} maxHops=${overrides.maxHops ?? legacyFrame.maxHops}]`,
      legacyFrame.body,
    ].join("\n");
    const legacyEvent: InboundEvent = {
      ...event,
      messageId: "om_legacy_route",
      text: legacyText(),
    };

    expect(routePeerMessage(legacyEvent, collabCfg)).toEqual({ ok: true, frame: legacyFrame });

    const wrongSender = routePeerMessage({ ...legacyEvent, senderId: "ou_attacker" }, collabCfg);
    expect(wrongSender).toMatchObject({ ok: false });
    if (!wrongSender.ok) expect(wrongSender.reason).toContain("does not match peer");

    const missingMention = routePeerMessage({ ...legacyEvent, mentions: [] }, collabCfg);
    expect(missingMention).toMatchObject({ ok: false });
    if (!missingMention.ok) expect(missingMention.reason).toContain("does not mention");

    const wrongTarget = routePeerMessage({ ...legacyEvent, text: legacyText({ to: "reviewer" }) }, collabCfg);
    expect(wrongTarget).toMatchObject({ ok: false });
    if (!wrongTarget.ok) expect(wrongTarget.reason).toContain("message target reviewer");

    const excessiveHop = routePeerMessage({
      ...legacyEvent,
      text: legacyText({ hop: 5, maxHops: 4 }),
    }, collabCfg);
    expect(excessiveHop).toMatchObject({ ok: false });
    if (!excessiveHop.ok) expect(excessiveHop.reason).toContain("exceeds frame maxHops");
  });

  it("routes any explicitly configured peer in an N-agent topology", () => {
    const reviewerFrame: PeerMessage = {
      ...frame,
      id: "peer-msg-reviewer",
      from: "reviewer",
      body: "Reviewed",
    };
    const result = routePeerMessage(
      {
        ...event,
        messageId: "om_peer_reviewer",
        senderId: "ou_reviewer",
        text: formatPeerMessage(reviewerFrame),
      },
      {
        ...collabCfg,
        peers: [...collabCfg.peers, { id: "reviewer", name: "Reviewer", botId: "ou_reviewer" }],
      },
    );
    expect(result).toEqual({ ok: true, frame: reviewerFrame });
  });

  it("rejects a frame from the wrong chat or a human sender", () => {
    const wrongChat = routePeerMessage({ ...event, chatId: "oc_other" }, collabCfg);
    expect(wrongChat.ok).toBe(false);
    const human = routePeerMessage({ ...event, senderType: "user" }, collabCfg);
    expect(human.ok).toBe(false);
  });

  it("rejects a forged peer id and an unknown peer", () => {
    const forged = routePeerMessage({ ...event, senderId: "ou_attacker" }, collabCfg);
    expect(forged).toMatchObject({ ok: false });

    const unknownFrame = { ...frame, from: "stranger" };
    const unknown = routePeerMessage({ ...event, text: formatPeerMessage(unknownFrame) }, collabCfg);
    expect(unknown).toMatchObject({ ok: false });
  });

  it("rejects the wrong target and self-authored frames", () => {
    const wrongTarget = { ...frame, to: "another-agent" };
    expect(routePeerMessage({ ...event, text: formatPeerMessage(wrongTarget) }, collabCfg)).toMatchObject({ ok: false });

    const selfFrame = { ...frame, from: "planner" };
    const selfCfg = {
      ...collabCfg,
      peers: [...collabCfg.peers, { id: "planner", name: "Planner", botId: "ou_planner" }],
    };
    expect(
      routePeerMessage(
        { ...event, senderId: "ou_planner", text: formatPeerMessage(selfFrame) },
        selfCfg,
      ),
    ).toMatchObject({ ok: false });

    const localBot = routePeerMessage({ ...event, senderId: "ou_planner" }, collabCfg);
    expect(localBot).toMatchObject({ ok: false });
    if (!localBot.ok) expect(localBot.reason).toContain("local bot");
  });

  it("rejects a peer message that does not mention this bot", () => {
    const result = routePeerMessage({ ...event, mentions: [] }, collabCfg);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.reason).toContain("does not mention");
  });

  it("rejects both sender-declared and locally configured hop overruns", () => {
    const declaredOverrun = { ...frame, hop: 3, maxHops: 2 };
    const declared = routePeerMessage({ ...event, text: formatPeerMessage(declaredOverrun) }, collabCfg);
    expect(declared).toMatchObject({ ok: false });
    if (!declared.ok) expect(declared.reason).toContain("frame maxHops");

    const localOverrun = { ...frame, hop: 5, maxHops: 8 };
    const local = routePeerMessage({ ...event, text: formatPeerMessage(localOverrun) }, collabCfg);
    expect(local).toMatchObject({ ok: false });
    if (!local.ok) expect(local.reason).toContain("configured maxPeerHops");
  });

  it("rejects peer routing when local identity or chat is not configured", () => {
    expect(routePeerMessage(event, { ...collabCfg, chatId: "" })).toMatchObject({ ok: false });
    expect(
      routePeerMessage(event, {
        ...collabCfg,
        agent: { ...collabCfg.agent, botId: "" },
      }),
    ).toMatchObject({ ok: false });
  });
});

describe("truncate", () => {
  it("keeps short text", () => {
    expect(truncate("abc", 10)).toBe("abc");
  });

  it("truncates long text with a note", () => {
    const t = truncate("a".repeat(50), 10);
    expect(t).toHaveLength(10);
    expect(t.endsWith("…")).toBe(true);
  });

  it("keeps the truncation marker within a larger exact budget", () => {
    const t = truncate("a".repeat(100), 30);
    expect(t).toHaveLength(30);
    expect(t).toContain("truncated");
  });
});

describe("lastAssistantText", () => {
  const entry = (role: string, content: unknown) => ({ type: "message", id: role, message: { role, content } });

  it("returns the last assistant text", () => {
    const entries = [
      entry("user", "hi"),
      entry("assistant", [{ type: "text", text: "first" }]),
      entry("user", "again"),
      entry("assistant", [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "final answer" },
        { type: "toolCall", id: "c1", name: "bash", arguments: {} },
      ]),
    ];
    expect(lastAssistantText(entries)).toBe("final answer");
  });

  it("returns null when the last assistant message has no text", () => {
    expect(lastAssistantText([entry("assistant", [{ type: "toolCall", id: "c1", name: "bash" }])])).toBeNull();
  });

  it("returns null for empty entries", () => {
    expect(lastAssistantText([])).toBeNull();
  });
});

describe("identity claims", () => {
  const claim = (over: Partial<IdentityClaim> = {}): IdentityClaim => ({
    agentId: "builder",
    pid: 4242,
    cwd: "/work/pi-exp",
    configSource: "/work/pi-exp/feishu-link.jsonc",
    claimedAt: 1_700_000_000_000,
    ...over,
  });

  it("makes a filesystem-safe claim file name", () => {
    expect(identityClaimFileName("builder")).toBe("builder.json");
    expect(identityClaimFileName("team/one:2")).toBe("team_one_2.json");
    expect(identityClaimFileName("")).toBe("_.json");
  });

  it("round-trips a claim", () => {
    expect(parseIdentityClaim(JSON.stringify(claim()))).toEqual(claim());
  });

  it("rejects malformed claims", () => {
    expect(parseIdentityClaim("not json")).toBeNull();
    expect(parseIdentityClaim(JSON.stringify({ pid: 1 }))).toBeNull();
    expect(parseIdentityClaim(JSON.stringify({ agentId: "a" }))).toBeNull();
    expect(parseIdentityClaim(JSON.stringify({ agentId: "a", pid: 0 }))).toBeNull();
    expect(parseIdentityClaim(JSON.stringify({ agentId: "a", pid: 1.5 }))).toBeNull();
  });

  it("tolerates a claim missing optional fields", () => {
    const parsed = parseIdentityClaim(JSON.stringify({ agentId: "a", pid: 7 }));
    expect(parsed).toEqual({ agentId: "a", pid: 7, cwd: "", configSource: null, claimedAt: 0 });
  });

  it("reports no conflict when nothing holds the identity", () => {
    expect(evaluateIdentityClaim({ existing: null, selfPid: 1, existingAlive: false }).conflict).toBe(false);
  });

  it("reports no conflict for our own claim", () => {
    expect(evaluateIdentityClaim({ existing: claim({ pid: 99 }), selfPid: 99, existingAlive: true }).conflict).toBe(
      false,
    );
  });

  it("treats a dead holder's claim as stale", () => {
    expect(evaluateIdentityClaim({ existing: claim(), selfPid: 1, existingAlive: false }).conflict).toBe(false);
  });

  it("reports a conflict when a live process holds the identity", () => {
    const verdict = evaluateIdentityClaim({ existing: claim(), selfPid: 1, existingAlive: true });
    expect(verdict.conflict).toBe(true);
    expect(verdict.reason).toContain("builder");
    expect(verdict.reason).toContain("4242");
    expect(verdict.reason).toContain("/work/pi-exp");
    expect(verdict.reason).toContain("PI_FEISHU_CONFIG");
  });
});

describe("RecentSet", () => {
  it("dedupes and evicts oldest", () => {
    const s = new RecentSet(3);
    s.add("a");
    s.add("b");
    s.add("c");
    expect(s.has("a")).toBe(true);
    s.add("d");
    expect(s.has("a")).toBe(false);
    expect(s.has("d")).toBe(true);
  });
});

describe("per-application bot id views", () => {
  const payload = JSON.stringify({
    ok: true,
    identity: "bot",
    data: {
      items: [
        { bot_id: "ou_planner_by_builder", bot_name: "Planner" },
        { bot_id: "ou_builder_self", bot_name: "Builder" },
        { bot_id: "ou_reviewer_by_builder", bot_name: "Reviewer" },
      ],
    },
  });

  it("reads bot open_ids from a lookup payload preceded by progress output", () => {
    expect(parseGroupBotIds(`fetching members…\n${payload}`)).toEqual([
      "ou_planner_by_builder",
      "ou_builder_self",
      "ou_reviewer_by_builder",
    ]);
  });

  it("separates an empty bot list from an unreadable payload", () => {
    expect(parseGroupBotIds(JSON.stringify({ data: { items: [] } }))).toEqual([]);
    expect(parseGroupBotIds("not json at all")).toBeNull();
    expect(parseGroupBotIds(JSON.stringify({ data: {} }))).toBeNull();
  });

  it("accepts a config whose IDs all come from this application's own view", () => {
    expect(evaluateBotIdViews({
      selfBotId: "ou_builder_self",
      peers: [
        { id: "planner", botId: "ou_planner_by_builder" },
        { id: "reviewer", botId: "ou_reviewer_by_builder" },
      ],
      groupBotIds: parseGroupBotIds(payload)!,
    })).toEqual({ selfMissing: false, peersMissing: [] });
  });

  it("names every peer whose ID was copied from another endpoint's view", () => {
    expect(evaluateBotIdViews({
      selfBotId: "ou_builder_self",
      peers: [
        { id: "planner", botId: "ou_planner_by_reviewer" },
        { id: "reviewer", botId: "ou_reviewer_by_builder" },
      ],
      groupBotIds: parseGroupBotIds(payload)!,
    })).toEqual({ selfMissing: false, peersMissing: ["planner"] });
  });

  it("flags an own botId that this application cannot see", () => {
    expect(evaluateBotIdViews({
      selfBotId: "ou_builder_by_planner",
      peers: [],
      groupBotIds: parseGroupBotIds(payload)!,
    }).selfMissing).toBe(true);
  });

  it("stays quiet about IDs that are not configured at all", () => {
    expect(evaluateBotIdViews({
      selfBotId: "",
      peers: [{ id: "planner", botId: "" }],
      groupBotIds: [],
    })).toEqual({ selfMissing: false, peersMissing: [] });
  });
});
