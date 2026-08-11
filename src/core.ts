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
  /** Optional lark-cli profile. Empty uses the current/default profile. */
  profile: string;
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
  /** This agent's stable collaboration identity. Empty fields disable peer routing. */
  agent: AgentConfig;
  /** Explicitly trusted peer agents. Bot messages from anyone else are rejected. */
  peers: PeerConfig[];
  /** Local hard limit for peer-to-peer message hops. */
  maxPeerHops: number;
  /** Automatically send final results for peer requests. */
  autoReplyPeers: boolean;
  /** Optional label shown in the pi status bar. */
  tag: string;
}

export interface AgentConfig {
  id: string;
  name: string;
  botId: string;
  role: string;
}

export interface PeerConfig {
  id: string;
  name: string;
  botId: string;
}

export const DEFAULT_CONFIG: FeishuLinkConfig = {
  chatId: "",
  profile: "",
  prefix: "@pi",
  identity: "bot",
  allowlist: [],
  allowBots: false,
  maxMessageLen: 4000,
  autoReply: true,
  agent: { id: "", name: "", botId: "", role: "" },
  peers: [],
  maxPeerHops: 4,
  autoReplyPeers: true,
  tag: "feishu-link",
};

const MAX_CONFIG_MESSAGE_LEN = 30_000;
const MAX_CONFIG_PEER_HOPS = 16;

export interface ParseResult {
  config: FeishuLinkConfig;
  errors: string[];
}

function defaultConfig(): FeishuLinkConfig {
  return {
    ...DEFAULT_CONFIG,
    allowlist: [...DEFAULT_CONFIG.allowlist],
    agent: { ...DEFAULT_CONFIG.agent },
    peers: DEFAULT_CONFIG.peers.map((peer) => ({ ...peer })),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
    return { config: defaultConfig(), errors };
  }

  const str = (v: unknown, dflt: string): string => (typeof v === "string" ? v : dflt);
  const agentData = isRecord(data.agent) ? data.agent : {};
  const peers: PeerConfig[] = [];
  if (Array.isArray(data.peers)) {
    for (const [index, value] of data.peers.entries()) {
      if (!isRecord(value)) {
        errors.push(`peers[${index}] must be an object`);
        continue;
      }
      const peer: PeerConfig = {
        id: str(value.id, ""),
        name: str(value.name, ""),
        botId: str(value.botId, ""),
      };
      if (!peer.id || !peer.botId) {
        errors.push(`peers[${index}] requires id and botId`);
        continue;
      }
      peers.push(peer);
    }
  }
  const hasValidMessageLen =
    typeof data.maxMessageLen === "number" &&
    Number.isSafeInteger(data.maxMessageLen) &&
    data.maxMessageLen > 0 &&
    data.maxMessageLen <= MAX_CONFIG_MESSAGE_LEN;
  const hasValidPeerHops =
    typeof data.maxPeerHops === "number" &&
    Number.isSafeInteger(data.maxPeerHops) &&
    data.maxPeerHops >= 0 &&
    data.maxPeerHops <= MAX_CONFIG_PEER_HOPS;
  const config: FeishuLinkConfig = {
    chatId: str(data.chatId, DEFAULT_CONFIG.chatId),
    profile: str(data.profile, DEFAULT_CONFIG.profile),
    prefix: str(data.prefix, DEFAULT_CONFIG.prefix),
    identity: data.identity === "user" ? "user" : "bot",
    allowlist: Array.isArray(data.allowlist)
      ? data.allowlist.filter((x): x is string => typeof x === "string")
      : [],
    allowBots: data.allowBots === true,
    maxMessageLen: hasValidMessageLen
      ? (data.maxMessageLen as number)
      : DEFAULT_CONFIG.maxMessageLen,
    autoReply: data.autoReply !== false,
    agent: {
      id: str(agentData.id, DEFAULT_CONFIG.agent.id),
      name: str(agentData.name, DEFAULT_CONFIG.agent.name),
      botId: str(agentData.botId, DEFAULT_CONFIG.agent.botId),
      role: str(agentData.role, DEFAULT_CONFIG.agent.role),
    },
    peers,
    maxPeerHops: hasValidPeerHops
      ? (data.maxPeerHops as number)
      : DEFAULT_CONFIG.maxPeerHops,
    autoReplyPeers: data.autoReplyPeers !== false,
    tag: str(data.tag, DEFAULT_CONFIG.tag),
  };

  if (!config.chatId) {
    errors.push("chatId is required (find it with `lark-cli im +chat-list`)");
  }
  if (data.maxMessageLen !== undefined && !hasValidMessageLen) {
    errors.push(`maxMessageLen must be a safe integer between 1 and ${MAX_CONFIG_MESSAGE_LEN}`);
  }
  if (data.maxPeerHops !== undefined && !hasValidPeerHops) {
    errors.push(`maxPeerHops must be a safe integer between 0 and ${MAX_CONFIG_PEER_HOPS}`);
  }
  if (config.allowlist.length === 0 && config.chatId) {
    errors.push("allowlist is empty — anyone in the chat can command pi (add sender open_ids, or use a private chat)");
  }
  if (config.peers.length > 0 && (!config.agent.id || !config.agent.botId)) {
    errors.push("agent.id and agent.botId are required when peers are configured");
  }
  const peerIds = new Set<string>();
  const peerBotIds = new Set<string>();
  const uniquePeers: PeerConfig[] = [];
  for (const peer of config.peers) {
    let valid = true;
    if (peerIds.has(peer.id)) {
      errors.push(`duplicate peer id: ${peer.id}`);
      valid = false;
    }
    if (peerBotIds.has(peer.botId)) {
      errors.push(`duplicate peer botId: ${peer.botId}`);
      valid = false;
    }
    if (peer.id === config.agent.id) {
      errors.push(`peer id duplicates local agent id: ${peer.id}`);
      valid = false;
    }
    if (peer.botId === config.agent.botId) {
      errors.push(`peer botId duplicates local agent botId: ${peer.botId}`);
      valid = false;
    }
    peerIds.add(peer.id);
    peerBotIds.add(peer.botId);
    if (valid) uniquePeers.push(peer);
  }
  config.peers = uniquePeers;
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
  /** Mentioned open_ids, normalized from lark-cli string/object mention items. */
  mentions?: string[];
  replyTo?: string;
  threadId?: string;
  createTime: string;
}

function mentionId(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!isRecord(value)) return "";
  if (typeof value.id === "string") return value.id.trim();
  if (isRecord(value.id) && typeof value.id.open_id === "string") {
    return value.id.open_id.trim();
  }
  if (typeof value.open_id === "string") return value.open_id.trim();
  return "";
}

function parseMentions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = mentionId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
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
    mentions: parseMentions(data.mentions),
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
// Peer collaboration protocol
// ---------------------------------------------------------------------------

export type PeerMessageKind = "request" | "response" | "note";

export interface PeerMessage {
  id: string;
  conversationId: string;
  from: string;
  to: string;
  kind: PeerMessageKind;
  /** Zero-based hop count. */
  hop: number;
  /** Sender-declared conversation hop limit. */
  maxHops: number;
  parentId?: string;
  body: string;
}

export type PeerRouteRejectCode =
  | "not_configured"
  | "wrong_chat"
  | "not_bot"
  | "not_protocol"
  | "unsupported_version"
  | "malformed_frame"
  | "wrong_target"
  | "self_message"
  | "unknown_peer"
  | "sender_mismatch"
  | "missing_mention"
  | "hop_limit";

export type PeerRouteResult =
  | { ok: true; frame: PeerMessage }
  | { ok: false; code: PeerRouteRejectCode; reason: string };

const COLLAB_MARKER = "[pi-collab";
const COLLAB_PREFIX = "[pi-collab:v1 ";
/** Migration alias emitted by an early, unpublished peer implementation. */
const LEGACY_COLLAB_PREFIX = "[pi-collab ";
const COLLAB_KEYS = new Set([
  "kind",
  "id",
  "conversationId",
  "from",
  "to",
  "hop",
  "maxHops",
  "parentId",
]);

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

interface LocatedPeerHeader {
  start: number;
  prefix: typeof COLLAB_PREFIX | typeof LEGACY_COLLAB_PREFIX;
  legacy: boolean;
}

function locatePeerHeader(text: string): LocatedPeerHeader | null {
  const start = text.indexOf(COLLAB_MARKER);
  if (start < 0) return null;
  if (text.startsWith(COLLAB_PREFIX, start)) {
    return { start, prefix: COLLAB_PREFIX, legacy: false };
  }
  if (text.startsWith(LEGACY_COLLAB_PREFIX, start)) {
    return { start, prefix: LEGACY_COLLAB_PREFIX, legacy: true };
  }
  return null;
}

/** Public send/reply surfaces must never be allowed to forge any peer version. */
export function containsPeerProtocolFrame(text: string): boolean {
  return text.includes(COLLAB_MARKER);
}

/** Make model-authored text human-visible without letting it become a wire frame. */
export function neutralizePeerProtocolFrames(text: string): string {
  return text.replaceAll(COLLAB_MARKER, "［pi-collab");
}

/** True only when the first recognized envelope uses the unversioned migration alias. */
export function usesLegacyPeerProtocolFrame(text: string): boolean {
  return locatePeerHeader(text)?.legacy ?? false;
}

function rejectedPeerFrameCode(
  text: string,
): Extract<PeerRouteRejectCode, "not_protocol" | "unsupported_version" | "malformed_frame"> {
  const markerStart = text.indexOf(COLLAB_MARKER);
  if (markerStart < 0) return "not_protocol";
  const declaredVersion = text.slice(markerStart).match(/^\[pi-collab:([^\s\]]+)/u)?.[1];
  if (declaredVersion && declaredVersion !== "v1") return "unsupported_version";
  return "malformed_frame";
}

function decodeHeaderValue(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isPeerMessageKind(value: string): value is PeerMessageKind {
  return value === "request" || value === "response" || value === "note";
}

function parseNonNegativeInt(value: string): number | null {
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function validPeerField(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  );
}

function validPeerMessage(frame: PeerMessage): boolean {
  return (
    validPeerField(frame.id) &&
    validPeerField(frame.conversationId) &&
    validPeerField(frame.from) &&
    validPeerField(frame.to) &&
    isPeerMessageKind(frame.kind) &&
    Number.isSafeInteger(frame.hop) &&
    frame.hop >= 0 &&
    Number.isSafeInteger(frame.maxHops) &&
    frame.maxHops >= 0 &&
    (frame.parentId === undefined || validPeerField(frame.parentId)) &&
    typeof frame.body === "string"
  );
}

/** Serialize a collaboration message into a stable, human-visible wire format. */
export function formatPeerMessage(frame: PeerMessage): string {
  if (!validPeerMessage(frame)) throw new TypeError("invalid peer message");
  const fields = [
    `kind=${frame.kind}`,
    `id=${encodeHeaderValue(frame.id)}`,
    `conversationId=${encodeHeaderValue(frame.conversationId)}`,
    `from=${encodeHeaderValue(frame.from)}`,
    `to=${encodeHeaderValue(frame.to)}`,
    `hop=${frame.hop}`,
    `maxHops=${frame.maxHops}`,
  ];
  if (frame.parentId !== undefined) {
    fields.push(`parentId=${encodeHeaderValue(frame.parentId)}`);
  }
  return `${COLLAB_PREFIX}${fields.join(" ")}]\n${frame.body}`;
}

/**
 * Parse a collaboration message. Leading text is allowed because lark-cli may
 * render an @mention before the protocol header.
 */
export function parsePeerMessage(text: string): PeerMessage | null {
  const located = locatePeerHeader(text);
  if (!located) return null;
  const { start, prefix } = located;
  const end = text.indexOf("]", start + prefix.length);
  if (end < 0) return null;

  const header = text.slice(start + prefix.length, end).trim();
  if (!header) return null;
  const values = new Map<string, string>();
  for (const token of header.split(/\s+/)) {
    const separator = token.indexOf("=");
    if (separator <= 0) return null;
    const key = token.slice(0, separator);
    const rawValue = token.slice(separator + 1);
    if (!COLLAB_KEYS.has(key) || !rawValue || values.has(key)) return null;
    values.set(key, rawValue);
  }

  const required = ["kind", "id", "conversationId", "from", "to", "hop", "maxHops"];
  if (required.some((key) => !values.has(key))) return null;

  const kind = values.get("kind")!;
  if (!isPeerMessageKind(kind)) return null;
  const hop = parseNonNegativeInt(values.get("hop")!);
  const maxHops = parseNonNegativeInt(values.get("maxHops")!);
  if (hop === null || maxHops === null) return null;

  const decode = (key: string): string | null => decodeHeaderValue(values.get(key)!);
  const id = decode("id");
  const conversationId = decode("conversationId");
  const from = decode("from");
  const to = decode("to");
  const parentId = values.has("parentId") ? decode("parentId") : undefined;
  if (!id || !conversationId || !from || !to || parentId === null) return null;

  const suffix = text.slice(end + 1);
  let body: string;
  if (suffix.startsWith("\r\n")) body = suffix.slice(2);
  else if (suffix.startsWith("\n")) body = suffix.slice(1);
  else if (suffix.length === 0) body = "";
  else return null;

  const frame: PeerMessage = {
    id,
    conversationId,
    from,
    to,
    kind,
    hop,
    maxHops,
    body,
    ...(parentId === undefined ? {} : { parentId }),
  };
  return validPeerMessage(frame) ? frame : null;
}

/** Strictly authenticate and route a bot-authored collaboration event. */
export function routePeerMessage(ev: InboundEvent, cfg: FeishuLinkConfig): PeerRouteResult {
  if (!cfg.chatId) {
    return { ok: false, code: "not_configured", reason: "chatId is not configured" };
  }
  if (ev.chatId !== cfg.chatId) {
    return { ok: false, code: "wrong_chat", reason: `chat ${ev.chatId} not configured` };
  }
  if (ev.senderType !== "bot") {
    return { ok: false, code: "not_bot", reason: "sender is not a bot" };
  }
  if (!cfg.agent.id || !cfg.agent.botId) {
    return {
      ok: false,
      code: "not_configured",
      reason: "local agent identity is not configured",
    };
  }

  const frame = parsePeerMessage(ev.text);
  if (!frame) {
    const code = rejectedPeerFrameCode(ev.text);
    const reason = code === "not_protocol"
      ? "missing pi-collab frame"
      : code === "unsupported_version"
        ? "unsupported pi-collab protocol version"
        : "malformed pi-collab frame";
    return { ok: false, code, reason };
  }
  if (frame.to !== cfg.agent.id) {
    return {
      ok: false,
      code: "wrong_target",
      reason: `message target ${frame.to} is not ${cfg.agent.id}`,
    };
  }
  if (frame.from === cfg.agent.id) {
    return { ok: false, code: "self_message", reason: "self-authored peer message" };
  }
  if (ev.senderId === cfg.agent.botId) {
    return { ok: false, code: "self_message", reason: "message sender is the local bot" };
  }

  const peer = cfg.peers.find((candidate) => candidate.id === frame.from);
  if (!peer) {
    return { ok: false, code: "unknown_peer", reason: `unknown peer ${frame.from}` };
  }
  if (peer.botId !== ev.senderId) {
    return {
      ok: false,
      code: "sender_mismatch",
      reason: `sender ${ev.senderId} does not match peer ${frame.from}`,
    };
  }
  if (!(ev.mentions ?? []).includes(cfg.agent.botId)) {
    return {
      ok: false,
      code: "missing_mention",
      reason: `message does not mention local bot ${cfg.agent.botId}`,
    };
  }
  if (frame.hop > frame.maxHops) {
    return {
      ok: false,
      code: "hop_limit",
      reason: `hop ${frame.hop} exceeds frame maxHops ${frame.maxHops}`,
    };
  }
  if (frame.hop > cfg.maxPeerHops) {
    return {
      ok: false,
      code: "hop_limit",
      reason: `hop ${frame.hop} exceeds configured maxPeerHops ${cfg.maxPeerHops}`,
    };
  }
  return { ok: true, frame };
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const marker = "…[truncated]";
  if (max <= marker.length) {
    return `${text.slice(0, Math.max(0, max - 1))}…`.slice(0, max);
  }
  return `${text.slice(0, max - marker.length)}${marker}`;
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

// ---------------------------------------------------------------------------
// Identity claims
// ---------------------------------------------------------------------------

/**
 * A record of which local process currently runs an endpoint identity.
 * Endpoint config resolves per cwd, so two Pi processes that share a cwd — or
 * that both fall through to the machine-wide config — silently claim the same
 * `agent.id`. Claims make that collision visible.
 */
export interface IdentityClaim {
  agentId: string;
  pid: number;
  cwd: string;
  configSource: string | null;
  claimedAt: number;
}

/** Filesystem-safe name for an agent ID's claim file. */
export function identityClaimFileName(agentId: string): string {
  const safe = agentId.replace(/[^A-Za-z0-9._-]/gu, "_");
  return `${safe || "_"}.json`;
}

export function parseIdentityClaim(raw: string): IdentityClaim | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.agentId !== "string" || !rec.agentId) return null;
  if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0) return null;
  return {
    agentId: rec.agentId,
    pid: rec.pid,
    cwd: typeof rec.cwd === "string" ? rec.cwd : "",
    configSource: typeof rec.configSource === "string" ? rec.configSource : null,
    claimedAt: typeof rec.claimedAt === "number" ? rec.claimedAt : 0,
  };
}

export interface IdentityClaimVerdict {
  /** True when another live process already holds this identity. */
  conflict: boolean;
  /** Human-readable explanation, or null when there is no conflict. */
  reason: string | null;
}

/**
 * Decide whether an existing claim blocks this process. A claim held by our own
 * pid, or left behind by a dead process, is stale and never a conflict.
 */
export function evaluateIdentityClaim(args: {
  existing: IdentityClaim | null;
  selfPid: number;
  existingAlive: boolean;
}): IdentityClaimVerdict {
  const { existing, selfPid, existingAlive } = args;
  if (!existing) return { conflict: false, reason: null };
  if (existing.pid === selfPid) return { conflict: false, reason: null };
  if (!existingAlive) return { conflict: false, reason: null };
  const where = existing.cwd ? ` in ${existing.cwd}` : "";
  const via = existing.configSource ? ` via ${existing.configSource}` : "";
  return {
    conflict: true,
    reason:
      `agent id "${existing.agentId}" is already held by pid ${existing.pid}${where}${via}. ` +
      "Two endpoints sharing one identity break peer routing and delegation; " +
      "give this process its own config with PI_FEISHU_CONFIG.",
  };
}

/**
 * Bot open_ids in a group, as returned by `im chat.members bots --json`.
 * Returns null when the payload cannot be read at all, which is not the same
 * as a group that legitimately contains no bots.
 */
export function parseGroupBotIds(raw: string): string[] | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const payload = (data as Record<string, unknown>).data;
  const container = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : data as Record<string, unknown>;
  const items = container.items;
  if (!Array.isArray(items)) return null;
  const ids: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const botId = (item as Record<string, unknown>).bot_id;
    if (typeof botId === "string" && botId) ids.push(botId);
  }
  return ids;
}

export interface BotIdViewVerdict {
  /** The endpoint's own botId is not in the group as its own application sees it. */
  selfMissing: boolean;
  /** Peer IDs whose configured botId this application cannot see. */
  peersMissing: string[];
}

/**
 * An open_id identifies a bot only from one application's point of view, so a
 * config populated from another endpoint's profile names IDs that this
 * application will never observe. Mentions then silently fail to match instead
 * of erroring, which is why this is checked explicitly.
 */
export function evaluateBotIdViews(args: {
  selfBotId: string;
  peers: Array<{ id: string; botId: string }>;
  groupBotIds: string[];
}): BotIdViewVerdict {
  const visible = new Set(args.groupBotIds);
  return {
    selfMissing: Boolean(args.selfBotId) && !visible.has(args.selfBotId),
    peersMissing: args.peers.filter((peer) => peer.botId && !visible.has(peer.botId)).map((peer) => peer.id),
  };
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
