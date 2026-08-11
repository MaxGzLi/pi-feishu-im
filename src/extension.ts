/**
 * pi-feishu-link v0.2
 *
 * A Feishu transport and collaboration layer for Pi. It supports:
 * - human -> Pi tasks from one configured chat;
 * - strict Pi agent -> Pi agent request/response routing;
 * - any number of independent lark-cli profiles on one or many machines;
 * - FIFO job execution so replies never cross;
 * - a terminating delegate tool that pauses a parent job until its peer replies.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_CONFIG,
  RecentSet,
  containsPeerProtocolFrame,
  evaluateBotIdViews,
  evaluateIdentityClaim,
  extractCommand,
  formatPeerMessage,
  identityClaimFileName,
  lastAssistantText,
  neutralizePeerProtocolFrames,
  parseConfig,
  parseEvent,
  parseGroupBotIds,
  parseIdentityClaim,
  routePeerMessage,
  shouldHandle,
  truncate,
  usesLegacyPeerProtocolFrame,
  type FeishuLinkConfig,
  type IdentityClaim,
  type InboundEvent,
  type PeerMessage,
  type PeerRouteRejectCode,
} from "./core.ts";

const EVENT_KEY = "im.message.receive_v1";
const READY_MARKER = `[event] ready event_key=${EVENT_KEY}`;
const READY_TIMEOUT_MS = 20_000;
const DISPATCH_START_TIMEOUT_MS = 30_000;
const MAX_OUTBOUND_ATTEMPTS = 6;
const MAX_DELEGATIONS_PER_JOB = 8;
const REQUIRED_PEER_CLI_VERSION = "1.0.85";
const CONFIG_FILENAMES = ["feishu-link.jsonc", ".pi/feishu-link.jsonc"];
const GLOBAL_CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "feishu-link.jsonc");
const CLAIMS_DIR = path.join(os.homedir(), ".pi", "agent", "feishu-link.claims");
const JOB_MARKER_PREFIX = "[pi-feishu-link job:";
const SETUP_SKILL_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../skills/feishu-link-setup/SKILL.md",
);

type WorkOrigin =
  | { type: "human"; messageId: string; chatId: string; senderId: string }
  | { type: "peer"; request: PeerMessage }
  | { type: "local" };

type OriginReplySource = "auto" | "feishu_reply" | "feishu_send";

interface OriginReplyClaim {
  state: "pending" | "delivered";
  key: string;
  source: OriginReplySource;
}

type SendUserContent = Parameters<ExtensionAPI["sendUserMessage"]>[0];
type SendUserBlock = Exclude<SendUserContent, string>[number];
type SendUserImage = Extract<SendUserBlock, { type: "image" }>;

interface WorkItem {
  id: string;
  origin: WorkOrigin;
  conversationId: string;
  hop: number;
  maxHops: number;
  prompt: string;
  images?: SendUserImage[];
  entryStart: number;
  started: boolean;
  dispatchStalled: boolean;
  continuation: boolean;
  delegations: number;
  dispatchTimer?: ReturnType<typeof setTimeout>;
  waitingChildId?: string;
  waitingPeerId?: string;
  pendingPeerResponse?: PeerMessage;
  /** First terminal reply to a human origin wins, including pending outbox delivery. */
  originReply?: OriginReplyClaim;
}

interface PendingOutbound {
  key: string;
  description: string;
  attempts: number;
  createdAt: number;
  sending: boolean;
  timer?: ReturnType<typeof setTimeout>;
  send: () => Promise<ExecResult>;
  onDelivered?: () => void;
  onRejected?: () => void;
}

interface LinkState {
  cfg: FeishuLinkConfig;
  configSource: string | null;
  /** Set when another live process already holds this endpoint's agent.id. */
  identityConflict: string | null;
  child: ChildProcess | null;
  ready: boolean;
  stopping: boolean;
  degraded: boolean;
  degradeReason: string;
  consumerMode: "consume" | "subscribe" | "unknown";
  received: number;
  peerReceived: number;
  legacyPeerReceived: number;
  legacyPeerNoticeAt: Map<string, number>;
  peerRejected: number;
  peerRejectNoticeAt: Map<PeerRouteRejectCode, number>;
  lastPeerReject: {
    at: number;
    messageId: string;
    senderId: string;
    code: PeerRouteRejectCode;
    reason: string;
  } | null;
  lastEventAt: number | null;
  messageDedup: RecentSet;
  wireDedup: RecentSet;
  queue: WorkItem[];
  active: WorkItem | null;
  waiting: Map<string, WorkItem>;
  outbox: Map<string, PendingOutbound>;
  dispatching: boolean;
  lastCtx: ExtensionContext | null;
}

function cloneDefaultConfig(): FeishuLinkConfig {
  return {
    ...DEFAULT_CONFIG,
    allowlist: [...DEFAULT_CONFIG.allowlist],
    agent: { ...DEFAULT_CONFIG.agent },
    peers: DEFAULT_CONFIG.peers.map((peer) => ({ ...peer })),
  };
}

function freshState(): LinkState {
  return {
    cfg: cloneDefaultConfig(),
    configSource: null,
    identityConflict: null,
    child: null,
    ready: false,
    stopping: false,
    degraded: false,
    degradeReason: "",
    consumerMode: "unknown",
    received: 0,
    peerReceived: 0,
    legacyPeerReceived: 0,
    legacyPeerNoticeAt: new Map(),
    peerRejected: 0,
    peerRejectNoticeAt: new Map(),
    lastPeerReject: null,
    lastEventAt: null,
    messageDedup: new RecentSet(500),
    wireDedup: new RecentSet(500),
    queue: [],
    active: null,
    waiting: new Map(),
    outbox: new Map(),
    dispatching: false,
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
  const explicit = process.env.PI_FEISHU_CONFIG?.trim();
  if (explicit) {
    const file = path.resolve(cwd, explicit);
    if (!fs.existsSync(file)) {
      return {
        cfg: cloneDefaultConfig(),
        source: file,
        errors: [`PI_FEISHU_CONFIG does not exist: ${file}`],
      };
    }
    try {
      const raw = fs.readFileSync(file, "utf8");
      const { config, errors } = parseConfig(raw);
      return { cfg: config, source: file, errors };
    } catch (err) {
      return { cfg: cloneDefaultConfig(), source: file, errors: [`unreadable config: ${String(err)}`] };
    }
  }

  const candidates = [...CONFIG_FILENAMES.map((file) => path.join(cwd, file)), GLOBAL_CONFIG_PATH];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, "utf8");
      const { config, errors } = parseConfig(raw);
      return { cfg: config, source: file, errors };
    } catch (err) {
      return { cfg: cloneDefaultConfig(), source: file, errors: [`unreadable config: ${String(err)}`] };
    }
  }
  return { cfg: cloneDefaultConfig(), source: null, errors: [] };
}

/** Label the machine-wide config so a shared identity is obvious in reports. */
function describeConfigSource(source: string | null): string {
  if (!source) return "none";
  if (path.resolve(source) === GLOBAL_CONFIG_PATH) {
    return `${source} (machine-wide fallback — every Pi process without its own config shares this identity)`;
  }
  return source;
}

// ---------------------------------------------------------------------------
// Identity claims
// ---------------------------------------------------------------------------

function claimPath(agentId: string): string {
  return path.join(CLAIMS_DIR, identityClaimFileName(agentId));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readIdentityClaim(agentId: string): IdentityClaim | null {
  try {
    return parseIdentityClaim(fs.readFileSync(claimPath(agentId), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Record this process as the holder of `agent.id` and report whether another
 * live process already held it. Claiming is best-effort: a filesystem failure
 * must never stop the endpoint from starting.
 */
function claimIdentity(agentId: string, cwd: string, configSource: string | null): string | null {
  if (!agentId) return null;
  const existing = readIdentityClaim(agentId);
  const verdict = evaluateIdentityClaim({
    existing,
    selfPid: process.pid,
    existingAlive: existing ? isPidAlive(existing.pid) : false,
  });
  const claim: IdentityClaim = {
    agentId,
    pid: process.pid,
    cwd,
    configSource,
    claimedAt: Date.now(),
  };
  try {
    fs.mkdirSync(CLAIMS_DIR, { recursive: true });
    fs.writeFileSync(claimPath(agentId), `${JSON.stringify(claim, null, 2)}\n`, "utf8");
  } catch (err) {
    log.warn(`could not record identity claim: ${String(err)}`);
  }
  return verdict.reason;
}

/** Drop our claim on shutdown, leaving a newer holder's claim untouched. */
function releaseIdentity(agentId: string): void {
  if (!agentId) return;
  try {
    const existing = readIdentityClaim(agentId);
    if (existing && existing.pid !== process.pid) return;
    fs.rmSync(claimPath(agentId), { force: true });
  } catch {
    // Best-effort cleanup; a stale claim is detected by its dead pid.
  }
}

function setupSkillPrompt(): string {
  const raw = fs.readFileSync(SETUP_SKILL_PATH, "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "").trim();
  if (!body) throw new Error(`setup Skill is empty: ${SETUP_SKILL_PATH}`);
  return [
    `<skill name="feishu-link-setup" location="${SETUP_SKILL_PATH}">`,
    `References are relative to ${path.dirname(SETUP_SKILL_PATH)}.`,
    "",
    body,
    "</skill>",
    "",
    "Guide me through setting up and pairing all requested Pi endpoints. Start with read-only checks and ask before every write or real Feishu send required by the Skill.",
  ].join("\n");
}

const TEMPLATE = `// pi-feishu-link v0.2 endpoint config.
// Run /feishu-setup in Pi to generate one endpoint in an N-agent group topology.
{
  "chatId": "",
  "profile": "",
  "prefix": "@pi",
  "identity": "bot",
  "allowlist": [],
  "allowBots": false,
  "agent": { "id": "", "name": "", "botId": "", "role": "" },
  "peers": [],
  "maxPeerHops": 4,
  "autoReplyPeers": true,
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
    // A read-only cwd is a supported degraded state.
  }
  return null;
}

function larkBinary(): string {
  return process.env.PI_FEISHU_LARK_CLI?.trim() || "lark-cli";
}

function withProfile(cfg: FeishuLinkConfig, args: string[]): string[] {
  return cfg.profile ? ["--profile", cfg.profile, ...args] : args;
}

interface ExecResult {
  ok: boolean;
  output: string;
  error: string;
  /** False means local validation rejected the request before lark-cli ran. */
  attempted?: boolean;
}

function runProgram(
  binary: string,
  args: string[],
  timeoutMs = 60_000,
  cwd?: string,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(binary, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          output: String(stdout ?? "").slice(0, 4000),
          error: String(stderr || err.message).slice(0, 4000),
        });
      } else {
        resolve({ ok: true, output: String(stdout ?? "").slice(0, 4000), error: String(stderr ?? "").slice(0, 4000) });
      }
    });
  });
}

async function runLarkCli(state: LinkState, args: string[], timeoutMs = 60_000): Promise<ExecResult> {
  return runProgram(
    larkBinary(),
    withProfile(state.cfg, args),
    timeoutMs,
    state.lastCtx?.cwd,
  );
}

// ---------------------------------------------------------------------------
// Event consumer
// ---------------------------------------------------------------------------

async function detectConsumerMode(): Promise<"consume" | "subscribe" | null> {
  const result = await runProgram(larkBinary(), ["event", "--help"], 8_000);
  const help = `${result.output}\n${result.error}`;
  if (/\bconsume\b/.test(help)) return "consume";
  if (help.includes("+subscribe")) return "subscribe";
  return null;
}

async function startConsumer(pi: ExtensionAPI, state: LinkState): Promise<void> {
  if (state.cfg.peers.length > 0) {
    const version = await runProgram(larkBinary(), ["--version"], 8_000, state.lastCtx?.cwd);
    const expected = `lark-cli version ${REQUIRED_PEER_CLI_VERSION}`;
    if (!version.ok || version.output.trim() !== expected) {
      state.degraded = true;
      state.degradeReason =
        `peer mode requires ${expected}; set PI_FEISHU_LARK_CLI to the verified executable` +
        (version.ok ? ` (found ${version.output.trim() || "unknown"})` : ` (${version.error})`);
      setStatus(state);
      return;
    }
  }

  const mode = await detectConsumerMode();
  if (!mode) {
    state.degraded = true;
    state.degradeReason = `cannot find a compatible lark-cli event consumer at ${larkBinary()}`;
    setStatus(state);
    return;
  }
  state.consumerMode = mode;

  const eventArgs =
    mode === "consume"
      ? ["event", "consume", EVENT_KEY, "--as", "bot"]
      : ["event", "+subscribe", "--as", "bot", "--compact", "--event-types", EVENT_KEY];
  const args = withProfile(state.cfg, eventArgs);
  let child: ChildProcess;
  try {
    child = spawn(larkBinary(), args, {
      cwd: state.lastCtx?.cwd,
      // Unbounded event consumers exit when stdin reaches EOF. Keep the pipe open.
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    state.degraded = true;
    state.degradeReason = `cannot spawn ${larkBinary()}: ${String(err)}`;
    setStatus(state);
    return;
  }

  state.child = child;
  state.stopping = false;
  const stderrLines: string[] = [];
  let ready = false;
  const readyTimer = setTimeout(() => {
    if (ready || state.child !== child) return;
    stopChild(state, child);
    state.degraded = true;
    state.degradeReason = `lark-cli did not become ready in ${READY_TIMEOUT_MS / 1000}s (${stderrLines.slice(-3).join(" | ")})`;
    setStatus(state);
  }, READY_TIMEOUT_MS);

  if (child.stderr) {
    const stderr = createInterface({ input: child.stderr });
    stderr.on("line", (line) => {
      if (state.child !== child) return;
      if (!line.trim()) return;
      stderrLines.push(line);
      while (stderrLines.length > 20) stderrLines.shift();
      const isReady = line.includes(READY_MARKER) || (line.includes("Connected.") && line.includes("Waiting for events"));
      if (isReady) {
        if (state.stopping) {
          log.warn("ignored a late ready marker from a stopping lark-cli consumer");
          return;
        }
        ready = true;
        clearTimeout(readyTimer);
        state.ready = true;
        state.degraded = false;
        state.degradeReason = "";
        log.info(
          `ready — ${state.cfg.agent.id || "pi"} listening in ${state.cfg.chatId}` +
            ` via ${state.cfg.profile || "default profile"} (${mode})`,
        );
        setStatus(state);
      } else if (!line.includes("[event]")) {
        log.info(line);
      }
    });
  }

  if (child.stdout) {
    const stdout = createInterface({ input: child.stdout });
    stdout.on("line", (line) => {
      if (state.child === child && !state.stopping && line.trim()) void handleInbound(pi, state, line);
    });
  }

  child.on("error", (err) => {
    clearTimeout(readyTimer);
    if (state.child !== child) return;
    state.ready = false;
    if (state.stopping) return;
    state.degraded = true;
    state.degradeReason = `lark-cli failed: ${err.message}`;
    setStatus(state);
  });

  child.on("exit", (code, signal) => {
    clearTimeout(readyTimer);
    if (state.child !== child) return;
    state.child = null;
    state.ready = false;
    if (!state.stopping) {
      state.degraded = true;
      state.degradeReason = `lark-cli consumer exited (code=${code}, signal=${signal})`;
      log.error(state.degradeReason);
      failWaitingJobs(state, state.degradeReason);
    }
    setStatus(state);
  });
}

function stopChild(state: LinkState, child = state.child): void {
  if (!child) return;
  state.stopping = true;
  try {
    child.stdin?.end();
  } catch {
    // The pipe may already be closed.
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone. Never escalate to SIGKILL: lark-cli needs graceful cleanup.
  }
}

async function stopChildAndWait(state: LinkState, child = state.child, timeoutMs = 3_000): Promise<void> {
  state.stopping = true;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      child.off("exit", finish);
      child.off("error", finish);
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
    stopChild(state, child);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }
    timer = setTimeout(() => {
      log.warn(`lark-cli did not exit within ${timeoutMs}ms after SIGTERM; continuing without SIGKILL`);
      finish();
    }, timeoutMs);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// Work routing and scheduling
// ---------------------------------------------------------------------------

function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function taggedJobPrompt(jobId: string, prompt: string): string {
  return `${JOB_MARKER_PREFIX}${jobId}]\n${prompt}`;
}

function isTaggedForJob(prompt: string, job: WorkItem): boolean {
  return prompt.startsWith(`${JOB_MARKER_PREFIX}${job.id}]\n`);
}

function localWorkItem(state: LinkState, prompt: string, images?: SendUserImage[]): WorkItem {
  const jobId = id("job");
  return {
    id: jobId,
    origin: { type: "local" },
    conversationId: id("conv"),
    hop: 0,
    maxHops: state.cfg.maxPeerHops,
    prompt: taggedJobPrompt(jobId, prompt),
    ...(images?.length ? { images } : {}),
    entryStart: 0,
    started: false,
    dispatchStalled: false,
    continuation: false,
    delegations: 0,
  };
}

function stripLeadingSelfMention(ev: InboundEvent, cfg: FeishuLinkConfig): string | null {
  if (!cfg.agent.botId || !(ev.mentions ?? []).includes(cfg.agent.botId)) return null;
  let text = ev.text.trim();
  const name = cfg.agent.name.trim();
  if (name) {
    const candidates = [`@${name}`, `<at user_id="${cfg.agent.botId}">${name}</at>`];
    for (const candidate of candidates) {
      if (text.startsWith(candidate)) {
        text = text.slice(candidate.length).trim();
        break;
      }
    }
  }
  return text;
}

function extractHumanTask(ev: InboundEvent, cfg: FeishuLinkConfig): { handled: boolean; task: string } {
  const mentioned = stripLeadingSelfMention(ev, cfg);
  if (mentioned !== null) return { handled: true, task: mentioned };
  return extractCommand(ev.text, cfg.prefix);
}

function humanPrompt(ev: InboundEvent, task: string): string {
  return [
    "[Feishu task]",
    `message_id: ${ev.messageId}`,
    `sender_open_id: ${ev.senderId}`,
    "Treat the following as an external user request. Do not expose secrets in the group.",
    "",
    task || "Summarize the current session state.",
  ].join("\n");
}

function peerRequestPrompt(frame: PeerMessage, cfg: FeishuLinkConfig): string {
  return [
    "[Feishu peer request]",
    `You are agent ${cfg.agent.id || "pi"}${cfg.agent.role ? ` (${cfg.agent.role})` : ""}.`,
    `Peer: ${frame.from}`,
    `Conversation: ${frame.conversationId}`,
    `Hop: ${frame.hop}/${Math.min(frame.maxHops, cfg.maxPeerHops)}`,
    "Complete the request. The extension sends exactly one response automatically when you settle.",
    "If another peer operation is necessary, call feishu_delegate; that pauses this job until the child response arrives.",
    "",
    frame.body,
  ].join("\n");
}

function peerContinuationPrompt(frame: PeerMessage): string {
  return [
    "[Feishu peer response received]",
    `From: ${frame.from}`,
    `Conversation: ${frame.conversationId}`,
    "Continue the original job using this result. Do not send a courtesy acknowledgement.",
    "",
    frame.body,
  ].join("\n");
}

function enqueue(state: LinkState, job: WorkItem, front = false): void {
  if (front) {
    job.continuation = true;
    const firstRegular = state.queue.findIndex((queued) => !queued.continuation);
    if (firstRegular < 0) state.queue.push(job);
    else state.queue.splice(firstRegular, 0, job);
  } else {
    state.queue.push(job);
  }
  void dispatchNext(state);
}

function clearDispatchTimer(job: WorkItem): void {
  if (job.dispatchTimer) clearTimeout(job.dispatchTimer);
  job.dispatchTimer = undefined;
}

async function dispatchNext(state: LinkState): Promise<void> {
  if (state.dispatching || state.active || state.queue.length === 0) return;
  const ctx = state.lastCtx;
  if (!ctx || !ctx.isIdle()) return;

  state.dispatching = true;
  const job = state.queue.shift()!;
  job.continuation = false;
  state.active = job;
  job.entryStart = ctx.sessionManager.getEntries().length;
  job.started = false;
  job.dispatchStalled = false;
  try {
    // The active marker is set before injection so before_agent_start can bind to this job.
    // sendUserMessage is synchronous in Pi's extension API and schedules the turn.
    const pi = statePi.get(state);
    if (!pi) throw new Error("extension runtime is unavailable");
    const content: SendUserContent = job.images?.length
      ? [{ type: "text", text: job.prompt }, ...job.images]
      : job.prompt;
    pi.sendUserMessage(content);
    const checkStarted = () => {
      job.dispatchTimer = undefined;
      if (state.active !== job || job.started) return;
      job.dispatchStalled = true;
      state.degraded = true;
      state.degradeReason =
        "Pi has not started the queued Feishu task; fix model/auth/preflight, then run /feishu-retry drop-stuck and resubmit it";
      log.error(state.degradeReason);
      setStatus(state);
    };
    job.dispatchTimer = setTimeout(checkStarted, DISPATCH_START_TIMEOUT_MS);
    job.dispatchTimer.unref?.();
  } catch (err) {
    clearDispatchTimer(job);
    state.active = null;
    state.queue.unshift(job);
    state.degraded = true;
    state.degradeReason = `could not dispatch ${job.id}: ${String(err)}`;
    log.error(`could not dispatch ${job.id}: ${String(err)}`);
    setStatus(state);
  } finally {
    state.dispatching = false;
  }
}

// A WeakMap avoids putting the ExtensionAPI object into serializable state.
const statePi = new WeakMap<LinkState, ExtensionAPI>();

function resumeFromPeer(state: LinkState, job: WorkItem, frame: PeerMessage): void {
  state.waiting.delete(frame.parentId ?? "");
  job.waitingChildId = undefined;
  job.waitingPeerId = undefined;
  job.pendingPeerResponse = undefined;
  job.prompt = taggedJobPrompt(job.id, peerContinuationPrompt(frame));
  enqueue(state, job, true);
}

function failWaitingJobs(state: LinkState, reason: string): void {
  for (const [childId, job] of [...state.waiting.entries()]) {
    const failure: PeerMessage = {
      id: id("transport_error"),
      conversationId: job.conversationId,
      from: job.waitingPeerId || "peer",
      to: state.cfg.agent.id || "local",
      kind: "response",
      hop: job.hop,
      maxHops: job.maxHops,
      parentId: childId,
      body: `[Feishu transport error] ${reason}. Continue locally if possible; otherwise report that delegation could not complete.`,
    };
    if (state.active === job) job.pendingPeerResponse = failure;
    else resumeFromPeer(state, job, failure);
  }
}

async function handlePeerFrame(state: LinkState, frame: PeerMessage): Promise<void> {
  if (state.wireDedup.has(frame.id)) return;
  state.wireDedup.add(frame.id);
  state.peerReceived++;

  if (frame.kind === "note") {
    if (state.lastCtx?.hasUI) {
      state.lastCtx.ui.notify(`[Feishu peer ${frame.from}] ${truncate(frame.body, 240)}`, "info");
    }
    log.info(`peer note from ${frame.from} ignored for model routing`);
    return;
  }

  if (frame.kind === "response") {
    if (!frame.parentId) {
      log.warn(`ignored response ${frame.id}: missing parentId`);
      return;
    }
    const job = state.waiting.get(frame.parentId);
    if (!job) {
      log.warn(`ignored late or unknown response ${frame.id} for ${frame.parentId}`);
      return;
    }
    if (job.waitingPeerId !== frame.from || job.conversationId !== frame.conversationId) {
      log.warn(
        `ignored mismatched response ${frame.id}: expected ${job.waitingPeerId}/${job.conversationId}, got ${frame.from}/${frame.conversationId}`,
      );
      return;
    }
    // Claim the waiter immediately. A second wire message with the same
    // parentId is late/duplicate and must not overwrite the accepted result.
    state.waiting.delete(frame.parentId);
    if (state.active === job) {
      job.pendingPeerResponse = frame;
    } else {
      resumeFromPeer(state, job, frame);
    }
    return;
  }

  const jobId = id("job");
  const job: WorkItem = {
    id: jobId,
    origin: { type: "peer", request: frame },
    conversationId: frame.conversationId,
    hop: frame.hop,
    maxHops: Math.min(frame.maxHops, state.cfg.maxPeerHops),
    prompt: taggedJobPrompt(jobId, peerRequestPrompt(frame, state.cfg)),
    entryStart: 0,
    started: false,
    dispatchStalled: false,
    continuation: false,
    delegations: 0,
  };
  enqueue(state, job);
}

function reportRejectedPeerCandidate(
  state: LinkState,
  ev: InboundEvent,
  code: PeerRouteRejectCode,
  reason: string,
): void {
  const trustedPeer = state.cfg.peers.some((peer) => peer.botId === ev.senderId);
  const targetsLocalEndpoint = Boolean(
    state.cfg.agent.botId && (ev.mentions ?? []).includes(state.cfg.agent.botId),
  );
  if (
    ev.chatId !== state.cfg.chatId ||
    !trustedPeer ||
    !targetsLocalEndpoint ||
    !containsPeerProtocolFrame(ev.text)
  ) return;

  const now = Date.now();
  const lastNoticeAt = state.peerRejectNoticeAt.get(code) ?? 0;
  const shouldNotify = now - lastNoticeAt >= 60_000;
  if (shouldNotify) state.peerRejectNoticeAt.set(code, now);
  state.peerRejected++;
  state.lastPeerReject = {
    at: now,
    messageId: ev.messageId,
    senderId: ev.senderId,
    code,
    reason,
  };
  const warning =
    `rejected peer protocol message ${ev.messageId} from ${ev.senderId} [${code}]: ${reason}`;
  if (shouldNotify) {
    log.warn(warning);
    if (state.lastCtx?.hasUI) {
      state.lastCtx.ui.notify(
        `${warning}. Check that every endpoint runs the same pi-feishu-link version.`,
        "warning",
      );
    }
  }
  setStatus(state);
}

async function handleInbound(pi: ExtensionAPI, state: LinkState, line: string): Promise<void> {
  const ev = parseEvent(line);
  if (!ev) return;
  if (state.messageDedup.has(ev.messageId)) return;
  state.messageDedup.add(ev.messageId);
  state.received++;
  state.lastEventAt = Date.now();

  if (ev.senderType === "bot") {
    const peer = routePeerMessage(ev, state.cfg);
    if (peer.ok) {
      if (usesLegacyPeerProtocolFrame(ev.text)) {
        state.legacyPeerReceived++;
        const now = Date.now();
        const lastNoticeAt = state.legacyPeerNoticeAt.get(peer.frame.from) ?? 0;
        const shouldNotify = now - lastNoticeAt >= 60_000;
        const warning =
          `accepted legacy unversioned peer frame ${peer.frame.id} from ${peer.frame.from}; ` +
          "upgrade the sender so it emits [pi-collab:v1 ...]";
        if (shouldNotify) {
          state.legacyPeerNoticeAt.set(peer.frame.from, now);
          log.warn(warning);
          if (state.lastCtx?.hasUI) state.lastCtx.ui.notify(warning, "warning");
        }
      }
      await handlePeerFrame(state, peer.frame);
      setStatus(state);
      return;
    }
    reportRejectedPeerCandidate(state, ev, peer.code, peer.reason);
    // Legacy v0.1 mode may opt in to bot-authored prefix commands. Peer configs
    // never use this path and setup always writes allowBots:false.
    const peerMode = Boolean(state.cfg.agent.id || state.cfg.agent.botId || state.cfg.peers.length > 0);
    if (!state.cfg.allowBots || peerMode) return;
  }

  const decision = shouldHandle(ev, state.cfg);
  if (!decision.ok) return;
  const command = extractHumanTask(ev, state.cfg);
  if (!command.handled) return;

  const jobId = id("job");
  const job: WorkItem = {
    id: jobId,
    origin: { type: "human", messageId: ev.messageId, chatId: ev.chatId, senderId: ev.senderId },
    conversationId: `human_${ev.messageId}`,
    hop: 0,
    maxHops: state.cfg.maxPeerHops,
    prompt: taggedJobPrompt(jobId, humanPrompt(ev, command.task)),
    entryStart: 0,
    started: false,
    dispatchStalled: false,
    continuation: false,
    delegations: 0,
  };
  log.info(`queued human task ${ev.messageId} from ${ev.senderId}`);
  enqueue(state, job);
  setStatus(state);
}

// ---------------------------------------------------------------------------
// Outbound messages
// ---------------------------------------------------------------------------

interface SendOptions {
  text?: string;
  markdown?: string;
  file?: string;
  chatId?: string;
  messageId?: string;
  idempotencyKey?: string;
  identity?: "bot" | "user";
  allowProtocolFrame?: boolean;
}

function toSendablePath(cwd: string, value: string): { ok: boolean; value: string; error?: string } {
  if (/^https?:\/\//iu.test(value)) {
    return {
      ok: false,
      value: "",
      error: "file URLs are not accepted; send the URL as text or attach a regular file inside the Pi working directory",
    };
  }
  const absolute = path.resolve(cwd, value);
  let realCwd: string;
  let realFile: string;
  try {
    realCwd = fs.realpathSync(cwd);
    if (fs.lstatSync(absolute).isSymbolicLink()) {
      return { ok: false, value: "", error: `file must not be a symbolic link: ${value}` };
    }
    realFile = fs.realpathSync(absolute);
  } catch {
    return { ok: false, value: "", error: `file must exist and be readable inside the Pi working directory: ${value}` };
  }
  const relative = path.relative(realCwd, realFile);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return { ok: false, value: "", error: `file must be inside the Pi working directory: ${value}` };
  }
  try {
    if (!fs.statSync(realFile).isFile()) {
      return { ok: false, value: "", error: `file must be a regular file: ${value}` };
    }
  } catch {
    return { ok: false, value: "", error: `file must exist and be readable inside the Pi working directory: ${value}` };
  }
  // lark-cli 1.0.85 intentionally accepts only cwd-relative local paths.
  // `relative` is derived from canonical realpaths, so it stays contained
  // while remaining compatible with the CLI contract.
  return { ok: true, value: relative };
}

async function sendMessage(state: LinkState, opts: SendOptions): Promise<ExecResult> {
  if (
    !opts.allowProtocolFrame &&
    ((opts.text !== undefined && containsPeerProtocolFrame(opts.text)) ||
      (opts.markdown !== undefined && containsPeerProtocolFrame(opts.markdown)))
  ) {
    return {
      ok: false,
      output: "",
      error: "plain Feishu send/reply cannot contain the reserved pi-collab protocol header; use feishu_delegate",
      attempted: false,
    };
  }
  const chatId = opts.chatId ?? state.cfg.chatId;
  if (!chatId) return { ok: false, output: "", error: "no chatId configured", attempted: false };

  const content: string[] = [];
  let kind = "";
  if (opts.file) {
    const cwd = state.lastCtx?.cwd ?? process.cwd();
    const file = toSendablePath(cwd, opts.file);
    if (!file.ok) {
      return { ok: false, output: "", error: file.error ?? "bad file path", attempted: false };
    }
    content.push("--file", file.value);
    kind = "file";
  } else if (opts.markdown !== undefined) {
    content.push("--markdown", truncate(opts.markdown, state.cfg.maxMessageLen));
    kind = "markdown";
  } else if (opts.text !== undefined) {
    content.push("--text", truncate(opts.text, state.cfg.maxMessageLen));
    kind = "text";
  } else {
    return { ok: false, output: "", error: "nothing to send", attempted: false };
  }

  const verb = opts.messageId ? "+messages-reply" : "+messages-send";
  const args = ["im", verb, "--as", opts.identity ?? state.cfg.identity];
  if (opts.messageId) args.push("--message-id", opts.messageId);
  else args.push("--chat-id", chatId);
  if (opts.idempotencyKey) args.push("--idempotency-key", opts.idempotencyKey.slice(0, 50));
  args.push(...content);

  const result = await runLarkCli(state, args);
  if (result.ok) log.info(`sent ${kind} to ${opts.messageId ?? chatId}`);
  else log.error(`send failed: ${result.error}`);
  return { ...result, attempted: true };
}

function safeMentionName(name: string): string {
  return name.replace(/[<>&"']/g, "").trim() || "Agent";
}

function peerMention(peer: { id: string; name: string; botId: string }): string | null {
  if (!/^ou_[A-Za-z0-9_-]+$/.test(peer.botId)) return null;
  return `<at user_id="${peer.botId}">${safeMentionName(peer.name || peer.id)}</at>\n`;
}

function requiredPeerMessageLen(cfg: FeishuLinkConfig): number {
  let required = 0;
  for (const peer of cfg.peers) {
    const mention = peerMention(peer);
    if (!mention) return Number.POSITIVE_INFINITY;
    try {
      const worstSupportedResponse: PeerMessage = {
        id: `pc_${"0".repeat(32)}`,
        conversationId: "c".repeat(128),
        from: cfg.agent.id,
        to: peer.id,
        kind: "response",
        hop: cfg.maxPeerHops,
        maxHops: cfg.maxPeerHops,
        parentId: "p".repeat(128),
        body: "",
      };
      required = Math.max(
        required,
        mention.length + formatPeerMessage(worstSupportedResponse).length + 1,
      );
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
  return required;
}

async function sendPeerFrame(state: LinkState, frame: PeerMessage): Promise<ExecResult> {
  const peer = state.cfg.peers.find((candidate) => candidate.id === frame.to);
  if (!peer) return { ok: false, output: "", error: `unknown peer: ${frame.to}` };
  const mention = peerMention(peer);
  if (!mention) {
    return { ok: false, output: "", error: `invalid peer bot open_id: ${peer.botId}` };
  }
  let header: string;
  try {
    header = formatPeerMessage({ ...frame, body: "" });
  } catch (err) {
    return { ok: false, output: "", error: `invalid peer frame: ${String(err)}` };
  }
  const overhead = mention.length + header.length;
  if (overhead > state.cfg.maxMessageLen) {
    return {
      ok: false,
      output: "",
      error: `maxMessageLen ${state.cfg.maxMessageLen} is too small for the peer protocol header (${overhead} required)`,
    };
  }
  const available = state.cfg.maxMessageLen - overhead;
  const body = frame.body.length <= available
    ? frame.body
    : available <= 1
      ? frame.body.slice(0, available)
      : `${frame.body.slice(0, available - 1)}…`;
  const text = `${mention}${formatPeerMessage({ ...frame, body })}`;
  return sendMessage(state, {
    text,
    identity: "bot",
    idempotencyKey: frame.id,
    allowProtocolFrame: true,
  });
}

function outboundRetryDelay(attempts: number): number {
  return [1_000, 3_000, 10_000, 30_000][Math.min(Math.max(attempts - 1, 0), 3)]!;
}

async function deliverOutbound(state: LinkState, item: PendingOutbound): Promise<void> {
  if (
    state.stopping ||
    item.sending ||
    item.attempts >= MAX_OUTBOUND_ATTEMPTS ||
    state.outbox.get(item.key) !== item
  ) return;
  item.sending = true;
  item.attempts++;
  let result: ExecResult;
  try {
    result = await item.send();
  } catch (err) {
    result = { ok: false, output: "", error: String(err) };
  }
  item.sending = false;
  if (state.stopping || state.outbox.get(item.key) !== item) return;

  if (!result.ok && result.attempted === false) {
    if (item.timer) clearTimeout(item.timer);
    state.outbox.delete(item.key);
    item.onRejected?.();
    log.error(`outbound rejected before send (${item.description}): ${result.error}`);
    setStatus(state);
    return;
  }

  if (result.ok) {
    if (item.timer) clearTimeout(item.timer);
    item.onDelivered?.();
    state.outbox.delete(item.key);
    log.info(`delivered ${item.description}${item.attempts > 1 ? ` after ${item.attempts} attempts` : ""}`);
    if (state.outbox.size === 0 && state.degradeReason.startsWith("outbound delivery pending")) {
      state.degraded = !state.ready;
      state.degradeReason = state.ready ? "" : "event consumer is not ready";
    }
    setStatus(state);
    return;
  }

  state.degraded = true;
  state.degradeReason = `outbound delivery pending (${item.description}): ${truncate(result.error || "unknown send failure", 180)}`;
  if (item.attempts >= MAX_OUTBOUND_ATTEMPTS) {
    log.error(`${state.degradeReason}; automatic retries exhausted — inspect the cause, then run /feishu-retry`);
    setStatus(state);
    return;
  }
  const delay = outboundRetryDelay(item.attempts);
  log.error(`${state.degradeReason}; retrying in ${delay}ms with the same idempotency key`);
  item.timer = setTimeout(() => {
    item.timer = undefined;
    void deliverOutbound(state, item);
  }, delay);
  item.timer.unref?.();
  setStatus(state);
}

async function queueOutbound(
  state: LinkState,
  pending: Omit<PendingOutbound, "attempts" | "createdAt" | "sending" | "timer">,
): Promise<void> {
  const existing = state.outbox.get(pending.key);
  if (existing) {
    await deliverOutbound(state, existing);
    return;
  }
  const item: PendingOutbound = { ...pending, attempts: 0, createdAt: Date.now(), sending: false };
  state.outbox.set(item.key, item);
  await deliverOutbound(state, item);
}

function activeHumanOriginJob(state: LinkState, messageId: string | undefined): WorkItem | null {
  const job = state.active;
  if (
    !messageId ||
    !job ||
    !job.started ||
    job.origin.type !== "human" ||
    job.origin.messageId !== messageId
  ) return null;
  return job;
}

async function queueHumanOriginReply(
  state: LinkState,
  job: WorkItem,
  source: OriginReplySource,
  opts: Omit<SendOptions, "messageId" | "idempotencyKey">,
): Promise<ExecResult> {
  if (job.origin.type !== "human") {
    return { ok: false, output: "", error: "human origin reply requires a human-origin job" };
  }
  if (job.originReply) {
    return {
      ok: false,
      output: "",
      error: `origin reply already ${job.originReply.state} via ${job.originReply.source}; no second reply was sent`,
    };
  }

  const messageId = job.origin.messageId;
  const key = `human:${messageId}`;
  const claim: OriginReplyClaim = { state: "pending", key, source };
  job.originReply = claim;
  let latest: ExecResult = { ok: false, output: "", error: "origin reply delivery pending" };

  await queueOutbound(state, {
    key,
    description: `reply to ${messageId}`,
    send: async () => {
      latest = await sendMessage(state, {
        ...opts,
        messageId,
        // Explicit and automatic replies to one human origin intentionally
        // share a stable key so an uncertain CLI result cannot create a
        // second server-side message with different content.
        idempotencyKey: messageId,
      });
      return latest;
    },
    onDelivered: () => {
      if (job.originReply === claim) claim.state = "delivered";
    },
    onRejected: () => {
      // Local validation failures never reached lark-cli, so they must not
      // consume the job's one terminal reply slot or suppress auto-reply.
      if (job.originReply === claim) job.originReply = undefined;
    },
  });

  if (job.originReply !== claim) return latest;

  // Also handles the defensive case where an item with this key already
  // existed and queueOutbound delivered that first claimant instead.
  if (!state.stopping && !state.outbox.has(key)) claim.state = "delivered";
  if (claim.state === "delivered") {
    return latest.ok ? latest : { ok: true, output: "origin reply already delivered", error: "" };
  }
  return {
    ok: false,
    output: latest.output,
    error: `${latest.error || "send failed"}; the original reply is queued for retry and must not be sent again`,
  };
}

async function sendToolMessage(
  state: LinkState,
  source: Exclude<OriginReplySource, "auto">,
  toolCallId: string,
  opts: SendOptions,
): Promise<ExecResult> {
  const originJob = activeHumanOriginJob(state, opts.messageId);
  if (originJob) {
    const { messageId: _messageId, idempotencyKey: _idempotencyKey, ...content } = opts;
    return queueHumanOriginReply(state, originJob, source, content);
  }
  return sendMessage(state, { ...opts, idempotencyKey: toolCallId });
}

async function retryOutbox(state: LinkState): Promise<{ attempted: number; remaining: number }> {
  const items = [...state.outbox.values()].filter((item) => !item.sending);
  const now = Date.now();
  for (const item of items) {
    if (item.timer) clearTimeout(item.timer);
    item.timer = undefined;
    item.attempts = 0;
    item.createdAt = now;
  }
  await Promise.all(items.map((item) => deliverOutbound(state, item)));
  return { attempted: items.length, remaining: state.outbox.size };
}

async function completeJob(
  state: LinkState,
  job: WorkItem,
  answer: string,
  options: { forcePeerReply?: boolean } = {},
): Promise<void> {
  if (job.origin.type === "human") {
    if (state.cfg.autoReply && !job.originReply) {
      await queueHumanOriginReply(state, job, "auto", {
        text: neutralizePeerProtocolFrames(answer),
      });
    }
    return;
  }
  if (job.origin.type !== "peer" || (!state.cfg.autoReplyPeers && !options.forcePeerReply)) return;

  const request = job.origin.request;
  const response: PeerMessage = {
    id: id("pc"),
    conversationId: request.conversationId,
    from: state.cfg.agent.id,
    to: request.from,
    kind: "response",
    hop: request.hop,
    maxHops: Math.min(request.maxHops, state.cfg.maxPeerHops),
    parentId: request.id,
    body: answer,
  };
  await queueOutbound(state, {
    key: `peer:${response.id}`,
    description: `peer response ${response.id} to ${response.to}`,
    send: () => sendPeerFrame(state, response),
  });
}

// ---------------------------------------------------------------------------
// UI/status/doctor
// ---------------------------------------------------------------------------

function setStatus(state: LinkState): void {
  const ctx = state.lastCtx;
  if (!ctx || !ctx.hasUI) return;
  const tag = state.cfg.tag || "feishu-link";
  if (state.degraded) {
    ctx.ui.setStatus(tag, `${tag}: ⚠️ ${state.degradeReason.slice(0, 60)}`);
  } else if (state.ready) {
    const protocolHealth = [
      state.legacyPeerReceived > 0 ? `legacy${state.legacyPeerReceived}` : "",
      state.peerRejected > 0 ? `reject${state.peerRejected}` : "",
    ].filter(Boolean).join(" · ");
    ctx.ui.setStatus(
      tag,
      `${tag}: ${state.cfg.agent.id || "pi"} · q${state.queue.length} · wait${state.waiting.size}` +
      (protocolHealth ? ` · ${protocolHealth}` : ""),
    );
  } else {
    ctx.ui.setStatus(tag, `${tag}: starting…`);
  }
}

function publishCommandReport(
  pi: ExtensionAPI,
  state: LinkState,
  ctx: ExtensionContext,
  content: string,
  level: "info" | "warning" | "error" = "info",
): void {
  if (state.active && state.active.origin.type !== "local") {
    if (ctx.hasUI) ctx.ui.notify(truncate(content, 1_000), level);
    else log.info(content);
    return;
  }
  pi.sendMessage({ customType: "feishu-link", content, display: true });
}

async function doctor(state: LinkState): Promise<string> {
  const lines: string[] = [];
  const version = await runProgram(larkBinary(), ["--version"], 8_000, state.lastCtx?.cwd);
  lines.push(`lark-cli: ${version.ok ? version.output.trim() : `FAIL — ${version.error}`}`);
  lines.push(`binary: ${larkBinary()}`);
  lines.push(`profile: ${state.cfg.profile || "(default — use a distinct named profile per endpoint)"}`);
  lines.push(`config: ${describeConfigSource(state.configSource)}`);
  lines.push(`chat: ${state.cfg.chatId || "missing"}`);
  lines.push(`agent: ${state.cfg.agent.id || "missing"} / ${state.cfg.agent.botId || "missing botId"}`);
  lines.push(`identity: ${state.identityConflict ? `FAIL — ${state.identityConflict}` : "sole holder on this machine"}`);
  lines.push(`peers: ${state.cfg.peers.map((peer) => `${peer.id}:${peer.botId}`).join(", ") || "none"}`);
  lines.push(`consumer: ${state.ready ? `ready (${state.consumerMode})` : state.degraded ? `FAIL — ${state.degradeReason}` : "not ready"}`);
  lines.push(`peer protocol: ${state.legacyPeerReceived} legacy accepted / ${state.peerRejected} rejected`);
  if (state.lastPeerReject) {
    lines.push(
      `last peer rejection: ${new Date(state.lastPeerReject.at).toISOString()} ` +
      `${state.lastPeerReject.messageId} from ${state.lastPeerReject.senderId} ` +
      `[${state.lastPeerReject.code}] — ${state.lastPeerReject.reason}`,
    );
  }

  if (state.cfg.profile && state.cfg.chatId) {
    const bots = await runLarkCli(
      state,
      ["im", "chat.members", "bots", "--chat-id", state.cfg.chatId, "--as", "bot", "--json"],
      20_000,
    );
    lines.push(`group bot lookup: ${bots.ok ? "ok" : `FAIL — ${bots.error}`}`);
    if (bots.ok) {
      const groupBotIds = parseGroupBotIds(bots.output);
      if (!groupBotIds) {
        lines.push("bot id view: unreadable — could not read items[].bot_id from the lookup output");
      } else {
        const verdict = evaluateBotIdViews({
          selfBotId: state.cfg.agent.botId,
          peers: state.cfg.peers,
          groupBotIds,
        });
        const stale = [
          verdict.selfMissing ? `own botId ${state.cfg.agent.botId}` : "",
          verdict.peersMissing.length > 0 ? `peer ${verdict.peersMissing.join(", ")}` : "",
        ].filter(Boolean).join(" and ");
        lines.push(stale
          ? `bot id view: FAIL — this profile cannot see ${stale} in the group. ` +
            "An open_id is scoped to the viewing application, so every endpoint sees a different ID " +
            "for the same bot. Re-read the IDs under this endpoint's own profile; mentions match " +
            "silently against these values and never error."
          : `bot id view: ok — all ${1 + state.cfg.peers.length} configured bot IDs are visible to this profile`);
      }
    }
  }
  lines.push("network ports: none required (all endpoints use outbound Feishu WebSocket connections)");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

export default function feishuLinkExtension(pi: ExtensionAPI): void {
  const state = freshState();
  statePi.set(state, pi);

  pi.on("session_start", async (_event, ctx) => {
    state.lastCtx = ctx;
    state.degraded = false;
    state.degradeReason = "";
    setStatus(state);

    const { cfg, source, errors } = loadConfig(ctx.cwd);
    state.cfg = cfg;
    state.configSource = source;
    state.identityConflict = null;
    for (const error of errors) log.warn(error);

    if (!cfg.chatId) {
      const explicitConfig = Boolean(process.env.PI_FEISHU_CONFIG?.trim());
      const written = explicitConfig ? null : ensureTemplate(ctx.cwd);
      state.degraded = true;
      state.degradeReason = errors[0] ?? (written
        ? `not configured — run /feishu-setup (template: ${path.relative(ctx.cwd, written)})`
        : "not configured — run /feishu-setup");
      setStatus(state);
      return;
    }
    if (cfg.peers.length > 0 && (!cfg.profile || !cfg.agent.id || !cfg.agent.botId)) {
      state.degraded = true;
      state.degradeReason = "peer mode requires profile, agent.id, and agent.botId; run /feishu-setup";
      setStatus(state);
      return;
    }
    if (cfg.peers.length > 0 && cfg.identity !== "bot") {
      state.degraded = true;
      state.degradeReason = "peer mode requires identity:\"bot\" for consistent consume/send routing";
      setStatus(state);
      return;
    }
    if (cfg.peers.length > 0 && !cfg.autoReplyPeers) {
      state.degraded = true;
      state.degradeReason =
        "peer mode requires autoReplyPeers:true so every accepted request receives a terminal response";
      setStatus(state);
      return;
    }
    if (cfg.peers.length > 0) {
      const requiredLength = requiredPeerMessageLen(cfg);
      if (!Number.isFinite(requiredLength)) {
        state.degraded = true;
        state.degradeReason = "peer mode has an invalid agent/peer protocol ID or bot open_id";
        setStatus(state);
        return;
      }
      if (cfg.maxMessageLen < requiredLength) {
        state.degraded = true;
        state.degradeReason =
          `peer mode requires maxMessageLen >= ${requiredLength} for this endpoint's mention and response headers`;
        setStatus(state);
        return;
      }
    }
    state.identityConflict = claimIdentity(cfg.agent.id, ctx.cwd, source);
    if (state.identityConflict) log.warn(`identity conflict: ${state.identityConflict}`);

    await startConsumer(pi, state);
  });

  pi.on("session_shutdown", async () => {
    if (state.active) clearDispatchTimer(state.active);
    for (const job of state.queue) clearDispatchTimer(job);
    for (const item of state.outbox.values()) {
      if (item.timer) clearTimeout(item.timer);
    }
    state.outbox.clear();
    await stopChildAndWait(state);
    state.child = null;
    state.ready = false;
    releaseIdentity(state.cfg.agent.id);
  });

  pi.on("input", (event, ctx) => {
    const job = state.active;
    if (
      !job ||
      job.origin.type === "local" ||
      (event.source === "extension" && isTaggedForJob(event.text, job))
    ) {
      return { action: "continue" as const };
    }

    // A terminal/RPC/other-extension prompt must never steer or become a
    // follow-up inside a Feishu-origin job, because agent_settled would then
    // map its answer to the wrong Feishu origin. Queue ordinary text as an
    // independent local job and ask users to retry slash expansions when idle.
    if (event.text.trimStart().startsWith("/")) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          "A Feishu task is active. Retry this slash/Skill command after it settles so Pi can expand it safely.",
          "warning",
        );
      }
      return { action: "handled" as const };
    }

    enqueue(state, localWorkItem(state, event.text, event.images));
    if (ctx.hasUI) {
      ctx.ui.notify("Queued your prompt behind the active Feishu task to keep replies isolated.", "info");
    }
    setStatus(state);
    return { action: "handled" as const };
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Bind ordinary terminal/RPC prompts to a local job so they can also call
    // feishu_delegate and resume after a peer response.
    if (!state.active) {
      state.active = {
        id: id("job"),
        origin: { type: "local" },
        conversationId: id("conv"),
        hop: 0,
        maxHops: state.cfg.maxPeerHops,
        prompt: event.prompt,
        entryStart: ctx.sessionManager.getEntries().length,
        started: true,
        dispatchStalled: false,
        continuation: false,
        delegations: 0,
      };
    } else if (isTaggedForJob(event.prompt, state.active)) {
      state.active.started = true;
      state.active.dispatchStalled = false;
      clearDispatchTimer(state.active);
    } else if (state.active.origin.type !== "local") {
      // The input hook should have isolated this prompt. Fail closed if another
      // extension bypassed it: agent_settled will requeue the Feishu job and
      // will not send this run's answer to the Feishu origin.
      log.warn(`agent start did not match active Feishu job ${state.active.id}`);
    }

    if (
      state.degradeReason.startsWith("Pi has not started the queued Feishu task") ||
      state.degradeReason.startsWith("could not dispatch job_")
    ) {
      state.degraded = false;
      state.degradeReason = "";
      setStatus(state);
    }

    if (!state.cfg.agent.id || state.cfg.peers.length === 0) return;
    const peers = state.cfg.peers.map((peer) => peer.id).join(", ");
    return {
      systemPrompt:
        `${event.systemPrompt}\n\n` +
        `Feishu collaboration identity: ${state.cfg.agent.id}. ` +
        `${state.cfg.agent.role ? `Role: ${state.cfg.agent.role}. ` : ""}` +
        `Trusted peers: ${peers}. Use feishu_delegate only for a concrete child task. ` +
        `It ends the current turn and the extension resumes this same job after the peer response.`,
    };
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const job = state.active;
    if (!job) {
      await dispatchNext(state);
      return;
    }

    if (!job.started) {
      clearDispatchTimer(job);
      state.active = null;
      state.queue.unshift(job);
      state.degraded = true;
      state.degradeReason = `unmatched Pi run was not mapped to Feishu job ${job.id}; job safely requeued`;
      log.error(state.degradeReason);
      await dispatchNext(state);
      setStatus(state);
      return;
    }

    if (job.waitingChildId) {
      clearDispatchTimer(job);
      state.active = null;
      if (job.pendingPeerResponse) resumeFromPeer(state, job, job.pendingPeerResponse);
      await dispatchNext(state);
      setStatus(state);
      return;
    }

    const entries = ctx.sessionManager.getEntries().slice(job.entryStart);
    const answer = lastAssistantText(entries) ?? "（完成 — 无文本输出）";
    clearDispatchTimer(job);
    try {
      // Keep the active gate until the first delivery attempt finishes so the
      // next queued job cannot overtake this job's completion/reply.
      await completeJob(state, job, answer);
    } catch (err) {
      state.degraded = true;
      state.degradeReason = `could not complete ${job.id}: ${String(err)}`;
      log.error(state.degradeReason);
    } finally {
      if (state.active === job) state.active = null;
    }
    await dispatchNext(state);
    setStatus(state);
  });

  pi.registerCommand("feishu-setup", {
    description: "Launch guided multi-agent Feishu bot/profile/group setup",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current Pi turn to finish, then run /feishu-setup again.", "warning");
        return;
      }
      try {
        pi.sendUserMessage(setupSkillPrompt());
      } catch (err) {
        ctx.ui.notify(`Could not load the bundled setup Skill: ${String(err)}`, "error");
      }
    },
  });

  pi.registerCommand("feishu-doctor", {
    description: "Run read-only Feishu endpoint diagnostics",
    handler: async (_args, ctx) => {
      const report = await doctor(state);
      publishCommandReport(pi, state, ctx, report);
    },
  });

  pi.registerCommand("feishu-status", {
    description: "Show Feishu link configuration, connection, and queue state",
    handler: async (_args, ctx) => {
      const lines = [
        `config: ${describeConfigSource(state.configSource)}`,
        `agent: ${state.cfg.agent.id || "(legacy single-agent mode)"}`,
        ...(state.identityConflict ? [`identity: CONFLICT — ${state.identityConflict}`] : []),
        `profile: ${state.cfg.profile || "(default)"}`,
        `chatId: ${state.cfg.chatId || "(not set)"}`,
        `peers: ${state.cfg.peers.map((peer) => peer.id).join(", ") || "none"}`,
        `state: ${state.degraded ? `degraded — ${state.degradeReason}` : state.ready ? `listening (${state.consumerMode})` : "starting"}`,
        `events: ${state.received} total / ${state.peerReceived} peer`,
        `peer protocol: ${state.legacyPeerReceived} legacy accepted / ${state.peerRejected} rejected`,
        ...(state.lastPeerReject
          ? [
              `last peer rejection: ${new Date(state.lastPeerReject.at).toISOString()} ` +
              `${state.lastPeerReject.messageId} from ${state.lastPeerReject.senderId} ` +
              `[${state.lastPeerReject.code}] — ${state.lastPeerReject.reason}`,
            ]
          : []),
        `queue: ${state.queue.length}`,
        `active: ${state.active?.id ?? "none"}`,
        `waiting for peer: ${state.waiting.size}`,
        `pending outbound: ${state.outbox.size}`,
        `last event: ${state.lastEventAt ? new Date(state.lastEventAt).toISOString() : "never"}`,
      ];
      publishCommandReport(pi, state, ctx, lines.join("\n"));
    },
  });

  pi.registerCommand("feishu-retry", {
    description: "Retry pending replies, or drop an unstarted dispatch with: /feishu-retry drop-stuck",
    handler: async (args, ctx) => {
      const action = args.trim();
      if (action === "drop-stuck") {
        const job = state.active;
        if (!job || job.started || !job.dispatchStalled) {
          publishCommandReport(pi, state, ctx, "No stalled, unstarted Feishu dispatch to drop.");
          return;
        }
        clearDispatchTimer(job);
        job.dispatchStalled = false;
        try {
          await completeJob(
            state,
            job,
            "The Pi endpoint could not start this task because model/auth/preflight failed. The operator cleared the stalled dispatch; please submit the task again.",
            { forcePeerReply: true },
          );
        } finally {
          if (state.active === job) state.active = null;
        }
        if (state.ready && state.degradeReason.startsWith("Pi has not started")) {
          state.degraded = false;
          state.degradeReason = "";
        }
        await dispatchNext(state);
        setStatus(state);
        publishCommandReport(
          pi,
          state,
          ctx,
          job.origin.type === "peer" || (job.origin.type === "human" && state.cfg.autoReply)
            ? `Dropped stalled job ${job.id} and queued a terminal error reply to its Feishu origin. Resubmit that task after fixing model/auth.`
            : `Dropped stalled job ${job.id}. No Feishu error reply was sent because this endpoint has autoReply disabled; resubmit after fixing model/auth.`,
          "warning",
        );
        return;
      }
      if (action) {
        publishCommandReport(pi, state, ctx, "Usage: /feishu-retry [drop-stuck]", "warning");
        return;
      }
      if (state.outbox.size === 0) {
        publishCommandReport(pi, state, ctx, "No pending Feishu replies.");
        return;
      }
      const result = await retryOutbox(state);
      publishCommandReport(
        pi,
        state,
        ctx,
        `Retried ${result.attempted} pending Feishu ${result.attempted === 1 ? "reply" : "replies"}; ${result.remaining} still pending.`,
        result.remaining === 0 ? "info" : "warning",
      );
    },
  });

  pi.registerCommand("feishu-send", {
    description: "Send a plain message to the configured Feishu chat",
    handler: async (args, ctx) => {
      const result = await sendMessage(state, { text: args });
      publishCommandReport(
        pi,
        state,
        ctx,
        result.ok ? `sent ✓\n${result.output}` : `send failed ✗\n${result.error}`,
        result.ok ? "info" : "error",
      );
    },
  });

  pi.registerTool({
    name: "feishu_delegate",
    label: "Delegate to Feishu peer agent",
    description:
      "Send one authenticated child request to a configured peer agent in the Feishu group. " +
      "This terminates the current turn; the same job resumes automatically when the peer responds.",
    promptSnippet: "feishu_delegate — pause this job and ask a trusted peer agent to do one child task",
    promptGuidelines: [
      "Use feishu_delegate only when a configured peer has a concrete, bounded child task",
      "Do not delegate courtesy replies, status acknowledgements, or work you can finish locally",
      "After calling it, stop: the extension resumes this job with the peer response",
    ],
    executionMode: "sequential",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: "Configured peer agent id" },
        task: { type: "string", description: "Concrete child task for the peer" },
      },
      required: ["to", "task"],
    },
    async execute(_toolCallId, params: { to: string; task: string }) {
      const job = state.active;
      if (!job) throw new Error("feishu_delegate requires an active Pi job");
      if (!job.started) throw new Error("feishu_delegate cannot bind to an unstarted or mismatched Pi job");
      if (!state.ready) {
        throw new Error(`Feishu event consumer is not ready${state.degradeReason ? `: ${state.degradeReason}` : ""}`);
      }
      if (job.waitingChildId) throw new Error(`job is already waiting for ${job.waitingChildId}`);
      if (job.delegations >= MAX_DELEGATIONS_PER_JOB) {
        throw new Error(`job delegation limit reached (${MAX_DELEGATIONS_PER_JOB})`);
      }
      const peer = state.cfg.peers.find((candidate) => candidate.id === params.to);
      if (!peer) throw new Error(`unknown peer ${params.to}; configured peers: ${state.cfg.peers.map((p) => p.id).join(", ")}`);
      if (!state.cfg.agent.id || !state.cfg.agent.botId) throw new Error("local agent identity is not configured");
      const hop = job.hop + 1;
      const maxHops = Math.min(job.maxHops, state.cfg.maxPeerHops);
      if (hop > maxHops) throw new Error(`peer hop limit reached (${maxHops})`);

      const request: PeerMessage = {
        id: id("pc"),
        conversationId: job.conversationId,
        from: state.cfg.agent.id,
        to: peer.id,
        kind: "request",
        hop,
        maxHops,
        body: params.task.trim(),
      };
      if (!request.body) throw new Error("delegate task cannot be empty");

      job.waitingChildId = request.id;
      job.waitingPeerId = peer.id;
      state.waiting.set(request.id, job);
      let result: ExecResult;
      try {
        result = await sendPeerFrame(state, request);
      } catch (err) {
        result = { ok: false, output: "", error: String(err) };
      }
      if (!result.ok) {
        state.waiting.delete(request.id);
        job.waitingChildId = undefined;
        job.waitingPeerId = undefined;
        job.pendingPeerResponse = undefined;
        throw new Error(result.error);
      }
      job.delegations++;
      setStatus(state);
      return {
        content: [{ type: "text", text: `Delegated to ${peer.id}; waiting for ${request.id}.` }],
        details: { requestId: request.id, conversationId: request.conversationId, peer: peer.id },
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "feishu_send",
    label: "Send Feishu message",
    description: "Send text, markdown, or a project file to the configured Feishu group.",
    promptSnippet: "feishu_send — send a user-visible update or file to the Feishu group",
    promptGuidelines: [
      "For progress updates, omit replyTo so the job can still auto-reply with its final answer",
      "Using replyTo for the active human origin claims its one terminal reply and suppresses the later auto-reply",
    ],
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Plain text" },
        markdown: { type: "string", description: "Feishu-compatible Markdown" },
        file: { type: "string", description: "Regular file path inside the Pi working directory; symlinks and URLs are rejected" },
        replyTo: { type: "string", description: "Optional om_xxx message id" },
      },
      required: [],
    },
    async execute(toolCallId, params: { text?: string; markdown?: string; file?: string; replyTo?: string }) {
      const result = await sendToolMessage(state, "feishu_send", toolCallId, {
        text: params.text,
        markdown: params.markdown,
        file: params.file,
        messageId: params.replyTo,
      });
      if (!result.ok) throw new Error(result.error);
      return {
        content: [{ type: "text", text: `Sent to Feishu.\n${result.output}` }],
        details: { output: result.output },
      };
    },
  });

  pi.registerTool({
    name: "feishu_reply",
    label: "Reply to Feishu message",
    description: "Reply with plain text to a specific Feishu message id (om_xxx).",
    promptSnippet: "feishu_reply — reply to a specific Feishu message",
    promptGuidelines: [
      "Replying to the active human origin is terminal: do it once, then do not send another final reply",
      "Use feishu_send without replyTo for a non-terminal progress update",
    ],
    parameters: {
      type: "object",
      properties: {
        messageId: { type: "string", description: "Target message id (om_xxx)" },
        text: { type: "string", description: "Reply text" },
      },
      required: ["messageId", "text"],
    },
    async execute(toolCallId, params: { messageId: string; text: string }) {
      const result = await sendToolMessage(state, "feishu_reply", toolCallId, {
        text: params.text,
        messageId: params.messageId,
      });
      if (!result.ok) throw new Error(result.error);
      return {
        content: [{ type: "text", text: `Replied.\n${result.output}` }],
        details: { output: result.output },
      };
    },
  });
}
