/**
 * core.ts — pure, dependency-free logic for pi-feishu-link.
 *
 * Everything in this file is unit-testable without pi or lark-cli:
 * JSONC parsing, config validation, event filtering, prefix extraction,
 * and text helpers.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface FeishuLinkConfig {
  /** Chat (chat_id, oc_xxx) that is the command channel. Required. */
  chatId: string;
  /** Message prefix that triggers pi. "@pi" or "" (respond to everything). */
  prefix: string;
  /** lark-cli identity used to consume events and send messages. */
  identity: "bot" | "user";
  /**
   * Sender open_ids allowed to command pi. Empty = anyone in the chat.
   * Strongly recommended for group chats.
   */
  allowlist: string[];
  /** Allow messages sent by bots (default false — loop protection). */
  allowBots: boolean;
  /** Max length of outbound text; longer results are truncated. */
  maxMessageLen: number;
  /** Automatically reply to the originating Feishu message when done. */
  autoReply: boolean;
  /** Optional label shown in the pi status bar. */
  tag: string;
}

export const DEFAULT_CONFIG: FeishuLinkConfig = {
  chatId: "",
  prefix: "@pi",
  identity: "bot",
  allowlist: [],
  allowBots: false,
  maxMessageLen: 4000,
  autoReply: true,
  tag: "feishu-link",
};

export interface ParseResult {
  config: FeishuLinkConfig;
  errors: string[];
}

/** Strip // line comments and /* block comments *​/ (string-literal aware). */
export function stripJsoncComments(text: string): string {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (inLineComment) {
      if (c === "\n") {
        inLineComment = false;
        out += c;
      }
      i++;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && n === "/") {
        inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        if (n !== undefined) {
          out += n;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Remove trailing commas before } or ] (string-literal aware). */
export function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") {
        if (i + 1 < text.length) out += text[i + 1]!;
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }
    if (c === ",") {
      // look ahead past whitespace for a closing bracket
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (j < text.length && (text[j] === "}" || text[j] === "]")) {
        i++; // drop the comma
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/** Parse JSONC text (comments + trailing commas) into JSON. */
export function jsoncToJson(text: string): string {
  return stripTrailingCommas(stripJsoncComments(text));
}

/** Parse JSONC config text and merge with defaults. Never throws. */
export function parseConfig(raw: string): ParseResult {
  const errors: string[] = [];
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(jsoncToJson(raw));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push("config root must be a JSON object");
    } else {
      data = parsed as Record<string, unknown>;
    }
  } catch (err) {
    errors.push(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    return { config: { ...DEFAULT_CONFIG }, errors };
  }

  const str = (v: unknown, dflt: string): string => (typeof v === "string" ? v : dflt);
  const config: FeishuLinkConfig = {
    chatId: str(data.chatId, DEFAULT_CONFIG.chatId),
    prefix: str(data.prefix, DEFAULT_CONFIG.prefix),
    identity: data.identity === "user" ? "user" : "bot",
    allowlist: Array.isArray(data.allowlist)
      ? data.allowlist.filter((x): x is string => typeof x === "string")
      : [],
    allowBots: data.allowBots === true,
    maxMessageLen:
      typeof data.maxMessageLen === "number" && data.maxMessageLen > 0
        ? Math.floor(data.maxMessageLen)
        : DEFAULT_CONFIG.maxMessageLen,
    autoReply: data.autoReply !== false,
    tag: str(data.tag, DEFAULT_CONFIG.tag),
  };

  if (!config.chatId) {
    errors.push("chatId is required (find it with `lark-cli im +chats-list`)");
  }
  if (config.allowlist.length === 0 && config.chatId) {
    errors.push("allowlist is empty — anyone in the chat can command pi (add sender open_ids, or use a private chat)");
  }
  return { config, errors };
}

// ---------------------------------------------------------------------------
// Inbound events
// ---------------------------------------------------------------------------

export interface InboundEvent {
  messageId: string;
  chatId: string;
  chatType: string;
  senderId: string;
  senderType: string;
  messageType: string;
  /** Pre-rendered human-readable text (text/post/image/file …). */
  text: string;
  replyTo?: string;
  threadId?: string;
  createTime: string;
}

/** Parse one NDJSON line from `lark-cli event consume im.message.receive_v1`. */
export function parseEvent(line: string): InboundEvent | null {
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const messageId = typeof data.message_id === "string" ? data.message_id : "";
  if (!messageId) return null;
  return {
    messageId,
    chatId: typeof data.chat_id === "string" ? data.chat_id : "",
    chatType: typeof data.chat_type === "string" ? data.chat_type : "",
    senderId: typeof data.sender_id === "string" ? data.sender_id : "",
    senderType: typeof data.sender_type === "string" ? data.sender_type : "",
    messageType: typeof data.message_type === "string" ? data.message_type : "",
    text: typeof data.content === "string" ? data.content : "",
    replyTo: typeof data.reply_to === "string" ? data.reply_to : undefined,
    threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
    createTime: typeof data.create_time === "string" ? data.create_time : "",
  };
}

export interface FilterDecision {
  ok: boolean;
  reason: string;
}

/** Chat/sender/bot filtering. */
export function shouldHandle(ev: InboundEvent, cfg: FeishuLinkConfig): FilterDecision {
  if (cfg.chatId && ev.chatId !== cfg.chatId) {
    return { ok: false, reason: `chat ${ev.chatId} not configured` };
  }
  if (!cfg.allowBots && ev.senderType === "bot") {
    return { ok: false, reason: "sender is a bot (loop protection)" };
  }
  if (cfg.allowlist.length > 0 && !cfg.allowlist.includes(ev.senderId)) {
    return { ok: false, reason: `sender ${ev.senderId} not in allowlist` };
  }
  if (!ev.text.trim()) {
    return { ok: false, reason: "empty content" };
  }
  return { ok: true, reason: "" };
}

export interface CommandExtraction {
  handled: boolean;
  task: string;
}

/**
 * Strip the command prefix. `prefix: ""` means every message is a command.
 * `"@pi 帮我看看"` with prefix `"@pi"` → task `"帮我看看"`.
 */
export function extractCommand(text: string, prefix: string): CommandExtraction {
  const trimmed = text.trim();
  const p = prefix.trim();
  if (!p) return { handled: true, task: trimmed };
  if (trimmed === p) return { handled: true, task: "" };
  if (trimmed.startsWith(`${p} `) || trimmed.startsWith(`${p}\n`)) {
    return { handled: true, task: trimmed.slice(p.length).trim() };
  }
  return { handled: false, task: "" };
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars — use the file option for full output]`;
}

/**
 * Extract the text of the last assistant message from session entries
 * (entry = { type: "message", id, parentId, timestamp, message }).
 * Returns null when there is no assistant text yet.
 */
export function lastAssistantText(entries: ReadonlyArray<unknown>): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { message?: { role?: string; content?: unknown } };
    const msg = entry?.message;
    if (!msg || msg.role !== "assistant") continue;
    const blocks = Array.isArray(msg.content) ? (msg.content as Array<{ type?: string; text?: string }>) : [];
    const text = blocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return null;
}

/** FIFO dedup set with a bounded size. */
export class RecentSet {
  private readonly items: string[] = [];
  constructor(private readonly max: number) {}

  has(key: string): boolean {
    return this.items.includes(key);
  }

  add(key: string): void {
    this.items.push(key);
    while (this.items.length > this.max) this.items.shift();
  }
}
