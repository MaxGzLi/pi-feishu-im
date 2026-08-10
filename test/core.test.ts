import { describe, expect, it } from "vitest";
import {
  RecentSet,
  extractCommand,
  lastAssistantText,
  parseConfig,
  parseEvent,
  shouldHandle,
  stripJsoncComments,
  truncate,
  type FeishuLinkConfig,
} from "../src/core.ts";

const cfg: FeishuLinkConfig = {
  chatId: "oc_abc",
  prefix: "@pi",
  identity: "bot",
  allowlist: ["ou_me"],
  allowBots: false,
  maxMessageLen: 4000,
  autoReply: true,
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
    expect(errors).toEqual([]);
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
        reply_to: "om_0",
        thread_id: "omt_1",
        create_time: "123",
      }),
    );
    expect(ev).not.toBeNull();
    expect(ev!.messageId).toBe("om_1");
    expect(ev!.chatId).toBe("oc_abc");
    expect(ev!.text).toBe("@pi hello");
    expect(ev!.replyTo).toBe("om_0");
    expect(ev!.threadId).toBe("omt_1");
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

describe("truncate", () => {
  it("keeps short text", () => {
    expect(truncate("abc", 10)).toBe("abc");
  });

  it("truncates long text with a note", () => {
    const t = truncate("a".repeat(50), 10);
    expect(t.startsWith("a".repeat(10))).toBe(true);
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
