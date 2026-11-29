// zarnkina-proxy/index.js — OpenCode V2 plugin and standalone daemon for Zarnkina
// (categories-marble-commerce-scale.trycloudflare.com).
//
// Based on fasfas-proxy and prism-proxy:
//   - Raw node:http(s) proxy with agent:false, Expect: 100-continue, hot-reload
//     guard, and EADDRINUSE retry-listen.
//   - Key pool (keys.json or ZARNKINA_PROXY_KEYS) with per-session pinning and
//     14-day pin expiry; falls back to forwarding the inbound Authorization
//     header when no pool keys are configured.
//   - Daily 250,000,000 tokens/day meter per key (resets at 00:00 UTC by
//     default, configurable via ZARNKINA_DAILY_TOKEN_LIMIT / ZARNKINA_DAILY_RESET).
//   - Pre-commit retries on transient 429/5xx/network errors with live retry
//     status on GET /status for the OpenCode composer pill.
//   - Full usage accounting (.zarnkina-usage.json / .zarnkina-usage.jsonl):
//     24u (today) / 24h / 7d / 30d / all windows, uncached/cached/output/
//     reasoning tokens, TTFT, decode tok/s, latency, sessions, and /ping.

import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let retired = false;
const ENTRY_FILE = (globalThis.__zarnkinaEntry ||= fileURLToPath(import.meta.url));
const HOME_DIR = path.dirname(ENTRY_FILE);
const INSTANCE_ID = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const activeResponses = new Set();

const TAG = "[zarnkina-proxy]";
const UPSTREAM_DEFAULT = "https://categories-marble-commerce-scale.trycloudflare.com/v1";
const LISTEN_HOST = "127.0.0.1";
const PORT_DEFAULT = 17335;

const UPSTREAM = (() => {
  try { return new URL(process.env.ZARNKINA_PROXY_UPSTREAM || process.env.ZARNKINA_UPSTREAM || UPSTREAM_DEFAULT); }
  catch { return new URL(UPSTREAM_DEFAULT); }
})();

// Daily token budget per key (default 250,000,000 tokens / day)
const DAILY_TOKEN_LIMIT = Math.max(
  1,
  Number(process.env.ZARNKINA_DAILY_TOKEN_LIMIT) || 250_000_000
);
const DAILY_RESET_MODE = (process.env.ZARNKINA_DAILY_RESET || "utc").toLowerCase() === "local" ? "local" : "utc";

const LOG_FILE = path.join(HOME_DIR, ".zarnkina-proxy.log");
const USAGE_FILE = path.join(HOME_DIR, ".zarnkina-usage.json");
const USAGE_LOG = path.join(HOME_DIR, ".zarnkina-usage.jsonl");
const KEYS_FILE = process.env.ZARNKINA_PROXY_KEYS_FILE
  ? path.resolve(process.env.ZARNKINA_PROXY_KEYS_FILE)
  : path.join(HOME_DIR, "keys.json");

const LOG_MAX_BYTES = 2 * 1024 * 1024;
const USAGE_LOG_MAX_BYTES = 8 * 1024 * 1024;
const PIN_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const PING_TIMEOUT_MS = Math.max(5000, Number(process.env.ZARNKINA_PROXY_PING_TIMEOUT_MS) || 30000);

const FALLBACK_MODELS = [
  "zarnkina-gemini-4-neon",
  "zarnkina-gemini-4-argon",
  "zarnkina-gemini-4-carbon",
  "zarnkina-gemini-4-hydrogen",
  "zarnkina-deepseek-v4.1-flash-fast",
  "zarnkina-deepseek-v4.1-flash-1017",
  "zarnkina-glm-5.3-flash-fast",
  "zarnkina-glm-5.3",
  "zarnkina-kimi-k3.1-pro",
  "zarnkina-qwen3.8-27b",
];

// ---- State ----
const usage = {
  since: Date.now(),
  records: [],
  lifetime: {},      // model -> { requests, input, output, cached, reasoning }
  lifetimeKey: {},   // slot -> { requests, input, output, cached, reasoning }
  loaded: false,
};

let keyPool = [];
const sessionKeyPins = new Map();  // sessionId -> 1-based slot
const sessionPinSeen = new Map();  // sessionId -> epoch ms
const sessionStats = new Map();    // sessionId -> { id, key, model, active, lastSeen, contextTokens }
const activeRetries = new Map();   // sessionId -> { model, status, retries, at }
const recentErrors = [];           // [{ at, status, model, sessionID, message }]

const PROXY_STATE = {
  active: 0,
  started: Date.now(),
  requests: 0,
};

function log(msg) {
  const line = `${new Date().toISOString()} ${TAG} ${msg}`;
  try {
    try { if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) fs.truncateSync(LOG_FILE, 0); } catch {}
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}

function isLoopback(req) {
  const addr = req.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

// ---- Day Window Helpers (250M / day) ----
function startOfCurrentDay(now = Date.now()) {
  const d = new Date(now);
  if (DAILY_RESET_MODE === "local") {
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function nextDailyResetAt(now = Date.now()) {
  const d = new Date(now);
  if (DAILY_RESET_MODE === "local") {
    d.setHours(24, 0, 0, 0);
    return d.getTime();
  }
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function dailyTokensForSlot(slot, now = Date.now()) {
  const since = startOfCurrentDay(now);
  let total = 0;
  for (const r of usage.records) {
    if (r.t < since) continue;
    if ((r.k || 1) !== slot) continue;
    total += (r.i || 0) + (r.o || 0);
  }
  return total;
}

function computeDailyPerKey(now = Date.now()) {
  const since = startOfCurrentDay(now);
  const count = Math.max(1, keyPool.length);
  const out = {};
  for (let slot = 1; slot <= count; slot++) {
    out[String(slot)] = {
      slot,
      hint: keyPool[slot - 1] ? maskKey(keyPool[slot - 1]) : "passthrough",
      requests: 0,
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      used: 0,
      totalTokens: 0,
      limit: DAILY_TOKEN_LIMIT,
      budget: DAILY_TOKEN_LIMIT,
      remaining: DAILY_TOKEN_LIMIT,
      usedPercent: "0.00",
    };
  }
  for (const r of usage.records) {
    if (r.t < since) continue;
    const key = String(r.k || 1);
    const cur = (out[key] = out[key] || {
      slot: Number(key) || 1,
      hint: keyPool[(Number(key) || 1) - 1] ? maskKey(keyPool[(Number(key) || 1) - 1]) : "passthrough",
      requests: 0,
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      used: 0,
      totalTokens: 0,
      limit: DAILY_TOKEN_LIMIT,
      budget: DAILY_TOKEN_LIMIT,
      remaining: DAILY_TOKEN_LIMIT,
      usedPercent: "0.00",
    });
    cur.requests++;
    cur.input += r.i || 0;
    cur.output += r.o || 0;
    cur.cached += r.c || 0;
    cur.reasoning += r.r || 0;
  }
  for (const cur of Object.values(out)) {
    const used = cur.input + cur.output;
    cur.used = used;
    cur.totalTokens = used;
    cur.remaining = Math.max(0, DAILY_TOKEN_LIMIT - used);
    cur.usedPercent = ((used / DAILY_TOKEN_LIMIT) * 100).toFixed(2);
  }
  return out;
}

// ---- Key Management ----
function loadKeys() {
  keyPool = [];
  sessionKeyPins.clear();
  sessionPinSeen.clear();
  const now = Date.now();
  try {
    const j = JSON.parse(fs.readFileSync(KEYS_FILE, "utf8"));
    if (Array.isArray(j.keys)) {
      keyPool = j.keys.map((k) => String(k || "").trim()).filter(Boolean);
    }
    const seen = j.seen && typeof j.seen === "object" ? j.seen : {};
    if (j.pins && typeof j.pins === "object") {
      for (const [sid, slot] of Object.entries(j.pins)) {
        const n = Number(slot);
        const last = Number(seen[sid]) || now;
        if (sid && Number.isInteger(n) && n >= 1 && now - last <= PIN_TTL_MS) {
          sessionKeyPins.set(sid, n);
          sessionPinSeen.set(sid, last);
        }
      }
    }
  } catch {}

  const envRaw = process.env.ZARNKINA_PROXY_KEYS || process.env.ZARNKINA_API_KEY || "";
  const fromEnv = envRaw
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k && k !== "proxy" && k !== "unused-with-a-key-pool");
  keyPool = [...new Set([...fromEnv, ...keyPool])].slice(0, 16);
  log(`loaded ${keyPool.length} pool key(s)`);
}

function saveKeys() {
  if (retired) return;
  try {
    const pins = Object.fromEntries(sessionKeyPins);
    const seen = Object.fromEntries(sessionPinSeen);
    fs.writeFileSync(KEYS_FILE, JSON.stringify({ keys: keyPool, pins, seen }, null, 2));
  } catch (e) {
    log(`could not save keys: ${e?.message || e}`);
  }
}

function maskKey(k) {
  const s = String(k || "");
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 8)}…${s.slice(-4)}`;
}

function keySlotForSession(sessionId) {
  if (keyPool.length === 0) return 0;
  const now = Date.now();
  if (!sessionId) {
    // Pick key with lowest daily token usage
    let best = 1;
    let bestUsed = Infinity;
    for (let i = 1; i <= keyPool.length; i++) {
      const u = dailyTokensForSlot(i, now);
      if (u < bestUsed) { bestUsed = u; best = i; }
    }
    return best;
  }
  const pinned = sessionKeyPins.get(sessionId);
  if (pinned && pinned >= 1 && pinned <= keyPool.length) {
    sessionPinSeen.set(sessionId, now);
    return pinned;
  }
  // Pick key with fewest active sessions, tie-breaking by lowest daily token usage
  const liveCounts = new Array(keyPool.length).fill(0);
  for (const s of sessionStats.values()) {
    if (s.active > 0 && s.key >= 1 && s.key <= keyPool.length) liveCounts[s.key - 1]++;
  }
  let bestSlot = 1;
  let bestScore = Infinity;
  for (let i = 0; i < keyPool.length; i++) {
    const slot = i + 1;
    const usedToday = dailyTokensForSlot(slot, now);
    const exhaustedPenalty = usedToday >= DAILY_TOKEN_LIMIT ? 1e15 : 0;
    const score = exhaustedPenalty + liveCounts[i] * 1e12 + usedToday;
    if (score < bestScore) {
      bestScore = score;
      bestSlot = slot;
    }
  }
  sessionKeyPins.set(sessionId, bestSlot);
  sessionPinSeen.set(sessionId, now);
  saveKeys();
  return bestSlot;
}

function resolveAuthHeader(req, sessionId) {
  if (keyPool.length > 0) {
    const slot = keySlotForSession(sessionId);
    const key = keyPool[slot - 1] || keyPool[0];
    return { slot, authHeader: `Bearer ${key}` };
  }
  // Passthrough mode when no pool keys are configured
  const inbound = req.headers["authorization"] || "";
  return { slot: 1, authHeader: inbound };
}

function touchSession(sessionId, { key, model, deltaActive = 0, contextTokens = null }) {
  if (!sessionId) return;
  const now = Date.now();
  let s = sessionStats.get(sessionId);
  if (!s) {
    s = { id: sessionId, key: key || 1, model: model || null, active: 0, lastSeen: now, contextTokens: null };
    sessionStats.set(sessionId, s);
  }
  if (key) s.key = key;
  if (model) s.model = model;
  s.active = Math.max(0, (s.active || 0) + deltaActive);
  s.lastSeen = now;
  if (contextTokens != null && contextTokens > 0) s.contextTokens = contextTokens;
}

function listRecentSessions() {
  const now = Date.now();
  const cutoff = now - 30 * 60 * 1000;
  const out = [];
  for (const [id, s] of sessionStats) {
    if (s.active <= 0 && s.lastSeen < cutoff) {
      sessionStats.delete(id);
      continue;
    }
    const retry = activeRetries.get(id);
    out.push({
      id: s.id,
      key: sessionKeyPins.get(id) || s.key || 1,
      model: s.model,
      active: s.active,
      idleMs: s.active > 0 ? 0 : Math.max(0, now - s.lastSeen),
      contextTokens: s.contextTokens,
      retrying: retry || null,
    });
  }
  out.sort((a, b) => (b.active > 0 ? 1 : 0) - (a.active > 0 ? 1 : 0) || a.idleMs - b.idleMs);
  return out;
}

// ---- Usage Tracking ----
function rebuildLifetimeKeyFromRecords() {
  const map = {};
  for (const r of usage.records) {
    const slot = String(r.k || 1);
    const cur = (map[slot] = map[slot] || { requests: 0, input: 0, output: 0, cached: 0, reasoning: 0 });
    cur.requests++;
    cur.input += r.i || 0;
    cur.output += r.o || 0;
    cur.cached += r.c || 0;
    cur.reasoning += r.r || 0;
  }
  return map;
}

function loadUsage() {
  if (usage.loaded) return;
  usage.loaded = true;
  try {
    const snap = JSON.parse(fs.readFileSync(USAGE_FILE, "utf8"));
    if (snap?.since) usage.since = snap.since;
    if (snap?.lifetime && typeof snap.lifetime === "object") usage.lifetime = snap.lifetime;
    if (snap?.lifetimeKey && typeof snap.lifetimeKey === "object") usage.lifetimeKey = snap.lifetimeKey;
  } catch {}
  try {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const lines = fs.readFileSync(USAGE_LOG, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.t >= cutoff) usage.records.push(r);
      } catch {}
    }
  } catch {}
  if (Object.keys(usage.lifetimeKey).length === 0 && usage.records.length > 0) {
    usage.lifetimeKey = rebuildLifetimeKeyFromRecords();
    saveUsageSoon();
  }
}

let usageSaveTimer = null;
function saveUsageSoon() {
  if (retired || usageSaveTimer) return;
  usageSaveTimer = setTimeout(() => {
    usageSaveTimer = null;
    if (retired) return;
    try {
      fs.writeFileSync(
        USAGE_FILE,
        JSON.stringify({ since: usage.since, lifetime: usage.lifetime, lifetimeKey: usage.lifetimeKey })
      );
    } catch {}
  }, 1500);
  try { usageSaveTimer.unref?.(); } catch {}
}

function appendUsageRecord(rec) {
  usage.records.push(rec);
  if (!retired) {
    try {
      try {
        if (fs.statSync(USAGE_LOG).size > USAGE_LOG_MAX_BYTES) {
          const keep = usage.records.slice(-5000);
          fs.writeFileSync(USAGE_LOG, keep.map((x) => JSON.stringify(x)).join("\n") + "\n");
        } else {
          fs.appendFileSync(USAGE_LOG, JSON.stringify(rec) + "\n");
        }
      } catch {
        fs.appendFileSync(USAGE_LOG, JSON.stringify(rec) + "\n");
      }
    } catch {}
  }

  const lt = (usage.lifetime[rec.m] = usage.lifetime[rec.m] || {
    requests: 0, input: 0, output: 0, cached: 0, reasoning: 0,
  });
  lt.requests++;
  lt.input += rec.i || 0;
  lt.output += rec.o || 0;
  lt.cached += rec.c || 0;
  lt.reasoning += rec.r || 0;

  const slotKey = String(rec.k || 1);
  const lk = (usage.lifetimeKey[slotKey] = usage.lifetimeKey[slotKey] || {
    requests: 0, input: 0, output: 0, cached: 0, reasoning: 0,
  });
  lk.requests++;
  lk.input += rec.i || 0;
  lk.output += rec.o || 0;
  lk.cached += rec.c || 0;
  lk.reasoning += rec.r || 0;

  saveUsageSoon();
}

function recordUsage(model, status, usageData, timing, slot = 1, sessionId = null) {
  if (!model || status !== 200 || !usageData) return;
  const input = Number(usageData.prompt_tokens ?? usageData.input_tokens ?? 0) || 0;
  const output = Number(usageData.completion_tokens ?? usageData.output_tokens ?? 0) || 0;
  const cached = Number(
    usageData.prompt_tokens_details?.cached_tokens ??
    usageData.cache_read_input_tokens ??
    0
  ) || 0;
  const reasoning = Number(
    usageData.completion_tokens_details?.reasoning_tokens ??
    0
  ) || 0;
  const rec = {
    t: Date.now(),
    m: model,
    k: slot || 1,
    i: input,
    o: output,
    c: cached,
    r: reasoning,
    ms: Math.round(timing?.ms || 0),
  };
  if (timing?.ttft > 0) rec.ttft = Math.round(timing.ttft);
  if (timing?.genMs > 0) rec.genMs = Math.round(timing.genMs);
  appendUsageRecord(rec);
  if (sessionId) {
    touchSession(sessionId, { key: slot, model, contextTokens: input + output });
  }
}

function parseUsageFromObject(obj) {
  const u = obj?.usage;
  if (!u || typeof u !== "object") return null;
  const prompt = u.prompt_tokens ?? u.input_tokens;
  const completion = u.completion_tokens ?? u.output_tokens;
  if (prompt == null && completion == null) return null;
  return u;
}

function parseUsageFromText(text) {
  if (!text) return null;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const raw = line.startsWith("data:") ? line.slice(5).trim() : line;
    if (!raw || raw === "[DONE]" || !raw.includes("usage")) continue;
    try {
      const parsed = JSON.parse(raw);
      const u = parseUsageFromObject(parsed);
      if (u) return u;
    } catch {}
  }
  const num = (key) => {
    const re = new RegExp(`"${key}"\\s*:\\s*(\\d+)`, "g");
    let last = null, m;
    while ((m = re.exec(text))) last = Number(m[1]);
    return last;
  };
  const prompt = num("prompt_tokens") ?? num("input_tokens");
  const completion = num("completion_tokens") ?? num("output_tokens");
  if (prompt == null && completion == null) return null;
  return {
    prompt_tokens: prompt || 0,
    completion_tokens: completion || 0,
    prompt_tokens_details: { cached_tokens: num("cached_tokens") || 0 },
    completion_tokens_details: { reasoning_tokens: num("reasoning_tokens") || 0 },
  };
}

function emptyAgg() {
  return {
    requests: 0,
    input: 0,
    output: 0,
    cached: 0,
    reasoning: 0,
    msSum: 0,
    msN: 0,
    ttftSum: 0,
    ttftN: 0,
    tpsTokens: 0,
    tpsSec: 0,
    tpsRates: [],
    lastTps: 0,
  };
}

function addToAgg(agg, r) {
  agg.requests++;
  agg.input += r.i || 0;
  agg.output += r.o || 0;
  agg.cached += r.c || 0;
  agg.reasoning += r.r || 0;
  if (r.ms > 0) {
    agg.msSum += r.ms;
    agg.msN++;
  }
  if (r.ttft > 0) {
    agg.ttftSum += r.ttft;
    agg.ttftN++;
  }
  if (r.o >= 16 && r.genMs >= 50) {
    const sec = r.genMs / 1000;
    const rate = r.o / sec;
    agg.tpsTokens += r.o;
    agg.tpsSec += sec;
    agg.tpsRates.push(rate);
    agg.lastTps = Math.round(rate * 10) / 10;
  }
}

function finalizeAgg(agg) {
  const avgMs = agg.msN > 0 ? Math.round(agg.msSum / agg.msN) : 0;
  const ttftMs = agg.ttftN > 0 ? Math.round(agg.ttftSum / agg.ttftN) : 0;
  let avgTps = 0, meanTps = 0, medTps = 0;
  const tpsN = agg.tpsRates.length;
  if (tpsN > 0 && agg.tpsSec > 0) {
    avgTps = Math.round((agg.tpsTokens / agg.tpsSec) * 10) / 10;
    meanTps = Math.round((agg.tpsRates.reduce((a, b) => a + b, 0) / tpsN) * 10) / 10;
    const sorted = [...agg.tpsRates].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    medTps = Math.round(med * 10) / 10;
  }
  return {
    requests: agg.requests,
    input: agg.input,
    output: agg.output,
    cached: agg.cached,
    reasoning: agg.reasoning,
    totalTokens: agg.input + agg.output,
    avgMs,
    ttftMs,
    ttftN: agg.ttftN,
    avgTps,
    meanTps,
    medTps,
    lastTps: agg.lastTps,
    tpsN,
  };
}

function usageReport() {
  const now = Date.now();
  const dayStart = startOfCurrentDay(now);
  const windowDefs = {
    "24u": dayStart,
    "24h": now - 24 * 60 * 60 * 1000,
    "7d": now - 7 * 24 * 60 * 60 * 1000,
    "30d": now - 30 * 24 * 60 * 60 * 1000,
    all: 0,
  };

  const daily = computeDailyPerKey(now);
  const keyCount = Math.max(1, keyPool.length);

  const out = {
    since: usage.since,
    updated: now,
    dailyTokenLimit: DAILY_TOKEN_LIMIT,
    totalDailyTokenLimit: DAILY_TOKEN_LIMIT * keyCount,
    dailyResetMode: DAILY_RESET_MODE,
    dailyResetAt: nextDailyResetAt(now),
    budget: DAILY_TOKEN_LIMIT,
    totalBudget: DAILY_TOKEN_LIMIT * keyCount,
    windows: {},
    models: {},
    perKey: {},
    dailyPerKey: daily,
    keyBudgets: daily,
    lifetime: usage.lifetime,
  };

  for (const [win, since] of Object.entries(windowDefs)) {
    const totalAgg = emptyAgg();
    const modelAggs = {};
    const keyAggs = {};

    for (const r of usage.records) {
      if (r.t < since) continue;
      const m = r.m || "unknown";
      const k = String(r.k || 1);
      addToAgg(totalAgg, r);
      addToAgg((modelAggs[m] = modelAggs[m] || emptyAgg()), r);
      const ka = (keyAggs[k] = keyAggs[k] || { total: emptyAgg(), models: {} });
      addToAgg(ka.total, r);
      addToAgg((ka.models[m] = ka.models[m] || emptyAgg()), r);
    }

    out.windows[win] = finalizeAgg(totalAgg);
    out.models[win] = {};
    for (const [m, a] of Object.entries(modelAggs)) out.models[win][m] = finalizeAgg(a);

    out.perKey[win] = {};
    for (let slot = 1; slot <= keyCount; slot++) {
      const k = String(slot);
      const ka = keyAggs[k];
      const modelsOut = {};
      if (ka) {
        for (const [m, a] of Object.entries(ka.models)) modelsOut[m] = finalizeAgg(a);
      }
      out.perKey[win][k] = {
        total: finalizeAgg(ka ? ka.total : emptyAgg()),
        models: modelsOut,
      };
    }
  }

  return out;
}

function recordError(status, model, sessionID, message) {
  recentErrors.unshift({
    at: Date.now(),
    status,
    model: model || "unknown",
    sessionID: sessionID || null,
    message: String(message || "").slice(0, 240),
  });
  if (recentErrors.length > 25) recentErrors.length = 25;
}

// ---- Upstream Forwarding with Pre-Commit Retry, Early SSE Keepalive & Timing ----
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 527, 529, 530]);
const MAX_ATTEMPTS = Math.max(5, Number(process.env.ZARNKINA_MAX_ATTEMPTS) || 200);
const EARLY_HEADER_MS = Math.max(1000, Number(process.env.ZARNKINA_EARLY_HEADER_MS) || 10000);
const KEEPALIVE_MS = Math.max(2000, Number(process.env.ZARNKINA_KEEPALIVE_MS) || 10000);
const UPSTREAM_HEADER_TIMEOUT_MS = Math.max(15000, Number(process.env.ZARNKINA_UPSTREAM_HEADER_TIMEOUT_MS) || 120000);
const UPSTREAM_BODY_TIMEOUT_MS = Math.max(30000, Number(process.env.ZARNKINA_UPSTREAM_BODY_TIMEOUT_MS) || 600000);
// How long handleProxyV1 keeps retrying transient upstream failures (503 tunnels,
// blips) before forwarding the error to the client. Early SSE keepalives hold the
// client connection open meanwhile, so retries stay invisible to it.
const RETRY_WINDOW_MS = Math.max(30000, Number(process.env.ZARNKINA_RETRY_WINDOW_MS) || 600000);

function cleanResponseHeaders(headers, stripLength = false) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const low = k.toLowerCase();
    if (low === "transfer-encoding" || low === "connection" || low === "keep-alive") continue;
    if (stripLength && low === "content-length") continue;
    out[k] = v;
  }
  return out;
}

function prepareChatBody(bodyBuf, urlPath) {
  if (!bodyBuf || !urlPath.includes("/chat/completions")) {
    return { body: bodyBuf, model: null, isStream: false };
  }
  let json;
  try { json = JSON.parse(bodyBuf.toString("utf8")); } catch {
    return { body: bodyBuf, model: null, isStream: false };
  }
  if (!json || typeof json !== "object") {
    return { body: bodyBuf, model: null, isStream: false };
  }
  let changed = false;
  // Text requests stream by default when `stream` is omitted; an explicit
  // `stream: false` still requests a buffered reply.
  if (!("stream" in json)) {
    json.stream = true;
    changed = true;
  }
  const isStream = json.stream === true;
  if (isStream && !json.stream_options?.include_usage) {
    json.stream_options = { ...(json.stream_options || {}), include_usage: true };
    changed = true;
  }
  return {
    body: changed ? Buffer.from(JSON.stringify(json), "utf8") : bodyBuf,
    model: json.model || null,
    isStream,
  };
}

function sendUpstreamAttempt({ req, upstreamPath, body, authHeader, isStream, clientClosed }) {
  return new Promise((resolve, reject) => {
    const target = new URL(UPSTREAM.pathname.replace(/\/$/, "") + upstreamPath, UPSTREAM);
    const headers = {
      "content-type": req.headers["content-type"] || "application/json",
      accept: req.headers["accept"] || (isStream ? "text/event-stream" : "*/*"),
      "accept-encoding": "identity",
    };
    if (authHeader) headers.authorization = authHeader;
    if (body && body.length > 0) headers["content-length"] = String(body.length);

    const upstream = httpsRequest(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method: req.method,
        headers,
        agent: false,
      },
      (upstreamRes) => {
        upstream.setTimeout(UPSTREAM_BODY_TIMEOUT_MS);
        resolve({ upstream, upstreamRes });
      }
    );

    upstream.setTimeout(UPSTREAM_HEADER_TIMEOUT_MS, () => {
      upstream.destroy(new Error("Upstream header timeout"));
    });

    upstream.on("error", reject);

    if (clientClosed()) {
      upstream.destroy();
      reject(new Error("Client closed"));
      return;
    }

    if (body && body.length > 0) upstream.write(body);
    upstream.end();
  });
}

async function handleProxyV1(req, res, rawBody) {
  const started = Date.now();
  const sessionId = req.headers["x-opencode-session-id"] || null;
  const { slot, authHeader } = resolveAuthHeader(req, sessionId);

  const { body, model, isStream } = prepareChatBody(rawBody, req.url);
  const upstreamPath = req.url.replace(/^\/v1/, "") || "/";

  if (isStream) {
    try { res.socket?.setNoDelay?.(true); } catch {}
  }

  PROXY_STATE.active++;
  PROXY_STATE.requests++;
  activeResponses.add(res);
  touchSession(sessionId, { key: slot, model, deltaActive: +1 });

  let closedByClient = false;
  let finished = false;
  let earlyStream = false;
  let dataCommitted = false;
  let earlyHeaderTimer = null;
  let keepaliveTimer = null;

  const stopTimers = () => {
    if (earlyHeaderTimer) { clearTimeout(earlyHeaderTimer); earlyHeaderTimer = null; }
    if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
  };

  const sendKeepalive = () => {
    if (closedByClient || finished || dataCommitted || res.destroyed || res.writableEnded) {
      if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
      return;
    }
    try { res.write(": keepalive\n\n"); } catch {}
  };

  // Zarnkina's Cloudflare Worker can buffer long thinking/tool responses before
  // returning HTTP headers. Sending 200 SSE headers + `: keepalive` comments
  // prevents OpenCode from timing out waiting for response headers while still
  // allowing transparent pre-commit retries until real data flows.
  const startEarlyStream = () => {
    if (!isStream || earlyStream || res.headersSent || dataCommitted || closedByClient || finished) return;
    try {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
        "access-control-allow-origin": "*",
      });
      res.flushHeaders?.();
      earlyStream = true;
      res.write(": keepalive\n\n");
      keepaliveTimer = setInterval(sendKeepalive, KEEPALIVE_MS);
      try { keepaliveTimer.unref?.(); } catch {}
      log(`early SSE headers sent for ${model || req.url} (keepalive every ${KEEPALIVE_MS / 1000}s)`);
    } catch (e) {
      log(`early SSE header failed: ${e?.message || e}`);
    }
  };

  const endWithError = (status, message) => {
    stopTimers();
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent || earlyStream) {
      try {
        res.write(`data: ${JSON.stringify({ error: { message, type: "proxy_error", code: status } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } catch {}
    } else {
      res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ error: { message, type: "proxy_error" } }));
    }
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    stopTimers();
    PROXY_STATE.active = Math.max(0, PROXY_STATE.active - 1);
    activeResponses.delete(res);
    if (sessionId) activeRetries.delete(sessionId);
    touchSession(sessionId, { key: slot, model, deltaActive: -1 });
  };
  res.on("finish", finish);
  res.on("close", () => {
    closedByClient = true;
    finish();
  });

  if (isStream) {
    earlyHeaderTimer = setTimeout(() => {
      earlyHeaderTimer = null;
      startEarlyStream();
    }, EARLY_HEADER_MS);
    try { earlyHeaderTimer.unref?.(); } catch {}
  }

  log(`${req.method} ${req.url} model=${model || "?"} stream=${isStream} key=${slot}${sessionId ? ` sid=${sessionId.slice(0, 12)}` : ""}`);

  let lastErr = null;
  const canRetry = (attempt) =>
    attempt < MAX_ATTEMPTS && !closedByClient && Date.now() - started < RETRY_WINDOW_MS;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (closedByClient) { stopTimers(); return; }

    let conn;
    try {
      conn = await sendUpstreamAttempt({
        req,
        upstreamPath,
        body,
        authHeader,
        isStream,
        clientClosed: () => closedByClient,
      });
    } catch (err) {
      lastErr = err;
      log(`upstream error (attempt ${attempt}/${MAX_ATTEMPTS}): ${err?.message || err}`);
      recordError(502, model, sessionId, err?.message || "network error");
      if (canRetry(attempt)) {
        if (sessionId) activeRetries.set(sessionId, { model, status: 502, retries: attempt, at: Date.now() });
        const delay = attempt === 1 ? 1000 : attempt === 2 ? 3000 : 5000;
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      endWithError(502, `Upstream error: ${err?.message || err}`);
      return;
    }

    const { upstream, upstreamRes } = conn;
    const status = upstreamRes.statusCode || 502;

    if (RETRYABLE_STATUS.has(status) && canRetry(attempt)) {
      const errChunks = [];
      for await (const ch of upstreamRes) errChunks.push(ch);
      const errText = Buffer.concat(errChunks).toString("utf8");
      recordError(status, model, sessionId, errText);
      log(`retryable HTTP ${status} for ${model || req.url} (attempt ${attempt}/${MAX_ATTEMPTS})`);
      if (sessionId) activeRetries.set(sessionId, { model, status, retries: attempt, at: Date.now() });
      const retryAfter = Number(upstreamRes.headers["retry-after"]);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(15000, retryAfter * 1000)
        : (attempt === 1 ? 1000 : attempt === 2 ? 3000 : 5000);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }

    if (sessionId) activeRetries.delete(sessionId);

    const onClientClose = () => {
      try { upstream.destroy(); } catch {}
    };
    res.once("close", onClientClose);

    if (isStream && status === 200) {
      stopTimers();
      if (!res.headersSent) {
        const outHeaders = cleanResponseHeaders(upstreamRes.headers, true);
        outHeaders["access-control-allow-origin"] = "*";
        outHeaders["cache-control"] = "no-cache";
        outHeaders["x-accel-buffering"] = "no";
        if (!outHeaders["content-type"]) outHeaders["content-type"] = "text/event-stream; charset=utf-8";
        res.writeHead(status, outHeaders);
        res.flushHeaders?.();
      }

      let firstTokenAt = 0;
      let lastTokenAt = 0;
      let tailBuf = "";
      let lastUsage = null;
      let sseLineCarry = "";
      let sawFinishReason = false;
      let sawDone = false;
      let sawErrorEvent = false;
      let streamErrorMessage = null;

      upstreamRes.on("data", (chunk) => {
        dataCommitted = true;
        const text = chunk.toString("utf8");
        tailBuf = (tailBuf + text).slice(-32768);

        const combined = sseLineCarry + text;
        const lines = combined.split("\n");
        sseLineCarry = lines.pop() || "";
        const now = Date.now();
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === "[DONE]") { sawDone = true; continue; }
          try {
            const ev = JSON.parse(payload);
            if (ev?.error && !sawErrorEvent) {
              sawErrorEvent = true;
              streamErrorMessage = typeof ev.error === "string"
                ? ev.error
                : ev.error?.message || JSON.stringify(ev.error).slice(0, 200);
            }
            const choice = ev?.choices?.[0];
            if (choice?.finish_reason) sawFinishReason = true;
            const delta = choice?.delta;
            if (delta && (delta.content || delta.reasoning_content || delta.reasoning || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0))) {
              if (!firstTokenAt) firstTokenAt = now;
              lastTokenAt = now;
            }
            const u = parseUsageFromObject(ev);
            if (u) lastUsage = u;
          } catch {}
        }

        if (!res.destroyed) res.write(chunk);
      });

      await new Promise((resolve) => {
        upstreamRes.on("end", resolve);
        upstreamRes.on("error", (err) => {
          log(`stream error: ${err?.message || err}`);
          resolve();
        });
        upstreamRes.on("close", resolve);
      });

      // An upstream SSE error event delivered before any real token is retryable:
      // only `: keepalive` comments have reached the client, so a fresh attempt is invisible.
      if (sawErrorEvent && !firstTokenAt && canRetry(attempt)) {
        recordError(status, model, sessionId, streamErrorMessage || "upstream error event");
        log(`upstream error event before first token for ${model || req.url} (attempt ${attempt}/${MAX_ATTEMPTS}): ${streamErrorMessage || "?"}`);
        if (sessionId) activeRetries.set(sessionId, { model, status, retries: attempt, at: Date.now() });
        res.off("close", onClientClose);
        try { upstreamRes.destroy(); } catch {}
        try { upstream.destroy(); } catch {}
        const delay = attempt === 1 ? 1000 : attempt === 2 ? 3000 : 5000;
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      res.off("close", onClientClose);
      const ms = Date.now() - started;
      const usageData = lastUsage || parseUsageFromText(tailBuf);
      if (usageData && model) {
        const ttft = firstTokenAt > 0 ? Math.max(1, firstTokenAt - started) : 0;
        const genMs = firstTokenAt > 0 && lastTokenAt > firstTokenAt ? lastTokenAt - firstTokenAt : 0;
        recordUsage(model, status, usageData, { ms, ttft, genMs }, slot, sessionId);
      }
      if (!res.writableEnded && !res.destroyed) {
        if (!sawFinishReason && dataCommitted) {
          res.write(`data: ${JSON.stringify({ id: "zarnkina-proxy-end", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: model || "", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        if (!sawDone && dataCommitted) {
          res.write("data: [DONE]\n\n");
        }
        res.end();
      }
      return;
    }

    const chunks = [];
    for await (const chunk of upstreamRes) chunks.push(chunk);
    res.off("close", onClientClose);

    const buf = Buffer.concat(chunks);
    const responseText = buf.toString("utf8");
    const ms = Date.now() - started;

    if (status >= 400) {
      recordError(status, model, sessionId, responseText);
      if (res.headersSent || earlyStream) {
        let msg = `Upstream HTTP ${status}`;
        try {
          const parsedErr = JSON.parse(responseText);
          msg = parsedErr?.error?.message || parsedErr?.message || msg;
        } catch {
          if (responseText.trim()) msg = `Upstream HTTP ${status}: ${responseText.trim().slice(0, 200)}`;
        }
        endWithError(status, msg);
        return;
      }
    } else if (model) {
      let usageData = null;
      try { usageData = parseUsageFromObject(JSON.parse(responseText)); } catch {}
      if (!usageData) usageData = parseUsageFromText(responseText);
      if (usageData) recordUsage(model, status, usageData, { ms, ttft: 0, genMs: 0 }, slot, sessionId);
    }

    stopTimers();
    if (res.headersSent || earlyStream) {
      // Upstream returned a non-SSE 200 JSON body after early SSE headers were sent
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${responseText.trim()}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      return;
    }

    const outHeaders = cleanResponseHeaders(upstreamRes.headers, true);
    outHeaders["access-control-allow-origin"] = "*";
    outHeaders["content-length"] = String(buf.length);
    res.writeHead(status, outHeaders);
    if (!res.writableEnded) res.end(buf);
    return;
  }

  endWithError(502, String(lastErr?.message || "Upstream failed"));
}

// ---- Ping All Models ----
async function fetchModelIds(authHeader) {
  const headers = {};
  if (authHeader) headers.authorization = authHeader;
  try {
    const r = await fetch(`${UPSTREAM.href.replace(/\/$/, "")}/models`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const j = await r.json();
      const ids = (j.data || [])
        .filter((m) => m && typeof m.id === "string" && m.available !== false)
        .map((m) => m.id);
      if (ids.length > 0) return ids;
    }
  } catch {}
  return FALLBACK_MODELS;
}

async function pingSingleModel(model, authHeader) {
  const started = Date.now();
  if (!authHeader) {
    return { model, ok: false, ms: 0, error: "No key configured in keys.json" };
  }
  try {
    const r = await fetch(`${UPSTREAM.href.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: authHeader,
      },
      body: JSON.stringify({
        model,
        max_tokens: 48,
        messages: [{ role: "user", content: "state your model and say pong" }],
      }),
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    const ms = Date.now() - started;
    const text = await r.text();
    if (!r.ok) {
      return { model, ok: false, ms, error: `HTTP ${r.status}: ${text.slice(0, 120)}` };
    }
    const j = JSON.parse(text);
    const reply = j?.choices?.[0]?.message?.content || j?.choices?.[0]?.message?.reasoning_content || "";
    const u = parseUsageFromObject(j);
    if (u) recordUsage(model, 200, u, { ms, ttft: 0, genMs: 0 }, 1, null);
    return { model, ok: true, ms, text: String(reply).trim() };
  } catch (err) {
    return { model, ok: false, ms: Date.now() - started, error: err?.message || "failed" };
  }
}

async function pingAllModels(req) {
  const { authHeader } = resolveAuthHeader(req, null);
  const ids = await fetchModelIds(authHeader);
  const results = await Promise.all(ids.map((m) => pingSingleModel(m, authHeader)));
  return { results, updated: Date.now() };
}

// ---- Fallback HTML Dashboard ----
function dashboardHtml() {
  return `<!DOCTYPE html>
<html>
<head>
  <title>Zarnkina Proxy Dashboard</title>
  <meta charset="utf-8">
  <style>
    body { font-family: system-ui, sans-serif; max-width: 1100px; margin: 0 auto; padding: 20px; background: #14161f; color: #e8eaf0; }
    h1 { color: #5ec8ff; margin-top: 0; }
    .card { background: #1c2030; border: 1px solid #2b3248; border-radius: 10px; padding: 16px; margin: 14px 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
    .stat { text-align: center; }
    .stat-value { font-size: 1.7em; font-weight: 700; color: #5ec8ff; font-variant-numeric: tabular-nums; }
    .stat-label { color: #949eb8; font-size: 0.85em; text-transform: uppercase; letter-spacing: .05em; }
    table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
    th, td { padding: 8px; text-align: left; border-bottom: 1px solid #2b3248; }
    th { color: #5ec8ff; }
    .progress { background: #2b3248; border-radius: 4px; height: 10px; overflow: hidden; min-width: 120px; }
    .progress-bar { height: 100%; background: #4f9cf9; }
    .warn { background: #f0a93b; }
    .danger { background: #f06d6d; }
  </style>
</head>
<body>
  <h1>Zarnkina Proxy Dashboard</h1>
  <p style="color:#949eb8">OpenCode Desktop sidebar plugin: <strong>+ menu &rarr; Zarnkina usage</strong>.</p>
  <div id="content">Loading...</div>
  <script>
    async function refresh() {
      const [status, usage, keys] = await Promise.all([
        fetch('/status').then(r => r.json()),
        fetch('/usage').then(r => r.json()),
        fetch('/keys').then(r => r.json())
      ]);
      const w = usage.windows?.['24u'] || {};
      let html = '<div class="grid">';
      html += '<div class="card stat"><div class="stat-value">' + status.active + '</div><div class="stat-label">Active</div></div>';
      html += '<div class="card stat"><div class="stat-value">' + (w.requests || 0) + '</div><div class="stat-label">Requests (Today)</div></div>';
      html += '<div class="card stat"><div class="stat-value">' + ((w.input || 0) + (w.output || 0)).toLocaleString() + '</div><div class="stat-label">Tokens (Today)</div></div>';
      html += '<div class="card stat"><div class="stat-value">' + keys.keys.length + '</div><div class="stat-label">Pool Keys</div></div>';
      html += '</div>';
      html += '<div class="card"><h2>Tokens / Day (250M / key)</h2><table><tr><th>Key</th><th>Req Today</th><th>Used Today</th><th>Remaining Today</th><th>Meter</th></tr>';
      for (const [slot, stats] of Object.entries(usage.dailyPerKey || {})) {
        const pct = parseFloat(stats.usedPercent) || 0;
        const cls = pct >= 90 ? 'progress-bar danger' : pct >= 75 ? 'progress-bar warn' : 'progress-bar';
        html += '<tr><td>Key ' + slot + ' (' + stats.hint + ')</td><td>' + stats.requests + '</td><td>' + stats.used.toLocaleString() + '</td><td>' + stats.remaining.toLocaleString() + '</td><td><div class="progress"><div class="' + cls + '" style="width:' + Math.min(100, pct) + '%"></div></div> ' + pct + '%</td></tr>';
      }
      html += '</table></div>';
      html += '<div class="card"><h2>Model Usage (Today)</h2><table><tr><th>Model</th><th>Req</th><th>Input</th><th>Cached</th><th>Output</th><th>tok/s</th><th>TTFT</th></tr>';
      for (const [m, s] of Object.entries(usage.models?.['24u'] || {})) {
        html += '<tr><td>' + m + '</td><td>' + s.requests + '</td><td>' + s.input.toLocaleString() + '</td><td>' + s.cached.toLocaleString() + '</td><td>' + s.output.toLocaleString() + '</td><td>' + (s.avgTps || '—') + '</td><td>' + (s.ttftMs ? (s.ttftMs/1000).toFixed(2)+'s' : '—') + '</td></tr>';
      }
      html += '</table></div>';
      document.getElementById('content').innerHTML = html;
    }
    refresh();
    setInterval(refresh, 5000);
  </script>
</body>
</html>`;
}

// ---- Request Helpers ----
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(chunks.length > 0 ? Buffer.concat(chunks) : null));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "access-control-allow-origin": "*",
    "content-type": "application/json; charset=utf-8",
    "content-length": String(buf.length),
    "cache-control": "no-store",
  });
  res.end(buf);
}

// ---- HTTP Router ----
async function handleRequest(req, res) {
  if (retired) {
    try { res.setHeader("connection", "close"); } catch {}
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, authorization, x-opencode-session-id, x-zarnkina-admin",
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${LISTEN_HOST}`);
  const pathname = parsedUrl.pathname;

  if (pathname === "/" || pathname === "/dashboard") {
    const html = Buffer.from(dashboardHtml(), "utf8");
    res.writeHead(200, {
      "access-control-allow-origin": "*",
      "content-type": "text/html; charset=utf-8",
      "content-length": String(html.length),
    });
    res.end(html);
    return;
  }

  if (pathname === "/health" || pathname === "/healthz") {
    sendJson(res, 200, {
      status: "ok",
      instance: INSTANCE_ID,
      upstream: UPSTREAM.origin,
      keys: keyPool.length,
    });
    return;
  }

  if (pathname === "/status") {
    const now = Date.now();
    sendJson(res, 200, {
      instance: INSTANCE_ID,
      active: PROXY_STATE.active,
      requests: PROXY_STATE.requests,
      uptime: now - PROXY_STATE.started,
      upstream: UPSTREAM.origin,
      keys: keyPool.length,
      updated: now,
      dailyTokenLimit: DAILY_TOKEN_LIMIT,
      dailyResetMode: DAILY_RESET_MODE,
      dailyResetAt: nextDailyResetAt(now),
      daily: computeDailyPerKey(now),
      sessions: Object.fromEntries(activeRetries),
      recentErrors,
    });
    return;
  }

  if (pathname === "/usage") {
    sendJson(res, 200, usageReport());
    return;
  }

  if (pathname === "/keys/reveal" && req.method === "GET") {
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: "Loopback only" });
      return;
    }
    const slot = Number(parsedUrl.searchParams.get("slot"));
    if (!Number.isInteger(slot) || slot < 1 || slot > keyPool.length) {
      sendJson(res, 404, { error: "Invalid key slot" });
      return;
    }
    sendJson(res, 200, { slot, key: keyPool[slot - 1] });
    return;
  }

  if (pathname === "/keys" && req.method === "GET") {
    sendJson(res, 200, {
      keys: keyPool.map((k, i) => ({ index: i + 1, hint: maskKey(k) })),
      pins: Object.fromEntries(sessionKeyPins),
      sessions: listRecentSessions(),
      count: keyPool.length,
    });
    return;
  }

  if (pathname === "/keys" && req.method === "POST") {
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: "Loopback only" });
      return;
    }
    try {
      const raw = await readBody(req);
      const payload = raw ? JSON.parse(raw.toString("utf8")) : {};

      const toAdd = payload.add || (payload.set == null && payload.key);
      if (typeof toAdd === "string" && toAdd.trim()) {
        const clean = toAdd.trim();
        if (!keyPool.includes(clean)) {
          keyPool.push(clean);
          saveKeys();
          log(`added key ${maskKey(clean)} (slot ${keyPool.length})`);
        }
      }

      if (payload.set != null && typeof payload.key === "string" && payload.key.trim()) {
        const slot = Number(payload.set);
        if (!Number.isInteger(slot) || slot < 1 || slot > keyPool.length) {
          sendJson(res, 400, { error: "Invalid key slot" });
          return;
        }
        keyPool[slot - 1] = payload.key.trim();
        saveKeys();
        log(`updated key slot ${slot} (${maskKey(keyPool[slot - 1])})`);
      }

      if (payload.remove != null) {
        const slot = Number(payload.remove);
        if (!Number.isInteger(slot) || slot < 1 || slot > keyPool.length) {
          sendJson(res, 400, { error: "Invalid key slot" });
          return;
        }
        const [removed] = keyPool.splice(slot - 1, 1);
        for (const [sid, pinned] of [...sessionKeyPins]) {
          if (pinned === slot) {
            sessionKeyPins.delete(sid);
            sessionPinSeen.delete(sid);
          } else if (pinned > slot) {
            sessionKeyPins.set(sid, pinned - 1);
          }
        }
        saveKeys();
        log(`removed key slot ${slot} (${maskKey(removed)})`);
      }

      if (payload.pin && payload.pin.session) {
        const sid = String(payload.pin.session);
        const slot = Number(payload.pin.key);
        if (Number.isInteger(slot) && slot >= 1 && slot <= keyPool.length) {
          sessionKeyPins.set(sid, slot);
          sessionPinSeen.set(sid, Date.now());
          saveKeys();
          log(`pinned session ${sid.slice(0, 12)} to key ${slot}`);
        }
      }

      sendJson(res, 200, {
        ok: true,
        keys: keyPool.map((k, i) => ({ index: i + 1, hint: maskKey(k) })),
        pins: Object.fromEntries(sessionKeyPins),
        count: keyPool.length,
      });
    } catch (e) {
      sendJson(res, 400, { error: e?.message || "Invalid JSON" });
    }
    return;
  }

  if (pathname === "/ping" && req.method === "POST") {
    const report = await pingAllModels(req);
    sendJson(res, 200, report);
    return;
  }

  if (pathname === "/admin/reload" && req.method === "POST") {
    if (!isLoopback(req) || req.headers["x-zarnkina-admin"] !== "1") {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }
    const ok = await hotReload();
    sendJson(res, ok ? 200 : 500, { ok });
    return;
  }

  if (pathname.startsWith("/v1/")) {
    const body = await readBody(req);
    await handleProxyV1(req, res, body);
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

// ---- Lifecycle & Hot Reload ----
async function startServer(port, mode) {
  const existing = globalThis.__zarnkinaProxyServer;
  if (existing && existing.__zarnkinaPort === port && !existing.__zarnkinaClosed) {
    return;
  }

  loadUsage();
  loadKeys();

  const server = createServer();
  server.__zarnkinaPort = port;
  server.__zarnkinaClosed = false;
  globalThis.__zarnkinaProxyServer = server;

  server.on("request", (req, res) => {
    handleRequest(req, res).catch((err) => {
      log(`handler crash: ${err?.stack || err}`);
      try {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json", "access-control-allow-origin": "*" });
        res.end(JSON.stringify({ error: { message: `zarnkina-proxy error: ${err?.message || err}`, type: "proxy_error" } }));
      } catch {}
    });
  });
  server.on("checkContinue", (req, res) => {
    try { res.writeContinue(); } catch {}
    handleRequest(req, res).catch(() => {});
  });
  server.on("clientError", (_err, socket) => {
    try { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch {}
  });

  let listenRetryTimer = null;
  let shuttingDown = false;
  const scheduleListenRetry = () => {
    if (shuttingDown || listenRetryTimer) return;
    listenRetryTimer = setTimeout(() => {
      listenRetryTimer = null;
      if (!shuttingDown) listen();
    }, 3000);
    try { listenRetryTimer.unref?.(); } catch {}
  };

  server.__zarnkinaShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.__zarnkinaClosed = true;
    if (listenRetryTimer) { clearTimeout(listenRetryTimer); listenRetryTimer = null; }
    try { server.closeAllConnections?.(); } catch {}
    try { server.close(() => {}); } catch {}
  };

  const listen = () => {
    if (shuttingDown) return;
    server.listen(port, LISTEN_HOST, () => {
      if (listenRetryTimer) { clearTimeout(listenRetryTimer); listenRetryTimer = null; }
      log(`listening (${mode}) on http://${LISTEN_HOST}:${port} -> ${UPSTREAM.href} (${keyPool.length} key(s), ${(DAILY_TOKEN_LIMIT / 1e6).toFixed(0)}M/day, reset=${DAILY_RESET_MODE})`);
    });
  };

  server.on("error", (err) => {
    if (shuttingDown) return;
    if (err && err.code === "EADDRINUSE") {
      log(`port ${port} busy — retrying every 3s`);
      scheduleListenRetry();
    } else {
      log(`server error: ${err?.message || err}`);
    }
  });

  listen();
}

async function hotReload() {
  const old = globalThis.__zarnkinaProxyServer;
  if (!old) return false;

  const copy = path.join(HOME_DIR, `.zarnkina-reload-${Date.now()}.mjs`);
  let mod;
  globalThis.__zarnkinaHotReloading = true;
  try {
    fs.copyFileSync(ENTRY_FILE, copy);
    mod = await import(pathToFileURL(copy).href);
  } catch (e) {
    log(`hot reload aborted: ${e?.message || e}`);
    return false;
  } finally {
    globalThis.__zarnkinaHotReloading = false;
    try { fs.unlinkSync(copy); } catch {}
  }

  if (typeof mod?.default?.setup !== "function") return false;
  log("hot reload: handing port to new code");
  saveKeys();
  try {
    fs.writeFileSync(
      USAGE_FILE,
      JSON.stringify({ since: usage.since, lifetime: usage.lifetime, lifetimeKey: usage.lifetimeKey })
    );
  } catch {}

  retired = true;
  for (const r of activeResponses) {
    try { if (!r.headersSent) r.setHeader("connection", "close"); } catch {}
  }
  old.__zarnkinaClosed = true;
  globalThis.__zarnkinaProxyServer = null;
  try { old.close(); } catch {}
  const sweep = () => { try { old.closeIdleConnections?.(); } catch {} };
  sweep();
  const sweeper = setInterval(sweep, 250);
  try { sweeper.unref?.(); } catch {}
  setTimeout(() => clearInterval(sweeper), 60000).unref?.();
  await new Promise((r) => setTimeout(r, 300));
  try {
    await mod.default.setup({});
    return true;
  } catch (e) {
    log(`hot reload failed: ${e?.stack || e}`);
    return false;
  }
}

export default {
  id: "zarnkina-proxy",
  async setup() {
    const port = Number(process.env.ZARNKINA_PROXY_PORT) || PORT_DEFAULT;
    startServer(port, "plugin").catch((e) => log(`startServer failed: ${e?.stack || e}`));
  },
};

const invokedDirectly =
  import.meta.main === true ||
  (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (invokedDirectly && !globalThis.__zarnkinaHotReloading) {
  const port = Number(process.env.ZARNKINA_PROXY_PORT) || PORT_DEFAULT;
  startServer(port, "standalone").catch((e) => log(`startServer failed: ${e?.stack || e}`));
}
