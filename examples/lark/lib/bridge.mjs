// service/bridge.ts
import { execFile, spawn } from "node:child_process";
import { createHash as createHash2, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

// service/lark.ts
import { createHash } from "node:crypto";
var PROGRAM = "lark-cli";
var MAX_PROFILES = 8;
var SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
var WITHHELD = /^(LATCH_|NODE_OPTIONS$)/u;
var PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/u;
var BRAND_RE = /^[a-z0-9_-]{1,24}$/iu;
var CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{4,128}$/u;
var OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{4,128}$/u;
var MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{4,128}$/u;
var THREAD_ID_RE = /^omt_[A-Za-z0-9_-]{4,128}$/u;
var CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu;
var TITLE_STRIP_CHARS = /[\p{Cc}\p{Cf}]/gu;
var MAX_TRIGGER_KEY = 128;
function cliEnvironment(base, home, extraPath = []) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== void 0 && !WITHHELD.test(name)) env[name] = value;
  }
  const path = [];
  for (const dir of [...extraPath, ...(base.PATH ?? "").split(":"), ...SYSTEM_PATH]) {
    if (dir && !path.includes(dir)) path.push(dir);
  }
  return {
    ...env,
    PATH: path.join(":"),
    HOME: home,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1"
  };
}
function validProfile(value) {
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  return PROFILE_RE.test(trimmed) ? trimmed : void 0;
}
function profileKey(profile) {
  return validProfile(profile) ?? "";
}
function profileArgs(profile) {
  const clean = validProfile(profile);
  return clean ? ["--profile", clean] : [];
}
function normalizeScope(value) {
  return value === "mentions" || value === "all" ? value : "p2p";
}
function widerScope(a, b) {
  if (a === "all" || b === "all") return "all";
  if (a === "mentions" || b === "mentions") return "mentions";
  return "p2p";
}
function validChatId(value) {
  return typeof value === "string" && CHAT_ID_RE.test(value.trim());
}
function validOpenId(value) {
  return typeof value === "string" && OPEN_ID_RE.test(value.trim());
}
function parseAuthStatus(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    const brand = typeof parsed.brand === "string" && BRAND_RE.test(parsed.brand) ? parsed.brand : void 0;
    const bot = parsed.identities?.bot;
    const user = parsed.identities?.user;
    const botReady = Boolean(bot && (bot.available === true || bot.status === "ready"));
    const userReady = Boolean(user && (user.available === true || user.status === "ready"));
    return { ...brand ? { brand } : {}, botReady, userReady };
  } catch {
    return {};
  }
}
function parseEventDryRun(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return void 0;
  try {
    const parsed = JSON.parse(trimmed);
    const decision = parsed.data?.decision;
    if (parsed.ok !== true || parsed.dry_run !== true || !decision || decision.event_key !== "im.message.receive_v1") {
      return void 0;
    }
    const list = Array.isArray(decision.preconditions) ? decision.preconditions : [];
    const check = (name) => {
      const entry = list.find(
        (item) => item && typeof item === "object" && item.name === name
      );
      return entry ? entry.status === "ok" : void 0;
    };
    const credentialsOk = check("credentials_available");
    const consoleEventOk = check("console_event_published");
    const scopesOk = check("scopes_granted");
    const ready = decision.status === "ready" && credentialsOk !== false && consoleEventOk !== false && scopesOk !== false;
    return {
      ready,
      ...credentialsOk !== void 0 ? { credentialsOk } : {},
      ...consoleEventOk !== void 0 ? { consoleEventOk } : {},
      ...scopesOk !== void 0 ? { scopesOk } : {}
    };
  } catch {
    return void 0;
  }
}
function parseBotOpenId(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return void 0;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.ok !== true || !parsed.data || typeof parsed.data !== "object") return void 0;
    const candidate = parsed.data.bot?.open_id ?? parsed.data.open_id;
    return validOpenId(candidate) ? candidate.trim() : void 0;
  } catch {
    return void 0;
  }
}
function resolveReplyProfile(stdout, profile) {
  let raw;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return void 0;
  }
  if (!Array.isArray(raw)) return void 0;
  const rows = raw.filter((row2) => Boolean(row2 && typeof row2 === "object" && !Array.isArray(row2)));
  const named = profile ? rows.filter((row2) => row2.name === profile) : [];
  const effective = rows.filter((row2) => row2.effective === true);
  const matches = profile ? named.length ? named : rows.filter((row2) => row2.appId === profile) : effective.length ? effective : rows.filter((row2) => row2.active === true);
  const row = matches.length === 1 ? matches[0] : void 0;
  const name = validProfile(row?.name);
  const appId = row?.appId;
  if (!name || typeof appId !== "string" || !/^cli_[A-Za-z0-9_-]{1,60}$/u.test(appId)) return void 0;
  if (rows.some((other) => other !== row && (other.name === appId || other.appId === appId))) return void 0;
  return { profile: name, appId };
}
function clipText(value, maxUnits) {
  return value.replace(new RegExp("\\p{Surrogate}", "gu"), "�").slice(0, maxUnits).replace(/[\uD800-\uDBFF]$/u, "");
}
function cleanText(value, maxChars) {
  return clipText(value.replace(CONTROL_CHARS, "").trim(), maxChars);
}
function chatLabel(value) {
  if (typeof value !== "string") return void 0;
  const label = clipText(value.replace(TITLE_STRIP_CHARS, "").trim(), 80);
  return label && !validOpenId(label) && !validChatId(label) ? label : void 0;
}
function parseEventLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return void 0;
  let parsed;
  try {
    const raw = JSON.parse(trimmed);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
    parsed = raw;
  } catch {
    return void 0;
  }
  if (parsed.type !== void 0 && parsed.type !== "im.message.receive_v1") return void 0;
  const messageId = typeof parsed.message_id === "string" ? parsed.message_id.trim() : typeof parsed.id === "string" ? parsed.id.trim() : "";
  const chatId = typeof parsed.chat_id === "string" ? parsed.chat_id.trim() : "";
  if (!MESSAGE_ID_RE.test(messageId) || !CHAT_ID_RE.test(chatId)) return void 0;
  const chatType = parsed.chat_type === "group" ? "group" : "p2p";
  const senderType = parsed.sender_type === "bot" ? "bot" : "user";
  const senderId = typeof parsed.sender_id === "string" ? parsed.sender_id.trim() : "";
  const senderName = parsed.sender_type === "user" && validOpenId(senderId) ? chatLabel(parsed.sender_name) : void 0;
  const chatName = parsed.chat_type === "group" ? chatLabel(parsed.chat_name) : void 0;
  const messageType = typeof parsed.message_type === "string" ? cleanText(parsed.message_type, 32) || "text" : "text";
  const content = typeof parsed.content === "string" ? cleanText(parsed.content, 8e3) : "";
  const rootId = typeof parsed.root_id === "string" && MESSAGE_ID_RE.test(parsed.root_id.trim()) ? parsed.root_id.trim() : void 0;
  const threadId = typeof parsed.thread_id === "string" && THREAD_ID_RE.test(parsed.thread_id.trim()) ? parsed.thread_id.trim() : void 0;
  const replyTo = typeof parsed.reply_to === "string" && MESSAGE_ID_RE.test(parsed.reply_to.trim()) ? parsed.reply_to.trim() : void 0;
  const mentions = Array.isArray(parsed.mentions) ? parsed.mentions.filter((item) => Boolean(item) && typeof item === "object").slice(0, 16).map((item) => ({
    ...typeof item.id === "string" && OPEN_ID_RE.test(item.id.trim()) ? { id: item.id.trim() } : {},
    ...typeof item.key === "string" && /^@[A-Za-z0-9_-]{1,32}$/u.test(item.key.trim()) ? { key: item.key.trim() } : {},
    ...typeof item.name === "string" ? { name: cleanText(item.name, 64) } : {}
  })) : [];
  const createdAt = typeof parsed.create_time === "string" && /^\d{13}$/u.test(parsed.create_time) ? Number(parsed.create_time) : void 0;
  return {
    messageId,
    chatId,
    chatType,
    senderId,
    senderType,
    ...senderName ? { senderName } : {},
    ...chatName ? { chatName } : {},
    ...parsed.sender_type === "user" && (parsed.chat_type === "p2p" || parsed.chat_type === "group") ? { verifiedAudience: true } : {},
    messageType,
    content,
    ...rootId ? { rootId } : {},
    ...threadId ? { threadId } : {},
    ...replyTo ? { replyTo } : {},
    mentions,
    ...createdAt !== void 0 ? { createdAt } : {}
  };
}
function normalizeForBot(event, botOpenId) {
  if (!botOpenId) return event;
  const ownMentions = event.mentions.filter((item) => item.id === botOpenId);
  const mentionedBot = ownMentions.length > 0;
  if (!mentionedBot) return { ...event, mentionedBot: false };
  let text = event.content;
  for (const mention of ownMentions) {
    if (mention.key) text = text.split(mention.key).join("");
  }
  text = text.replace(/<at\b[^>]*user_id=["']([^"']+)["'][^>]*>[^<]*<\/at>/gu, (tag, userId) => userId === botOpenId ? "" : tag).trim();
  for (const mention of ownMentions) {
    const label = mention.name ? `@${mention.name}` : `@${botOpenId}`;
    if (text.startsWith(label) && (text.length === label.length || /\s/u.test(text[label.length]))) {
      text = text.slice(label.length).trimStart();
    }
  }
  return { ...event, content: text, mentionedBot: true };
}
function shouldForwardEvent(event, filter) {
  if (event.senderType === "bot") return false;
  if (filter.botOpenId && event.senderId === filter.botOpenId) return false;
  if (filter.allowedChatIds && !filter.allowedChatIds.has(event.chatId)) return false;
  if (filter.allowedSenderIds && (!event.senderId || !filter.allowedSenderIds.has(event.senderId))) return false;
  if (filter.scope === "p2p") return event.chatType === "p2p";
  if (filter.scope === "mentions") {
    if (event.chatType === "p2p") return true;
    if (filter.botOpenId) return event.mentions.some((item) => item.id === filter.botOpenId);
    if (event.mentionedBot !== void 0) return event.mentionedBot;
    return event.mentions.length > 0;
  }
  return true;
}
function boundedKey(prefix, raw) {
  const direct = `${prefix}:${raw}`;
  if (direct.length <= MAX_TRIGGER_KEY) return direct;
  const hash = createHash("sha256").update(direct).digest("hex").slice(0, 48);
  return `${prefix}:h:${hash}`;
}
function buildQueuedEventId(profile, messageId) {
  return `${profileKey(profile)}:${messageId}`;
}
function buildThreadKey(event, profile) {
  const base = event.threadId ? `${event.chatId}:${event.threadId}` : event.chatId;
  const cleanProfile = validProfile(profile);
  return boundedKey("lark", cleanProfile ? `${cleanProfile}:${base}` : base);
}

// service/bridge.ts
var HEALTH_PATH = "/healthz";
var EVENT_KEY = "im.message.receive_v1";
var EXACT_READY_MARKER = `[event] ready event_key=${EVENT_KEY}`;
var LOSS_WARNING_RE = /^WARN:.*(?:\bdropp(?:ed|ing)\b|\bmissed\b|\bskipping event\b|\bProcess error:|\bJQ error:)/u;
var MAX_QUEUE = 256;
var MAX_SEEN = 4096;
var MAX_LINE_BYTES = 512 * 1024;
var MAX_STDERR_LINE_BYTES = 64 * 1024;
var BODY_LIMIT = 64 * 1024;
var MAX_PULL_WAIT_MS = 25e3;
var STATUS_TIMEOUT_MS = 15e3;
var READY_TIMEOUT_MS = 3e4;
var LOGIN_RETRY_MS = 3e4;
var RESTART_BACKOFF_MS = [2e3, 5e3, 1e4, 2e4];
function parseBridgeArgs(argv) {
  const valueOf = (flag) => {
    const at = argv.indexOf(flag);
    const next = at >= 0 ? argv[at + 1] : void 0;
    return next && !next.startsWith("--") ? next : void 0;
  };
  const port = Number(valueOf("--port"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("需要 --port <0–65535>");
  const tokenFile = valueOf("--token-file");
  if (!tokenFile) throw new Error("需要 --token-file <文件>");
  const enabled = valueOf("--enabled") === "true";
  const scope = normalizeScope(valueOf("--scope"));
  const profile = validProfile(valueOf("--profile"));
  const managed = argv.includes("--managed");
  return {
    port,
    tokenFile,
    enabled,
    scope,
    ...profile ? { profile } : {},
    ...managed ? { managed: true } : {}
  };
}
function readToken(file) {
  let token;
  try {
    token = readFileSync(file, "utf8").trim();
  } catch {
    throw new Error("读不到令牌文件");
  }
  if (!token) throw new Error("令牌文件是空的");
  return token;
}
var digest = (text) => createHash2("sha256").update(text).digest();
function authorized(headers, token) {
  const expected = digest(token);
  const bearer = typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? headers.authorization.slice(7) : "";
  const key = typeof headers["x-api-key"] === "string" ? headers["x-api-key"] : "";
  const viaBearer = timingSafeEqual(digest(bearer), expected);
  const viaKey = timingSafeEqual(digest(key), expected);
  return viaBearer && bearer !== "" || viaKey && key !== "";
}
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("request too large"));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid json"));
      }
    });
    request.on("error", reject);
  });
}
function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store"
  });
  response.end(payload);
}
function createLineDecoder(limitBytes, onLine, onOverflow) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let overflowed = false;
  return (chunk) => {
    if (overflowed) return;
    pending += decoder.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/u, "");
      pending = pending.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > limitBytes) {
        overflowed = true;
        onOverflow();
        return;
      }
      onLine(line);
      newline = pending.indexOf("\n");
    }
    if (Buffer.byteLength(pending, "utf8") > limitBytes) {
      overflowed = true;
      onOverflow();
    }
  };
}
var EventQueue = class {
  // Pending and leased entries stay in arrival order and remain deduplicated until acknowledged.
  entries = /* @__PURE__ */ new Map();
  settled = /* @__PURE__ */ new Set();
  waiters = /* @__PURE__ */ new Set();
  now;
  received = 0;
  filtered = 0;
  dropped = 0;
  acked = 0;
  lastEventAt;
  constructor(now = Date.now) {
    this.now = now;
  }
  remember(id) {
    this.settled.add(id);
    if (this.settled.size > MAX_SEEN) this.settled.delete(this.settled.values().next().value);
  }
  notifyWaiters() {
    if (!this.waiters.size) return;
    for (const wake of [...this.waiters]) wake();
  }
  hasReady(now = this.now()) {
    const threads = /* @__PURE__ */ new Set();
    for (const entry of this.entries.values()) {
      if (threads.has(entry.thread)) continue;
      threads.add(entry.thread);
      if (entry.retryAt <= now && (!entry.lease || entry.lease.until <= now)) return true;
    }
    return false;
  }
  nextReadyDelayMs(now = this.now()) {
    let soonest;
    const threads = /* @__PURE__ */ new Set();
    for (const entry of this.entries.values()) {
      if (threads.has(entry.thread)) continue;
      threads.add(entry.thread);
      const due = Math.max(entry.retryAt, entry.lease?.until ?? 0);
      if (due <= now) return 0;
      const delta = due - now;
      if (soonest === void 0 || delta < soonest) soonest = delta;
    }
    return soonest;
  }
  /** Wait until at least one pullable event arrives, a retry/lease expires, `waitMs` elapses, or `signal` aborts. */
  waitForReady(waitMs, signal) {
    const bounded = Math.max(0, Math.min(Math.floor(waitMs), MAX_PULL_WAIT_MS));
    if (bounded <= 0 || signal?.aborted || this.hasReady()) return Promise.resolve();
    const nextDue = this.nextReadyDelayMs();
    const timeoutMs = nextDue !== void 0 ? Math.min(bounded, Math.max(1, nextDue)) : bounded;
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const done = () => {
        if (settled) return;
        settled = true;
        this.waiters.delete(done);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.waiters.add(done);
      timer = setTimeout(done, timeoutMs);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  /** Wake all pending long-poll waiters during shutdown so HTTP connections close promptly. */
  closeWaiters() {
    this.notifyWaiters();
  }
  push(event, scope, profile, botOpenId, account) {
    const id = buildQueuedEventId(profile, event.messageId);
    if (this.entries.has(id) || this.settled.has(id)) return "duplicate";
    this.received++;
    const normalized = normalizeForBot(event, botOpenId);
    if (!shouldForwardEvent(normalized, { scope, ...botOpenId ? { botOpenId } : {} })) {
      this.filtered++;
      this.remember(id);
      return "filtered";
    }
    if (this.entries.size >= MAX_QUEUE) {
      this.dropped++;
      return "full";
    }
    const cleanProfile = validProfile(profile);
    const receivedAt = new Date(this.now()).toISOString();
    const item = { id, receivedAt, ...cleanProfile ? { profile: cleanProfile } : {}, event: normalized, ...account ? { account } : {} };
    this.entries.set(id, { item, thread: buildThreadKey(normalized, cleanProfile), retryAt: 0, retries: 0 });
    this.lastEventAt = receivedAt;
    this.notifyWaiters();
    return "enqueued";
  }
  pull(limit, leaseIds = false) {
    const now = this.now();
    const count = Math.max(1, Math.min(limit, 16));
    const batch = [];
    const threads = /* @__PURE__ */ new Set();
    for (const entry of this.entries.values()) {
      if (threads.has(entry.thread)) continue;
      threads.add(entry.thread);
      if (entry.retryAt > now || entry.lease && entry.lease.until > now) continue;
      const leaseId = leaseIds ? randomUUID() : void 0;
      entry.lease = { until: now + 6e4, ...leaseId ? { id: leaseId } : {} };
      batch.push({ ...entry.item, ...leaseId ? { leaseId } : {} });
      if (batch.length >= count) break;
    }
    return batch;
  }
  ack(ids, requeue = false, leaseId) {
    const now = this.now();
    let count = 0;
    for (const rawId of ids) {
      const entry = this.entries.get(rawId) ?? this.entries.get(`:${rawId}`);
      if (!entry?.lease || entry.lease.id !== leaseId || entry.lease.until <= now) continue;
      if (requeue) {
        entry.lease = void 0;
        entry.retryAt = now + Math.min(6e4, 2e3 * 2 ** Math.min(entry.retries++, 5));
      } else {
        this.entries.delete(entry.item.id);
        this.remember(entry.item.id);
        this.acked++;
      }
      count++;
    }
    if (count > 0 && this.hasReady(now)) this.notifyWaiters();
    return count;
  }
  stats() {
    const now = this.now();
    let leased = 0;
    for (const entry of this.entries.values()) if (entry.lease && entry.lease.until > now) leased++;
    return {
      queued: this.entries.size - leased,
      leased,
      received: this.received,
      filtered: this.filtered,
      dropped: this.dropped,
      acked: this.acked,
      ...this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}
    };
  }
};
function execLarkJson(command, args, env) {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { env, encoding: "utf8", timeout: STATUS_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(void 0);
        resolve(stdout);
      }
    );
  });
}
async function probeBotReadyAsync(command, env, profile) {
  const prefix = profileArgs(profile);
  const dryOut = await execLarkJson(command, [...prefix, "event", "consume", EVENT_KEY, "--as", "bot", "--dry-run"], env);
  if (dryOut) {
    const parsed = parseEventDryRun(dryOut);
    if (parsed !== void 0) return parsed.ready;
  }
  const authOut = await execLarkJson(command, [...prefix, "auth", "status"], env);
  return authOut ? parseAuthStatus(authOut).botReady === true : false;
}
async function probeBotOpenIdAsync(command, env, profile) {
  const stdout = await execLarkJson(
    command,
    [...profileArgs(profile), "api", "GET", "/open-apis/bot/v3/info", "--as", "bot", "--format", "json"],
    env
  );
  return stdout ? parseBotOpenId(stdout) : void 0;
}
function parseConfigTargets(body, fallbackScope) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { targets: [] };
  }
  const record = body;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : void 0;
  if (Array.isArray(record.targets)) {
    const byKey = /* @__PURE__ */ new Map();
    for (const raw of record.targets) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw;
      const profile2 = validProfile(item.profile);
      const scope2 = normalizeScope(item.scope ?? fallbackScope);
      const key = profileKey(profile2);
      const existing = byKey.get(key);
      if (existing) {
        existing.scope = widerScope(existing.scope, scope2);
        if (item.receiveUnbound === true || Boolean(existing.sourceReply) !== (item.sourceReply === true)) existing.receiveUnbound = true;
        if (item.sourceReply === true) existing.sourceReply = true;
      } else if (byKey.size < MAX_PROFILES) {
        byKey.set(key, {
          ...profile2 ? { profile: profile2 } : {},
          scope: scope2,
          ...item.sourceReply === true ? { sourceReply: true } : {},
          ...item.receiveUnbound === true ? { receiveUnbound: true } : {}
        });
      }
    }
    return { ...enabled !== void 0 ? { enabled } : {}, targets: [...byKey.values()] };
  }
  const profile = validProfile(record.profile);
  const scope = normalizeScope(record.scope ?? fallbackScope);
  return {
    ...enabled !== void 0 ? { enabled } : {},
    targets: [{ ...profile ? { profile } : {}, scope }]
  };
}
async function startBridge(config, options) {
  const command = options.command ?? PROGRAM;
  const home = options.home ?? userInfo().homedir;
  const env = cliEnvironment(options.env ?? process.env, home);
  const queue = new EventQueue();
  const workers = /* @__PURE__ */ new Map();
  let enabled = config.enabled;
  let closing = false;
  const checkBotReady = options.checkBotReady ?? ((profile) => probeBotReadyAsync(command, env, profile));
  const resolveBotOpenId = options.resolveBotOpenId ?? ((profile) => probeBotOpenIdAsync(command, env, profile));
  function stopWorker(worker) {
    worker.generation++;
    if (worker.timer) {
      clearTimeout(worker.timer);
      worker.timer = void 0;
    }
    if (worker.readyTimer) {
      clearTimeout(worker.readyTimer);
      worker.readyTimer = void 0;
    }
    if (worker.killTimer) {
      clearTimeout(worker.killTimer);
      worker.killTimer = void 0;
    }
    const child = worker.child;
    worker.child = void 0;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (worker.killTimer) {
          clearTimeout(worker.killTimer);
          worker.killTimer = void 0;
        }
        resolve();
      };
      child.once("close", done);
      try {
        child.stdin.end();
      } catch {
      }
      if (!child.killed) child.kill("SIGTERM");
      worker.killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
          }
        }
        done();
      }, 1500);
    });
  }
  async function stopAllWorkers() {
    const stops = [...workers.values()].map((worker) => stopWorker(worker));
    workers.clear();
    await Promise.all(stops);
  }
  function scheduleWorkerStart(worker, delayMs) {
    if (closing || !enabled || workers.get(worker.key) !== worker) return;
    if (worker.timer) clearTimeout(worker.timer);
    const gen = worker.generation;
    worker.timer = setTimeout(() => {
      worker.timer = void 0;
      if (closing || !enabled || worker.generation !== gen || workers.get(worker.key) !== worker) return;
      void launchWorker(worker);
    }, delayMs);
  }
  function restartWorkerOnFailure(worker, expectedGen) {
    if (worker.generation !== expectedGen || closing || !enabled || workers.get(worker.key) !== worker) return;
    const delayMs = RESTART_BACKOFF_MS[Math.min(worker.restartAttempt, RESTART_BACKOFF_MS.length - 1)] ?? 2e4;
    worker.restartAttempt++;
    worker.state = "restarting";
    void stopWorker(worker).then(() => {
      if (!closing && enabled && workers.get(worker.key) === worker) {
        scheduleWorkerStart(worker, delayMs);
      }
    });
  }
  async function launchWorker(worker) {
    if (closing || !enabled || workers.get(worker.key) !== worker) return;
    await stopWorker(worker);
    if (closing || !enabled || workers.get(worker.key) !== worker) return;
    const gen = worker.generation;
    worker.state = "connecting";
    const account = worker.sourceReply ? resolveReplyProfile(await execLarkJson(command, ["profile", "list"], env) ?? "", worker.profile) : void 0;
    const selector = account?.appId ?? worker.profile;
    let ready = false;
    try {
      ready = Boolean(await checkBotReady(selector));
    } catch {
      ready = false;
    }
    if (closing || !enabled || worker.generation !== gen || workers.get(worker.key) !== worker) return;
    if (!ready) {
      worker.state = "login-required";
      scheduleWorkerStart(worker, LOGIN_RETRY_MS);
      return;
    }
    let botOpenId;
    try {
      botOpenId = await resolveBotOpenId(selector);
    } catch {
      botOpenId = void 0;
    }
    if (closing || !enabled || worker.generation !== gen || workers.get(worker.key) !== worker) return;
    const bound = account && botOpenId ? { ...account, botOpenId } : void 0;
    worker.replyReady = Boolean(bound);
    if (worker.sourceReply && !bound && !worker.receiveUnbound) {
      worker.state = "login-required";
      scheduleWorkerStart(worker, LOGIN_RETRY_MS);
      return;
    }
    const args = [...profileArgs(selector), "event", "consume", EVENT_KEY, "--as", "bot"];
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });
    worker.child = child;
    if (worker.sourceReply && !bound) scheduleWorkerStart(worker, LOGIN_RETRY_MS);
    child.stdin.on("error", () => void 0);
    worker.readyTimer = setTimeout(() => {
      worker.readyTimer = void 0;
      if (worker.generation === gen && worker.state !== "listening") {
        restartWorkerOnFailure(worker, gen);
      }
    }, READY_TIMEOUT_MS);
    const markListening = () => {
      if (worker.generation !== gen) return;
      if (worker.readyTimer) {
        clearTimeout(worker.readyTimer);
        worker.readyTimer = void 0;
      }
      worker.state = "listening";
      worker.restartAttempt = 0;
    };
    child.stdout.on(
      "data",
      createLineDecoder(
        MAX_LINE_BYTES,
        (line) => {
          if (worker.generation !== gen || !line.trim()) return;
          markListening();
          const event = parseEventLine(line);
          if (!event) return;
          const outcome = queue.push(event, worker.scope, worker.profile, botOpenId, bound);
          if (outcome !== "duplicate") {
            worker.received++;
            if (outcome === "filtered") worker.filtered++;
            else if (outcome === "enqueued") worker.lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
          }
        },
        () => restartWorkerOnFailure(worker, gen)
      )
    );
    child.stderr.on(
      "data",
      createLineDecoder(
        MAX_STDERR_LINE_BYTES,
        (line) => {
          if (worker.generation !== gen) return;
          if (LOSS_WARNING_RE.test(line)) {
            restartWorkerOnFailure(worker, gen);
            return;
          }
          if (line.startsWith("{")) {
            try {
              const diag = JSON.parse(line);
              if (diag && typeof diag === "object" && diag.ok === false) {
                restartWorkerOnFailure(worker, gen);
                return;
              }
            } catch {
            }
          }
          if (line === EXACT_READY_MARKER || /\bsubscription ready\b/iu.test(line)) {
            markListening();
          }
        },
        () => restartWorkerOnFailure(worker, gen)
      )
    );
    child.on("exit", () => {
      if (worker.child !== child || worker.generation !== gen) return;
      worker.child = void 0;
      if (worker.readyTimer) {
        clearTimeout(worker.readyTimer);
        worker.readyTimer = void 0;
      }
      if (closing || !enabled || workers.get(worker.key) !== worker) return;
      worker.state = "restarting";
      const delayMs = RESTART_BACKOFF_MS[Math.min(worker.restartAttempt, RESTART_BACKOFF_MS.length - 1)] ?? 2e4;
      worker.restartAttempt++;
      scheduleWorkerStart(worker, delayMs);
    });
    child.on("error", () => {
      if (worker.child !== child || worker.generation !== gen) return;
      worker.child = void 0;
      if (worker.readyTimer) {
        clearTimeout(worker.readyTimer);
        worker.readyTimer = void 0;
      }
      worker.state = "login-required";
      scheduleWorkerStart(worker, LOGIN_RETRY_MS);
    });
  }
  function reconcileTargets(nextEnabled, targets) {
    enabled = nextEnabled;
    if (!enabled || targets.length === 0) {
      void stopAllWorkers();
      return;
    }
    const wanted = /* @__PURE__ */ new Map();
    for (const target of targets) {
      if (wanted.size >= MAX_PROFILES) break;
      const key = profileKey(target.profile);
      if (!wanted.has(key)) wanted.set(key, target);
    }
    for (const [key, worker] of workers.entries()) {
      if (!wanted.has(key)) {
        workers.delete(key);
        void stopWorker(worker);
      }
    }
    for (const [key, target] of wanted.entries()) {
      const existing = workers.get(key);
      if (existing) {
        existing.scope = target.scope;
        const changed = existing.sourceReply !== target.sourceReply || existing.receiveUnbound !== target.receiveUnbound;
        existing.sourceReply = target.sourceReply;
        existing.receiveUnbound = target.receiveUnbound;
        if (changed || existing.state === "login-required") void launchWorker(existing);
      } else {
        const worker = {
          key,
          ...target.profile ? { profile: target.profile } : {},
          scope: target.scope,
          ...target.sourceReply ? { sourceReply: true } : {},
          ...target.receiveUnbound ? { receiveUnbound: true } : {},
          state: "connecting",
          restartAttempt: 0,
          generation: 0,
          received: 0,
          filtered: 0
        };
        workers.set(key, worker);
        void launchWorker(worker);
      }
    }
  }
  function aggregateState() {
    if (!enabled) return "standby";
    if (workers.size === 0) return "idle";
    let listening = 0;
    let connecting = 0;
    let restarting = 0;
    for (const worker of workers.values()) {
      if (worker.state === "listening") listening++;
      else if (worker.state === "connecting") connecting++;
      else if (worker.state === "restarting") restarting++;
    }
    if (listening === workers.size) return "listening";
    if (listening > 0) return "partial";
    if (connecting > 0) return "connecting";
    if (restarting > 0) return "restarting";
    return "login-required";
  }
  function workerSnapshots() {
    return [...workers.values()].map((worker) => ({
      ...worker.profile ? { profile: worker.profile } : {},
      scope: worker.scope,
      state: worker.state,
      ...worker.sourceReply ? { replyReady: worker.replyReady === true } : {},
      received: worker.received,
      filtered: worker.filtered,
      ...worker.lastEventAt ? { lastEventAt: worker.lastEventAt } : {}
    }));
  }
  if (enabled && !config.managed) {
    reconcileTargets(true, [{ ...config.profile ? { profile: config.profile } : {}, scope: config.scope }]);
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === HEALTH_PATH) {
      sendJson(response, 200, { ok: true, state: aggregateState() });
      return;
    }
    if (!authorized(request.headers, options.token)) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/status") {
      sendJson(response, 200, {
        enabled,
        state: aggregateState(),
        profiles: workerSnapshots(),
        ...queue.stats()
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/config") {
      void readJsonBody(request).then((body) => {
        const parsed = parseConfigTargets(body, config.scope);
        const nextEnabled = parsed.enabled ?? enabled;
        reconcileTargets(nextEnabled, parsed.targets);
        sendJson(response, 200, { ok: true, state: aggregateState(), activeProfiles: workers.size });
      }).catch(() => sendJson(response, 400, { error: "invalid-request" }));
      return;
    }
    if (request.method === "POST" && url.pathname === "/events/pull") {
      void readJsonBody(request).then(async (body) => {
        const limit = body && typeof body === "object" && typeof body.limit === "number" ? body.limit : 8;
        const leaseIds = Boolean(body && typeof body === "object" && body.leaseIds === true);
        const rawWait = body && typeof body === "object" && typeof body.waitMs === "number" ? body.waitMs : 0;
        const waitMs = Number.isFinite(rawWait) ? Math.max(0, Math.min(Math.floor(rawWait), MAX_PULL_WAIT_MS)) : 0;
        let events = queue.pull(limit, leaseIds);
        if (events.length === 0 && waitMs > 0 && !closing) {
          const abort = new AbortController();
          const cancel = () => abort.abort();
          request.once("close", cancel);
          response.once("close", cancel);
          try {
            await queue.waitForReady(waitMs, abort.signal);
          } finally {
            request.off("close", cancel);
            response.off("close", cancel);
          }
          if (response.destroyed || response.writableEnded) return;
          events = closing ? [] : queue.pull(limit, leaseIds);
        }
        if (!response.destroyed && !response.writableEnded) sendJson(response, 200, { events });
      }).catch(() => {
        if (!response.destroyed && !response.writableEnded) sendJson(response, 400, { error: "invalid-request" });
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/events/ack") {
      void readJsonBody(request).then((body) => {
        const record = body && typeof body === "object" ? body : {};
        const rawList = Array.isArray(record.ids) ? record.ids : Array.isArray(record.messageIds) ? record.messageIds : [];
        const ids = rawList.filter((item) => typeof item === "string");
        const count = queue.ack(ids, record.requeue === true, typeof record.leaseId === "string" ? record.leaseId : void 0);
        sendJson(response, 200, { acked: count });
      }).catch(() => sendJson(response, 400, { error: "invalid-request" }));
      return;
    }
    sendJson(response, 404, { error: "not-found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    port: address.port,
    async close() {
      closing = true;
      queue.closeWaiters();
      await stopAllWorkers();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
async function main() {
  const config = parseBridgeArgs(process.argv.slice(2));
  const token = readToken(config.tokenFile);
  try {
    const handle = await startBridge(config, { token });
    const shutdown = () => {
      void handle.close().finally(() => process.exit(0));
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) {
    const code = error && typeof error === "object" && "exitCode" in error && typeof error.exitCode === "number" ? error.exitCode : 1;
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}
`);
    process.exit(code);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
export {
  EventQueue,
  authorized,
  parseBridgeArgs,
  readToken,
  startBridge
};
