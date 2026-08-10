/**
 * extension.ts — pi-feishu-link
 *
 * Bridge pi and Feishu IM: messages starting with a prefix (default "@pi")
 * in the configured chat are injected into the current pi session, and the
 * agent's final answer is replied back to the originating Feishu message —
 * like Claude Code on Slack, but Feishu.
 *
 * Transport: `lark-cli` (https://github.com/ConnectAI-E/lark-cli style CLI).
 *   - inbound:  `lark-cli event consume im.message.receive_v1` (NDJSON on stdout,
 *               "[event] ready" marker on stderr)
 *   - outbound: `lark-cli im +messages-send|+messages-reply`
 *
 * Zero runtime dependencies. Type-only imports are erased by jiti, so pi can
 * load this file directly without a build step.
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_CONFIG,
  RecentSet,
  extractCommand,
  lastAssistantText,
  parseConfig,
  parseEvent,
  shouldHandle,
  truncate,
  type FeishuLinkConfig,
} from "./core.ts";

const EVENT_KEY = "im.message.receive_v1";
const READY_MARKER = `[event] ready event_key=${EVENT_KEY}`;
const READY_TIMEOUT_MS = 20_000;
const CONFIG_FILENAMES = ["feishu-link.jsonc", ".pi/feishu-link.jsonc"];

interface PendingReply {
  messageId: string;
  chatId: string;
  task: string;
}

interface LinkState {
  cfg: FeishuLinkConfig;
  configSource: string | null;
  child: ChildProcess | null;
  ready: boolean;
  degraded: boolean;
  degradeReason: string;
  received: number;
  lastEventAt: number | null;
  dedup: RecentSet;
  pendingReply: PendingReply | null;
  lastCtx: ExtensionContext | null;
}

function freshState(): LinkState {
  return {
    cfg: { ...DEFAULT_CONFIG },
    configSource: null,
    child: null,
    ready: false,
    degraded: false,
    degradeReason: "",
    received: 0,
    lastEventAt: null,
    dedup: new RecentSet(200),
    pendingReply: null,
    lastCtx: null,
  };
}

const log = {
  info: (...args: unknown[]) => console.error("[feishu-link]", ...args),
  warn: (...args: unknown[]) => console.error("[feishu-link] warn:", ...args),
  error: (...args: unknown[]) => console.error("[feishu-link] error:", ...args),
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function loadConfig(cwd: string): { cfg: FeishuLinkConfig; source: string | null; errors: string[] } {
  const candidates = [
    ...CONFIG_FILENAMES.map((f) => path.join(cwd, f)),
    path.join(os.homedir(), ".pi", "agent", "feishu-link.jsonc"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, "utf8");
      const { config, errors } = parseConfig(raw);
      return { cfg: config, source: file, errors };
    } catch (err) {
      return { cfg: { ...DEFAULT_CONFIG }, source: file, errors: [`unreadable config: ${String(err)}`] };
    }
  }
  return { cfg: { ...DEFAULT_CONFIG }, source: null, errors: [] };
}

const TEMPLATE = `// pi-feishu-link config (JSONC — comments allowed).
// Fill in chatId below, then restart pi (or /reload).
{
  // The chat that is the command channel (oc_xxx). Find it with:
  //   lark-cli im +chats-list --as bot
  "chatId": "",

  // Messages starting with this prefix trigger pi. "" = respond to everything.
  "prefix": "@pi",

  // lark-cli identity used for both listening and sending.
  "identity": "bot",

  // Sender open_ids allowed to command pi. Empty = anyone in the chat.
  // Strongly recommended for group chats:  lark-cli contact +resolve --name "你"
  "allowlist": [],

  "allowBots": false,
  "maxMessageLen": 4000,
  "autoReply": true,
  "tag": "feishu-link"
}
`;

function ensureTemplate(cwd: string): string | null {
  const target = path.join(cwd, "feishu-link.jsonc");
  try {
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, TEMPLATE, "utf8");
      return target;
    }
  } catch {
    /* read-only cwd — fall back to degraded mode */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Inbound consumer
// ---------------------------------------------------------------------------

function startConsumer(pi: ExtensionAPI, state: LinkState, ctx: ExtensionContext): void {
  const { cfg } = state;
  let child: ChildProcess;
  try {
    child = spawn("lark-cli", ["event", "consume", EVENT_KEY, "--as", cfg.identity], {
      // stdin must be a pipe that stays open: `event consume` treats stdin EOF
      // as a shutdown signal, so stdio:"ignore" (/dev/null) kills it instantly.
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    state.degraded = true;
    state.degradeReason = `cannot spawn lark-cli: ${String(err)} (is lark-cli installed and authed?)`;
    setStatus(state);
    return;
  }
  state.child = child;

  const stderrBuf: string[] = [];
  let ready = false;
  const readyTimer = setTimeout(() => {
    if (!ready) {
      stopChild(state.child);
      state.degraded = true;
      state.degradeReason = `lark-cli did not become ready in ${READY_TIMEOUT_MS / 1000}s (stderr: ${stderrBuf.slice(-3).join(" | ")})`;
      setStatus(state);
    }
  }, READY_TIMEOUT_MS);

  child.stderr?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      stderrBuf.push(line);
      while (stderrBuf.length > 20) stderrBuf.shift();
      if (line.includes(READY_MARKER)) {
        ready = true;
        clearTimeout(readyTimer);
        state.ready = true;
        state.degraded = false;
        state.degradeReason = "";
        log.info(`ready — listening for "${cfg.prefix}" commands in ${cfg.chatId} (${state.configSource ?? "defaults"})`);
        setStatus(state);
      } else if (!line.includes("[event]")) {
        log.info(line);
      }
    }
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim()) void handleInbound(pi, state, line);
    }
  });

  child.on("error", (err) => {
    clearTimeout(readyTimer);
    state.degraded = true;
    state.degradeReason = `lark-cli failed: ${err.message}`;
    setStatus(state);
  });

  child.on("exit", (code, signal) => {
    clearTimeout(readyTimer);
    if (state.child === child) state.child = null;
    if (!state.degraded && code !== 0 && signal !== "SIGTERM") {
      state.degraded = true;
      state.degradeReason = `lark-cli consumer exited (code=${code}, signal=${signal})`;
      log.error(state.degradeReason);
      setStatus(state);
    }
  });
}

function stopChild(child: ChildProcess | null): void {
  if (!child) return;
  child.removeAllListeners("exit");
  try {
    child.kill("SIGTERM"); // graceful: lets lark-cli unsubscribe server-side
  } catch {
    /* already gone */
  }
}

async function handleInbound(pi: ExtensionAPI, state: LinkState, line: string): Promise<void> {
  const ev = parseEvent(line);
  if (!ev) return;
  if (state.dedup.has(ev.messageId)) return;
  state.dedup.add(ev.messageId);
  state.received++;
  state.lastEventAt = Date.now();

  const decision = shouldHandle(ev, state.cfg);
  if (!decision.ok) return;

  const { handled, task } = extractCommand(ev.text, state.cfg.prefix);
  if (!handled) return;

  log.info(`command from ${ev.senderId}: ${task.slice(0, 120)}`);

  if (state.pendingReply) {
    // Replace: only the latest origin keeps a reply slot (see README limitations).
    state.pendingReply = { messageId: ev.messageId, chatId: ev.chatId, task };
  } else {
    state.pendingReply = { messageId: ev.messageId, chatId: ev.chatId, task };
  }

  const streaming = !!state.lastCtx && !state.lastCtx.isIdle();
  const finalTask = task || `(empty command from Feishu — summarize the current session state)`;
  try {
    if (streaming) {
      await pi.sendUserMessage(finalTask, { deliverAs: "steer" });
    } else {
      await pi.sendUserMessage(finalTask);
    }
  } catch (err) {
    state.pendingReply = null;
    log.error(`sendUserMessage failed: ${String(err)}`);
    await sendReply(state, ev.messageId, `⚠️ pi could not accept the task: ${String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Outbound (lark-cli im +messages-send / +messages-reply)
// ---------------------------------------------------------------------------

interface SendOptions {
  text?: string;
  markdown?: string;
  file?: string;
  chatId?: string;
  messageId?: string; // reply target
  idempotencyKey?: string;
}

/** Execute lark-cli and return its stdout (truncated). Never throws. */
async function runLarkCli(args: string[], timeoutMs = 60_000): Promise<{ ok: boolean; output: string; error: string }> {
  return new Promise((resolve) => {
    execFile("lark-cli", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, output: String(stdout ?? ""), error: String(stderr || err.message).slice(0, 2000) });
      } else {
        resolve({ ok: true, output: String(stdout ?? "").slice(0, 2000), error: "" });
      }
    });
  });
}

/**
 * lark-cli rejects absolute paths and ".." for --file. Convert an absolute
 * path to a cwd-relative one; URLs pass through untouched.
 */
function toSendablePath(p: string): { ok: boolean; value: string; error?: string } {
  if (/^https?:\/\//.test(p)) return { ok: true, value: p };
  const abs = path.resolve(p);
  const rel = path.relative(process.cwd(), abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return {
      ok: false,
      value: "",
      error: `file must be inside the pi working directory or an http(s) URL (lark-cli rejects absolute paths): ${p}`,
    };
  }
  return { ok: true, value: rel };
}

async function sendMessage(state: LinkState, opts: SendOptions): Promise<{ ok: boolean; output: string; error: string }> {
  const chatId = opts.chatId ?? state.cfg.chatId;
  if (!chatId) return { ok: false, output: "", error: "no chatId configured" };

  const args: string[] = [];
  let kind = "";
  if (opts.file) {
    const f = toSendablePath(opts.file);
    if (!f.ok) return { ok: false, output: "", error: f.error ?? "bad file path" };
    args.push("--file", f.value);
    kind = "file";
  } else if (opts.markdown) {
    args.push("--markdown", truncate(opts.markdown, state.cfg.maxMessageLen));
    kind = "markdown";
  } else if (opts.text) {
    args.push("--text", truncate(opts.text, state.cfg.maxMessageLen));
    kind = "text";
  } else {
    return { ok: false, output: "", error: "nothing to send (need text, markdown, or file)" };
  }

  const verb = opts.messageId ? "+messages-reply" : "+messages-send";
  const cmd: string[] = ["im", verb, "--as", state.cfg.identity];
  if (opts.messageId) cmd.push("--message-id", opts.messageId);
  else cmd.push("--chat-id", chatId);
  if (opts.idempotencyKey) cmd.push("--idempotency-key", opts.idempotencyKey.slice(0, 50));
  cmd.push(...args);

  const res = await runLarkCli(cmd);
  if (res.ok) {
    log.info(`sent ${kind} to ${opts.messageId ?? chatId}`);
  } else {
    log.error(`send failed: ${res.error}`);
  }
  return res;
}

async function sendReply(state: LinkState, messageId: string, text: string): Promise<void> {
  await sendMessage(state, { text, messageId, idempotencyKey: messageId });
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function setStatus(state: LinkState): void {
  const ctx = state.lastCtx;
  if (!ctx || !ctx.hasUI) return;
  const tag = state.cfg.tag || "feishu-link";
  if (state.degraded) {
    ctx.ui.setStatus(tag, `${tag}: ⚠️ ${state.degradeReason.slice(0, 60)}`);
  } else if (state.ready) {
    ctx.ui.setStatus(tag, `${tag}: listening (${state.received} events)`);
  } else {
    ctx.ui.setStatus(tag, `${tag}: starting…`);
  }
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

export default function feishuLinkExtension(pi: ExtensionAPI): void {
  const state = freshState();

  pi.on("session_start", async (_event, ctx) => {
    state.lastCtx = ctx;
    state.degraded = false;
    state.degradeReason = "";
    setStatus(state);

    const { cfg, source, errors } = loadConfig(ctx.cwd);
    state.cfg = cfg;
    state.configSource = source;
    for (const e of errors) log.warn(e);

    if (!cfg.chatId) {
      const written = ensureTemplate(ctx.cwd);
      state.degraded = true;
      state.degradeReason = written
        ? `no config — template written to ${path.relative(ctx.cwd, written)}; fill in chatId and restart`
        : "no config with chatId — set one in feishu-link.jsonc (see README)";
      log.warn(state.degradeReason);
      setStatus(state);
      return;
    }
    if (errors.length > 0) {
      state.degradeReason = errors.join("; ");
      log.warn(state.degradeReason);
    }
    startConsumer(pi, state, ctx);
  });

  pi.on("session_shutdown", () => {
    stopChild(state.child);
    state.child = null;
    state.ready = false;
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!state.cfg.autoReply || !state.pendingReply) return;
    const pending = state.pendingReply;
    state.pendingReply = null;

    const answer = lastAssistantText(ctx.sessionManager.getEntries()) ?? "（完成 — 无文本输出）";
    await sendReply(state, pending.messageId, answer);
    setStatus(state);
  });

  // -- commands -------------------------------------------------------------

  pi.registerCommand("feishu-status", {
    description: "Show pi-feishu-link status: config, connection, counters",
    handler: async () => {
      const lines = [
        `config: ${state.configSource ?? "none (using defaults)"}`,
        `chatId: ${state.cfg.chatId || "(not set)"}`,
        `prefix: ${JSON.stringify(state.cfg.prefix)}`,
        `identity: ${state.cfg.identity}`,
        `allowlist: ${state.cfg.allowlist.length > 0 ? state.cfg.allowlist.join(", ") : "(empty — anyone in chat)"}`,
        `autoReply: ${state.cfg.autoReply}`,
        `state: ${state.degraded ? `degraded — ${state.degradeReason}` : state.ready ? "listening" : "starting"}`,
        `events received: ${state.received}`,
        `last event: ${state.lastEventAt ? new Date(state.lastEventAt).toISOString() : "never"}`,
        `pending reply: ${state.pendingReply ? state.pendingReply.messageId : "none"}`,
      ];
      pi.sendMessage({ customType: "feishu-link", content: lines.join("\n"), display: true });
    },
  });

  pi.registerCommand("feishu-send", {
    description: "Send a message to the configured Feishu chat",
    handler: async (args) => {
      const res = await sendMessage(state, { text: args });
      const body = res.ok
        ? `sent ✓\n${res.output}`
        : `send failed ✗\n${res.error}`;
      pi.sendMessage({ customType: "feishu-link", content: body, display: true });
    },
  });

  // -- tools ----------------------------------------------------------------

  pi.registerTool({
    name: "feishu_send",
    label: "Send Feishu message",
    description:
      "Send a message (text, markdown, or a project file) to the configured Feishu channel. " +
      "Use this to report progress or results to the user's chat. When a user message arrived " +
      "from Feishu and you want to answer that specific message, use feishu_reply instead.",
    promptSnippet: "feishu_send — send text/markdown/files to the Feishu channel",
    promptGuidelines: [
      "Use feishu_send to push progress updates or final results to the Feishu chat",
      "Prefer feishu_reply to answer the specific Feishu message that triggered the current task",
      "For long content, prefer the file option (must be inside the working directory)",
    ],
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Plain text to send" },
        markdown: { type: "string", description: "Markdown content (bold, links, inline code)" },
        file: {
          type: "string",
          description: "cwd-relative file path or http(s) URL to send as a file attachment",
        },
        replyTo: {
          type: "string",
          description: "Optional message_id to reply to instead of a fresh message",
        },
      },
      required: [],
    },
    async execute(toolCallId, params: { text?: string; markdown?: string; file?: string; replyTo?: string }) {
      const res = await sendMessage(state, {
        text: params.text,
        markdown: params.markdown,
        file: params.file,
        messageId: params.replyTo,
        idempotencyKey: toolCallId,
      });
      return {
        content: [{ type: "text", text: res.ok ? `Sent to Feishu.\n${res.output}` : `Failed: ${res.error}` }],
        isError: !res.ok,
        details: { ok: res.ok, output: res.output, error: res.error },
      };
    },
  });

  pi.registerTool({
    name: "feishu_reply",
    label: "Reply to Feishu message",
    description:
      "Reply to a specific Feishu message (e.g. the task message that triggered this turn) with text. " +
      "Message IDs look like om_xxx; use the id from the incoming command context.",
    promptSnippet: "feishu_reply — reply to the originating Feishu message",
    parameters: {
      type: "object",
      properties: {
        messageId: { type: "string", description: "Target message id (om_xxx)" },
        text: { type: "string", description: "Reply text" },
      },
      required: ["messageId", "text"],
    },
    async execute(toolCallId, params: { messageId: string; text: string }) {
      const res = await sendMessage(state, {
        text: params.text,
        messageId: params.messageId,
        idempotencyKey: toolCallId,
      });
      return {
        content: [{ type: "text", text: res.ok ? `Replied.\n${res.output}` : `Failed: ${res.error}` }],
        isError: !res.ok,
        details: { ok: res.ok, output: res.output, error: res.error },
      };
    },
  });
}
