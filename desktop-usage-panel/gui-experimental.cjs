// desktop-usage-panel — OpenCode Desktop GUI sidebar plugin for Zarnkina.
//
// Based on prism-proxy and fasfas-proxy's desktop-usage-panel, replacing
// prism-proxy's per-minute RPM/TPM meter with a Tokens / day meter for
// Zarnkina's 250,000,000 tokens/day limit per key.
//
// Adds a "Zarnkina usage" tab to the session side region: daily token meter
// bars (250M/day per key + reset countdown), summary cards, a per-model table
// with uncached/cached/output/reasoning tokens, decode tok/s, TTFT and average
// latency, unused model catalog sync, active sessions, recent errors, model
// ping, and key pool management. Windows: Today / 24h / 7d / 30d / All.
//
// Loaded by OpenCode Desktop from this prebuilt CommonJS bundle:
//   `@opencode/plugin/gui`, `solid-js`, and `solid-js/web` are provided at runtime.
// Plain DOM, no JSX and no build step.

const { Plugin, Panel, MenuItem, Command, ComposerPill, Registry, Contract } = require("@opencode/plugin/gui");
const { createComponent, createEffect, createSignal, onCleanup } = require("solid-js");
const { insert } = require("solid-js/web");

const catalogRpc = {
  id: "zarnkina-usage.catalog",
  events: {},
  methods: {
    sync: {
      input: { type: "object", additionalProperties: false },
      output: { type: "array", items: { type: "string" } },
    },
  },
};

const [proxyStatus, setProxyStatus] = createSignal(null);
// Last fetched panel snapshots cached at module scope so switching sessions
// (which mounts a fresh panel DOM before the first refresh settles) renders
// immediately with current data instead of showing empty tables for 5s+.
const panelCache = { data: null, sessions: [], keys: [], pins: {}, catalog: null, catalogDue: 0 };
const [tick, setTick] = createSignal(0);

const WINDOWS = ["24u", "24h", "7d", "30d", "all"];
const KEY_MASK = "••••••••••••••••";
const BORDER = "1px solid rgba(127,127,127,.18)";
const DEFAULT_DAILY_LIMIT = 250_000_000;

const MODEL_NAMES = {
  "zarnkina-gemini-4-neon": "Gemini 4 Neon",
  "zarnkina-gemini-4-argon": "Gemini 4 Argon",
  "zarnkina-gemini-4-carbon": "Gemini 4 Carbon",
  "zarnkina-gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "zarnkina-deepseek-v4.1-flash-fast": "DeepSeek V4.1 Flash Fast",
  "zarnkina-deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
  "zarnkina-glm-5.3-flash-fast": "GLM 5.3 Flash Fast",
  "zarnkina-glm-5.3": "GLM 5.3",
  "zarnkina-kimi-k3.1-pro": "Kimi K3.1 Pro",
  "zarnkina-qwen3.8-27b": "Qwen 3.8 27B",
};
const displayModel = (id) => MODEL_NAMES[id] || String(id || "");

const COLUMNS = [
  { key: "model", label: "Model", align: "left" },
  { key: "requests", label: "Req", align: "right" },
  { key: "input", label: "Uncached", align: "right", title: "Input tokens not served from cache" },
  { key: "cached", label: "Cached", align: "right", title: "Input tokens served from cache; hover for cache-hit percentage" },
  { key: "output", label: "Out", align: "right" },
  { key: "reasoning", label: "Reason", align: "right" },
  { key: "avgTps", label: "tok/s", align: "right", title: "Decode speed: output tokens ÷ generation time (streamed replies ≥ 16 tokens)" },
  { key: "ttftMs", label: "ttft", align: "right", title: "Average time to first streamed token" },
  { key: "avgMs", label: "avg", align: "right", title: "Average total request time, start to finish" },
  { key: "total", label: "Total", align: "right", title: "Input + output tokens counted against the 250M/day key limit" },
];

function fmt(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return String(Math.round(v));
}

function secs(ms) {
  const v = Number(ms) || 0;
  if (v <= 0) return "—";
  return (v / 1000).toFixed(2) + "s";
}

function idleText(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  return Math.floor(s / 3600) + "h";
}

function resetCountdown(resetAt) {
  if (!resetAt) return "";
  const ms = Math.max(0, Number(resetAt) - Date.now());
  const totalMin = Math.ceil(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatSeconds(total) {
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function elapsedSeconds(session) {
  const data = session && session.server && session.server.data;
  if (!data) return null;
  const id = session.id;
  let running = false;
  try {
    running = typeof data.session.status === "function" && data.session.status(id) === "running";
  } catch {}
  const info = data.session.get(id);
  const busy = info && info.time && info.time.busy;
  const idle = info && info.time && info.time.idle;
  const byTime = typeof busy === "number" && (typeof idle !== "number" || busy > idle);
  if (!running && !byTime) return null;
  if (typeof busy !== "number") return 0;
  const elapsed = Math.floor((Date.now() - busy) / 1000);
  return elapsed >= 0 && elapsed < 24 * 60 * 60 ? elapsed : 0;
}

function inputBreakdown(stats) {
  const total = stats.input || 0;
  const cached = Math.min(total, stats.cached || 0);
  const uncached = Math.max(0, total - cached);
  const details = [
    `${total.toLocaleString()} total input`,
    `${uncached.toLocaleString()} uncached`,
    `${cached.toLocaleString()} cached`,
  ];
  if (total > 0) details.push(`${((100 * cached) / total).toFixed(1)}% cache hit rate`);
  return { uncached, cached, title: details.join("\n") };
}

function tpsTitle(s) {
  if (!s || !s.avgTps) return "No streamed replies ≥ 16 tokens measured yet";
  return [
    `Average ${s.avgTps} tok/s (all measured tokens ÷ generation time)`,
    `Mean ${s.meanTps || 0} · median ${s.medTps || 0} · latest ${s.lastTps || 0}`,
    `${s.tpsN || 0} request(s) measured`,
  ].join("\n");
}

function ttftTitle(s) {
  if (!s || !s.ttftMs) return "No streamed replies measured yet";
  return `Average over ${s.ttftN || 0} request(s)`;
}

function meterColor(ratio) {
  if (ratio >= 0.9) return "#f06d6d";
  if (ratio >= 0.75) return "#f0a93b";
  return "currentColor";
}

function buildPanel(ui, endpoint, refreshMs, headingText, getSessionId, getSessionInfo, syncModels) {
  const sessionId = () => {
    try { return typeof getSessionId === "function" ? getSessionId() : null; } catch { return null; }
  };
  const infoOf = (id) => {
    try { return getSessionInfo?.(id); } catch { return null; }
  };

  const root = document.createElement("div");
  root.className = "zarnkina-usage-panel";
  root.style.cssText = [
    "padding:14px",
    "font-family:inherit;font-size:12px;line-height:1.5",
    "color:inherit",
    "height:100%",
    "overflow:auto",
    "box-sizing:border-box",
    "container:zarnkina-panel / inline-size",
    "width:100%;max-width:100%;min-width:0",
    "display:flex",
    "flex-direction:column",
    "gap:12px",
    "user-select:text",
    "-webkit-user-select:text",
    "cursor:auto",
  ].join(";");

  const style = document.createElement("style");
  style.textContent = `
    .zarnkina-usage-panel > * { min-inline-size:0; }
    .zarnkina-usage-panel .zk-table-scroll { overflow-x:auto; flex:none; }
    .zarnkina-usage-panel .zk-more-columns { display:none; }
    @container zarnkina-panel (max-width:680px) {
      .zk-models:not([data-full]) :is(td,th):is(:nth-child(3),:nth-child(4),:nth-child(6),:nth-child(7),:nth-child(8),:nth-child(9)) { display:none; }
      .zk-models:not([data-full]) table { table-layout:fixed; }
      .zk-models:not([data-full]) :is(td,th):first-child { width:44%; }
      .zk-models:not([data-full]) :is(td,th) { overflow:hidden; text-overflow:ellipsis; }
      .zarnkina-usage-panel .zk-more-columns { display:inline-flex; align-self:flex-start; }
    }
    .zarnkina-usage-panel .zk-live-rates { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:8px 16px; margin-top:4px; }
    .zarnkina-usage-panel .zk-rate { display:grid; grid-template-columns:auto 1fr; align-items:baseline; gap:3px 8px; }
    .zarnkina-usage-panel .zk-rate span:last-of-type { text-align:end; font-variant-numeric:tabular-nums; }
    .zarnkina-usage-panel .zk-rate-track { position:relative; grid-column:1/-1; height:5px; overflow:hidden; border-radius:3px; background:color-mix(in srgb,currentColor 13%,transparent); }
    .zarnkina-usage-panel .zk-rate-track::after { content:""; position:absolute; inset:0; background:var(--rate-color,currentColor); transform-origin:left center; transform:scaleX(var(--rate-fill,0)); }
    .zarnkina-usage-panel .zk-rate-track meter { position:absolute; width:1px; height:1px; clip-path:inset(50%); }
    @media (prefers-reduced-motion:no-preference) {
      .zarnkina-usage-panel .zk-rate-track::after { transition:transform 240ms cubic-bezier(.22,1,.36,1); }
    }
    .zarnkina-usage-panel .zk-ranges { position:relative; display:inline-grid; grid-auto-flow:column; grid-auto-columns:1fr; }
    .zarnkina-usage-panel .zk-ranges::after { content:""; position:absolute; pointer-events:none; left:0; bottom:0; width:calc(100% / var(--range-count)); height:2px; background:currentColor; border-radius:2px; transform:translateX(calc(var(--range-index,0) * 100%)) scaleX(.52); }
    @media (prefers-reduced-motion:no-preference) {
      .zarnkina-usage-panel .zk-ranges[data-animate]::after { transition:transform 160ms cubic-bezier(.22,1,.36,1); }
    }
    .zarnkina-usage-panel .zk-range, .zarnkina-usage-panel .zk-key-heading { font:inherit; color:inherit; border:none; border-radius:4px; background:transparent; cursor:pointer; }
    .zarnkina-usage-panel .zk-range { padding:4px 6px; white-space:nowrap; color:var(--text-weak,inherit); }
    .zarnkina-usage-panel .zk-range:hover, .zarnkina-usage-panel .zk-range[aria-pressed="true"] { color:inherit; }
    .zarnkina-usage-panel .zk-key-heading { display:flex; align-items:center; gap:6px; padding:5px 4px; text-align:start; font-weight:600; }
    .zarnkina-usage-panel .zk-key-heading:hover { background:var(--surface-base-hover,color-mix(in srgb,currentColor 8%,transparent)); }
    .zarnkina-usage-panel :is(button,input,select):focus-visible { outline:2px solid var(--border-focus,currentColor); outline-offset:1px; }
    .zarnkina-usage-panel .zk-unused-list { max-block-size:14em; overflow-y:auto; list-style:none; margin:0; padding:0; }
    .zarnkina-usage-panel .zk-unused-list li { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:3px 0; }
    .zarnkina-usage-panel .zk-unused-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  `;
  root.appendChild(style);

  function iconAction(label, props) {
    const slot = document.createElement("span");
    slot.style.display = "inline-flex";
    insert(slot, createComponent(ui.Tooltip, {
      get value() { return label(); },
      get children() { return createComponent(ui.IconButton, props); },
    }));
    return slot;
  }

  function th(text, align, title) {
    const el = document.createElement("th");
    el.textContent = text;
    el.style.cssText = [
      "text-align:" + align,
      "padding:6px 8px",
      "border-bottom:1px solid rgba(127,127,127,.28)",
      "font-weight:600",
      "font-size:11px",
      "opacity:.6",
      "white-space:nowrap",
      title ? "cursor:help" : "",
    ].join(";");
    if (title) el.title = title;
    return el;
  }

  function td(text, align, opts = {}) {
    const el = document.createElement("td");
    el.textContent = text;
    el.style.cssText = [
      "text-align:" + align,
      "padding:6px 8px",
      "border-bottom:" + (opts.last ? "none" : BORDER),
      "white-space:nowrap",
      opts.strong ? "font-weight:650" : "",
      opts.muted ? "opacity:.6" : "",
      opts.model ? "max-width:190px;overflow:hidden;text-overflow:ellipsis" : "",
    ].join(";");
    if (opts.model) el.title = text;
    if (opts.title) el.title = opts.title;
    return el;
  }

  // ---- Header ----
  const head = document.createElement("div");
  head.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap";

  const heading = document.createElement("div");
  heading.textContent = headingText || "Usage";
  heading.style.cssText = "font-weight:650;font-size:13px;letter-spacing:.01em";
  head.appendChild(heading);

  const resetBadge = document.createElement("span");
  resetBadge.style.cssText = "flex:1 1 7rem;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11px;color:var(--text-weak,inherit);font-variant-numeric:tabular-nums";
  head.appendChild(resetBadge);

  let win = "24u";
  const buttons = {};
  const ranges = document.createElement("div");
  ranges.className = "zk-ranges";
  ranges.style.setProperty("--range-count", WINDOWS.length);
  ranges.setAttribute("role", "group");
  ranges.setAttribute("aria-label", "Usage time range");
  head.appendChild(ranges);
  for (const w of WINDOWS) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = w === "24u" ? "Today" : w === "all" ? "All" : w;
    if (w === "24u") b.title = "Today's daily quota window";
    if (w === "24h") b.title = "Last 24 hours";
    b.className = "zk-range";
    b.onclick = (event) => {
      if (win === w) return;
      win = w;
      ranges.toggleAttribute("data-animate", event.detail > 0);
      ranges.style.setProperty("--range-index", WINDOWS.indexOf(w));
      paint();
    };
    buttons[w] = b;
    ranges.appendChild(b);
  }

  const [keyView, setKeyView] = createSignal("all");
  const keyFilterBox = document.createElement("span");
  keyFilterBox.style.cssText = "display:inline-flex;gap:4px;margin-left:4px;padding-left:6px;border-left:" + BORDER;
  const keySelect = document.createElement("select");
  keySelect.setAttribute("aria-label", "Usage for key");
  keySelect.style.cssText = [
    "padding:3px 8px", "border-radius:999px", "border:1px solid rgba(127,127,127,.3)",
    "background:transparent", "color:inherit", "cursor:pointer", "font:inherit", "line-height:1.5",
  ].join(";");
  keySelect.onchange = () => { setKeyView(keySelect.value); paint(); };
  keyFilterBox.appendChild(keySelect);
  let keyOptionsSig = "";

  const [refreshing, setRefreshing] = createSignal(false);
  const refreshBtn = iconAction(() => "Refresh usage", {
    icon: "refresh",
    label: "Refresh usage",
    variant: "ghost",
    size: "small",
    get busy() { return refreshing(); },
    onClick: () => refresh(),
  });
  head.appendChild(refreshBtn);
  root.appendChild(head);

  // ---- Daily Token Limit Meter (replaces prism-proxy's RPM/TPM meter) ----
  const [usageData, setUsageData] = createSignal(null);
  const live = document.createElement("section");
  live.setAttribute("aria-label", "Daily token limit");
  const captionRow = document.createElement("div");
  captionRow.style.cssText = "display:flex;justify-content:space-between;align-items:baseline;gap:8px";
  const caption = document.createElement("strong");
  caption.textContent = "Daily token limit";
  const resetNote = document.createElement("span");
  resetNote.style.cssText = "font-size:11px;opacity:.65;font-variant-numeric:tabular-nums";
  captionRow.append(caption, resetNote);
  const rates = document.createElement("div");
  rates.className = "zk-live-rates";
  live.append(captionRow, rates);
  root.appendChild(live);

  function nextUtcMidnight() {
    const d = new Date();
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  }

  function resolveDailySnap(slot, status, u, limit) {
    const k = String(slot);
    if (status?.daily?.[k]) return status.daily[k];
    if (u?.dailyPerKey?.[k]) return u.dailyPerKey[k];
    if (u?.perKey?.["24u"]?.[k]?.total) {
      const t = u.perKey["24u"][k].total;
      const used = Number(t.totalTokens ?? ((t.input || 0) + (t.output || 0))) || 0;
      return { used, limit, remaining: Math.max(0, limit - used), requests: t.requests || 0 };
    }
    if (u?.keyBudgets?.[k]) return u.keyBudgets[k];
    if (slot === 1 && u?.windows?.["24u"]) {
      const t = u.windows["24u"];
      const used = Number(t.totalTokens ?? ((t.input || 0) + (t.output || 0))) || 0;
      return { used, limit, remaining: Math.max(0, limit - used), requests: t.requests || 0 };
    }
    return { used: 0, limit, remaining: limit, requests: 0 };
  }

  const rateRows = new Map();
  createEffect(() => {
    tick(); // keep reset countdown fresh
    const status = proxyStatus();
    const u = usageData();
    if (!status && !u) {
      resetBadge.textContent = "Proxy offline";
      resetBadge.style.color = "#f06d6d";
      resetNote.textContent = "";
      rates.textContent = "Daily meter unavailable";
      rateRows.clear();
      return;
    }

    const active = status?.active || 0;
    const resetAt = status?.dailyResetAt || u?.dailyResetAt || nextUtcMidnight();
    const countdown = resetCountdown(resetAt);
    const resetMode = status?.dailyResetMode || u?.dailyResetMode || "utc";
    const resetLabel = resetMode === "local" ? "local midnight" : "00:00 UTC";
    resetBadge.textContent = active > 0
      ? `● ${active} active`
      : (countdown ? `Resets in ${countdown}` : "Ready");
    resetBadge.style.color = active > 0 ? "rgb(80,170,110)" : "var(--text-weak,inherit)";
    resetBadge.title = countdown ? `Daily 250M token quota resets in ${countdown} (${resetLabel})` : "";
    resetNote.textContent = countdown ? `Resets in ${countdown} (${resetLabel})` : "";

    const limit = Number(status?.dailyTokenLimit || u?.dailyTokenLimit || u?.budget) || DEFAULT_DAILY_LIMIT;
    const count = Math.max(
      1,
      Number(status?.keys) ||
        Object.keys(status?.daily || {}).length ||
        Object.keys(u?.dailyPerKey || u?.keyBudgets || {}).length ||
        1
    );
    const visible = new Set();

    for (let slot = 1; slot <= count; slot++) {
      if (keyView() !== "all" && keyView() !== String(slot)) continue;
      const snap = resolveDailySnap(slot, status, u, limit);
      const cap = Number(snap.limit || snap.budget) || limit;
      const used = Number(snap.used ?? snap.totalTokens) || 0;
      const rem = Math.max(0, cap - used);
      const ratio = cap > 0 ? Math.min(1, used / cap) : 0;
      const pct = cap > 0 ? (used / cap) * 100 : 0;
      const title = count > 1 ? `Key ${slot} · Tokens / day` : "Tokens / day";
      visible.add(title);

      if (!rateRows.has(title)) {
        const row = document.createElement("div");
        row.className = "zk-rate";
        const headingEl = document.createElement("span");
        headingEl.textContent = title;
        const valueEl = document.createElement("span");
        const meter = document.createElement("meter");
        meter.setAttribute("aria-label", title);
        const track = document.createElement("div");
        track.className = "zk-rate-track";
        track.appendChild(meter);
        row.append(headingEl, valueEl, track);
        rateRows.set(title, { row, valueEl, meter, track });
      }
      const { row, valueEl, meter, track } = rateRows.get(title);
      meter.max = cap;
      meter.value = used;
      const fillRatio = used > 0 ? Math.max(ratio, 0.004) : 0;
      track.style.setProperty("--rate-fill", String(fillRatio));
      track.style.setProperty("--rate-color", meterColor(ratio));
      row.title = [
        `${used.toLocaleString()} of ${cap.toLocaleString()} tokens used today (${pct.toFixed(2)}%)`,
        `${rem.toLocaleString()} tokens remaining today · ${snap.requests || 0} request(s)`,
        countdown ? `Resets in ${countdown} (${resetLabel})` : "",
      ].filter(Boolean).join("\n");
      meter.setAttribute("aria-valuetext", row.title);
      valueEl.textContent = `${fmt(used)} / ${fmt(cap)} (${pct.toFixed(1)}%)`;
    }

    const rows = Array.from(visible, (t) => rateRows.get(t).row);
    if (rates.childNodes.length !== rows.length || rows.some((r, i) => rates.children[i] !== r)) {
      rates.replaceChildren(...rows);
      for (const t of rateRows.keys()) if (!visible.has(t)) rateRows.delete(t);
    }
  });

  // ---- Summary Cards ----
  const cards = document.createElement("div");
  cards.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:8px";
  root.appendChild(cards);

  const cardValues = {};
  for (const [k, label] of [
    ["requests", "Requests"],
    ["input", "Uncached input"],
    ["cached", "Cached input"],
    ["output", "Output"],
    ["remaining", "Left today"],
  ]) {
    const card = document.createElement("div");
    card.style.cssText = [
      "padding:9px 11px",
      "border-radius:9px",
      "background:rgba(127,127,127,.08)",
      "border:" + BORDER,
      "min-width:0",
    ].join(";");
    const labelEl = document.createElement("div");
    labelEl.textContent = label;
    labelEl.style.cssText = "font-size:10px;letter-spacing:.06em;text-transform:uppercase;opacity:.55";
    const valEl = document.createElement("div");
    valEl.textContent = "—";
    valEl.style.cssText = "font-size:15px;font-weight:650;margin-top:3px;font-variant-numeric:tabular-nums;white-space:nowrap";
    card.append(labelEl, valEl);
    cards.appendChild(card);
    cardValues[k] = valEl;
  }

  // ---- Per-Model Table ----
  const table = document.createElement("table");
  table.style.cssText = "width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;user-select:text;-webkit-user-select:text";
  const modelScroll = document.createElement("div");
  modelScroll.className = "zk-models zk-table-scroll";
  modelScroll.appendChild(table);
  const columnsButton = document.createElement("button");
  columnsButton.className = "zk-range zk-more-columns";
  columnsButton.type = "button";
  columnsButton.textContent = "Show all columns";
  columnsButton.setAttribute("aria-expanded", "false");
  columnsButton.onclick = () => {
    const full = modelScroll.toggleAttribute("data-full");
    columnsButton.textContent = full ? "Show fewer columns" : "Show all columns";
    columnsButton.setAttribute("aria-expanded", String(full));
  };
  root.append(modelScroll, columnsButton);

  // ---- Unused Models + Sync ----
  const unused = document.createElement("details");
  const unusedHeading = document.createElement("summary");
  unusedHeading.textContent = "Unused models";
  unusedHeading.style.cssText = "cursor:pointer;font-weight:600";
  const unusedTools = document.createElement("div");
  unusedTools.style.cssText = "display:flex;gap:8px;align-items:center;margin:8px 0";
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "Search unused models…";
  search.setAttribute("aria-label", "Search unused models");
  search.style.cssText = "min-width:0;flex:1;font:inherit;color:inherit;background:transparent;border:" + BORDER + ";border-radius:5px;padding:4px 8px";
  unusedTools.appendChild(search);
  const [syncing, setSyncing] = createSignal(false);
  insert(unusedTools, createComponent(ui.Button, {
    children: "Sync models",
    size: "small",
    variant: "ghost",
    type: "button",
    get busy() { return syncing(); },
    get disabled() { return syncing(); },
    onClick: () => syncCatalog(),
  }));
  const catalogNote = document.createElement("div");
  catalogNote.setAttribute("role", "status");
  catalogNote.style.cssText = "font-size:11px;opacity:.6";
  const unusedList = document.createElement("ul");
  unusedList.className = "zk-unused-list";
  unused.append(unusedHeading, unusedTools, catalogNote, unusedList);
  root.appendChild(unused);

  let catalog = panelCache.catalog;
  let catalogDue = panelCache.catalogDue;
  let catalogError = false;
  let usedIds = null;
  let lastUnusedSig = "";
  const catalogAbort = new AbortController();

  function showUnused() {
    const ids = catalog && usedIds ? catalog.filter((id) => !usedIds.has(id)) : null;
    unusedHeading.textContent = ids ? `Unused models (${ids.length})` : "Unused models";
    if (!unused.open) return;
    const query = search.value.trim().toLowerCase();
    const matches = (ids || []).filter((id) => `${id} ${displayModel(id)}`.toLowerCase().includes(query));
    const notes = [];
    if (catalogError) notes.push(catalog ? "Sync failed. Showing cached catalog." : "Model catalog unavailable.");
    if (!usedIds) notes.push("Waiting for usage data.");
    else if (!catalog && !catalogError) notes.push("Loading model catalog…");
    else if (ids && !matches.length) notes.push(query ? "No matching unused models." : "All models used in this range.");
    catalogNote.textContent = notes.join(" ");
    const sig = JSON.stringify(matches);
    if (sig === lastUnusedSig) return;
    lastUnusedSig = sig;
    unusedList.replaceChildren(...matches.map((id) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "zk-unused-name";
      name.textContent = displayModel(id);
      name.title = id;
      const count = document.createElement("span");
      count.style.cssText = "white-space:nowrap;opacity:.55";
      count.textContent = "0 req";
      li.append(name, count);
      return li;
    }));
  }
  search.oninput = unused.ontoggle = showUnused;

  async function syncCatalog() {
    if (syncing() || catalogAbort.signal.aborted) return;
    setSyncing(true);
    try {
      catalog = await syncModels();
      panelCache.catalog = catalog;
      catalogError = false;
    } catch {
      catalogError = true;
    } finally {
      catalogDue = Date.now() + (catalogError ? 60000 : 15 * 60000);
      panelCache.catalogDue = catalogDue;
      setSyncing(false);
      if (!catalogAbort.signal.aborted) showUnused();
    }
  }

  // ---- Sessions ----
  let sessions = panelCache.sessions;
  const sessionsBox = document.createElement("div");
  sessionsBox.style.cssText = "border-top:" + BORDER + ";padding-top:10px;display:flex;flex-direction:column;gap:6px";
  const sessionsHead = document.createElement("div");
  sessionsHead.textContent = "Sessions";
  sessionsHead.style.cssText = "font-size:11px;font-weight:650;letter-spacing:.04em;text-transform:uppercase;opacity:.55";
  const sessionsList = document.createElement("div");
  sessionsList.className = "zk-table-scroll";
  sessionsBox.append(sessionsHead, sessionsList);
  root.appendChild(sessionsBox);

  function renderSessions() {
    sessionsList.textContent = "";
    if (!sessions.length) {
      const empty = document.createElement("div");
      empty.textContent = "No sessions in the last 30 minutes";
      empty.style.cssText = "opacity:.5;font-size:11px";
      sessionsList.appendChild(empty);
      return;
    }
    const here = sessionId();
    const tbl = document.createElement("table");
    tbl.style.cssText = "width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums";
    const hr = document.createElement("tr");
    hr.append(th("Session", "left"), th("Key", "center"), th("Model", "left"), th("State", "left"));
    tbl.appendChild(hr);
    sessions.forEach((s, i) => {
      const last = i === sessions.length - 1;
      const tr = document.createElement("tr");
      const info = infoOf(s.id);
      const title = info?.title || info?.name || `${s.id.slice(0, 8)}…${s.id.slice(-4)}`;
      tr.appendChild(td(title + (s.id === here ? " · this one" : ""), "left", {
        last,
        strong: s.id === here,
        model: true,
        title: s.contextTokens ? `${s.id}\nLast request: ${s.contextTokens.toLocaleString()} tokens` : s.id,
      }));
      tr.appendChild(td(s.key ? `Key ${s.key}` : "—", "center", { last, strong: s.active > 0 }));
      tr.appendChild(td(s.model ? displayModel(s.model) : "—", "left", { last, muted: !s.model, model: true, title: s.model || "" }));
      const st = td("", "left", { last });
      if (s.retrying) {
        st.textContent = `Retrying (${s.retrying.retries}) · HTTP ${s.retrying.status}`;
        st.style.color = "#f0a93b";
        st.style.fontWeight = "600";
      } else if (s.active > 0) {
        st.textContent = `● ${s.active} running`;
        st.style.color = "rgb(80,170,110)";
        st.style.fontWeight = "650";
      } else {
        st.textContent = `idle ${idleText(s.idleMs)}`;
        st.style.opacity = ".55";
      }
      tr.appendChild(st);
      tbl.appendChild(tr);
    });
    sessionsList.appendChild(tbl);
  }
  renderSessions();

  // ---- Recent Errors ----
  const errorsBox = document.createElement("details");
  errorsBox.hidden = true;
  const errorsHeading = document.createElement("summary");
  errorsHeading.style.cssText = "cursor:pointer;font-weight:600;color:#f06d6d";
  const errorsList = document.createElement("ul");
  errorsList.className = "zk-unused-list";
  errorsBox.append(errorsHeading, errorsList);
  root.appendChild(errorsBox);

  let errorsSig = "";
  createEffect(() => {
    const errors = proxyStatus()?.recentErrors || [];
    const sig = JSON.stringify(errors);
    if (sig === errorsSig) return;
    errorsSig = sig;
    errorsBox.hidden = !errors.length;
    errorsHeading.textContent = errors.length
      ? `Recent errors (${errors.length}) · HTTP ${errors[0].status}`
      : "Recent errors";
    errorsList.replaceChildren(...errors.map((e) => {
      const li = document.createElement("li");
      li.textContent = `${new Date(e.at).toLocaleTimeString()} · HTTP ${e.status} · ${displayModel(e.model)}`;
      li.title = e.message || "";
      return li;
    }));
  });

  // ---- Ping Models ----
  const pingBox = document.createElement("div");
  pingBox.style.cssText = "border-top:" + BORDER + ";padding-top:10px;display:flex;flex-direction:column;gap:8px";
  const pingRow = document.createElement("div");
  pingRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap";

  const [pingBusy, setPingBusy] = createSignal(false);
  insert(pingRow, createComponent(ui.Button, {
    variant: "neutral",
    size: "small",
    type: "button",
    onClick: ping,
    get busy() { return pingBusy(); },
    get disabled() { return pingBusy(); },
    get children() { return pingBusy() ? "Pinging…" : "Ping models"; },
  }));

  const COPY_LABEL = "Copy for Discord";
  const [canCopy, setCanCopy] = createSignal(false);
  const [copyLabel, setCopyLabel] = createSignal(COPY_LABEL);
  let copyTimer;
  const copyBtn = iconAction(copyLabel, {
    get icon() { return copyLabel() === "Copied" ? "check" : copyLabel() === "Copy failed" ? "warning" : "copy"; },
    get label() { return copyLabel(); },
    get disabled() { return !canCopy(); },
    size: "small",
    variant: "ghost",
    onClick: copyResults,
  });
  pingRow.appendChild(copyBtn);

  const pingNote = document.createElement("span");
  pingNote.textContent = '"state your model and say pong"';
  pingNote.style.cssText = "opacity:.5;font-size:11px";
  pingRow.appendChild(pingNote);
  pingBox.appendChild(pingRow);

  const pingOut = document.createElement("div");
  pingOut.className = "zk-table-scroll";
  pingOut.style.cssText = "font-variant-numeric:tabular-nums";
  pingBox.appendChild(pingOut);
  root.appendChild(pingBox);

  let pingText = "";
  function discordPingTable(results) {
    const rows = results.map((p) => [
      displayModel(p.model),
      p.ok ? "ok" : "failed",
      p.ms ? secs(p.ms) : "-",
      String((p.ok ? p.text : p.error) || "").replace(/\s+/g, " ").trim(),
    ]);
    const headRow = ["Model", "Status", "Time", "Reply"];
    const widths = [0, 1, 2].map((i) => Math.max(headRow[i].length, ...rows.map((r) => r[i].length)));
    const line = (c) => `${c[0].padEnd(widths[0])}  ${c[1].padEnd(widths[1])}  ${c[2].padEnd(widths[2])}  ${c[3]}`;
    return "```\n" + [headRow, ...rows].map(line).join("\n").replace(/```/g, "'''") + "\n```";
  }

  async function copyResults() {
    if (!pingText) return;
    let ok = false;
    const ta = document.createElement("textarea");
    ta.value = pingText;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    if (!ok && navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(pingText); ok = true; } catch {}
    }
    setCopyLabel(ok ? "Copied" : "Copy failed");
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setCopyLabel(COPY_LABEL), 1400);
  }

  async function ping() {
    if (pingBusy()) return;
    setPingBusy(true);
    pingOut.textContent = "";
    pingText = "";
    setCanCopy(false);
    const waiting = document.createElement("div");
    waiting.textContent = "Asking every model…";
    waiting.style.cssText = "opacity:.6";
    pingOut.appendChild(waiting);
    try {
      const r = await fetch(endpoint.replace(/\/usage\/?$/, "/ping"), { method: "POST", cache: "no-store" });
      const j = await r.json();
      pingOut.textContent = "";
      const results = j.results || [];
      if (!results.length) {
        const none = document.createElement("div");
        none.textContent = "No models answered";
        none.style.cssText = "opacity:.6";
        pingOut.appendChild(none);
      } else {
        const tbl = document.createElement("table");
        tbl.style.cssText = "width:100%;border-collapse:collapse;font-size:12px";
        const hr = document.createElement("tr");
        hr.append(th("Model", "left"), th("Status", "left"), th("Reply", "left"), th("Time", "right"));
        tbl.appendChild(hr);
        results.forEach((p, i) => {
          const last = i === results.length - 1;
          const tr = document.createElement("tr");
          tr.appendChild(td(displayModel(p.model), "left", { last, title: p.model, model: true }));
          const st = td(p.ok ? "ok" : "failed", "left", { last, muted: !p.ok, strong: p.ok });
          st.style.color = p.ok ? "rgb(80,170,110)" : "#f06d6d";
          tr.appendChild(st);
          const reply = td(p.ok ? (p.text || "") : (p.error || ""), "left", { last, muted: !p.ok });
          reply.style.whiteSpace = "pre-wrap";
          reply.style.wordBreak = "break-word";
          reply.style.maxWidth = "260px";
          tr.appendChild(reply);
          tr.appendChild(td(p.ms ? secs(p.ms) : "—", "right", { last, muted: !p.ms }));
          tbl.appendChild(tr);
        });
        pingOut.appendChild(tbl);
        pingText = discordPingTable(results);
        setCanCopy(true);
      }
      refresh();
    } catch (e) {
      pingOut.textContent = "";
      const err = document.createElement("div");
      err.textContent = "Ping failed: " + ((e && e.message) || "unreachable");
      err.style.cssText = "opacity:.6";
      pingOut.appendChild(err);
    } finally {
      setPingBusy(false);
    }
  }

  // ---- Keys Section ----
  let keys = panelCache.keys;
  let pins = panelCache.pins;
  const keysUrl = endpoint.replace(/\/usage\/?$/, "/keys");
  const keyBox = document.createElement("div");
  keyBox.style.cssText = "border-top:" + BORDER + ";padding-top:10px;display:flex;flex-direction:column;gap:6px";

  const [keysOpen, setKeysOpen] = createSignal(false);
  const keyHead = document.createElement("button");
  keyHead.type = "button";
  keyHead.className = "zk-key-heading";
  insert(keyHead, createComponent(ui.Icon, { get name() { return keysOpen() ? "chevron-down" : "chevron-right"; }, size: "small" }));
  const keyCaption = document.createElement("span");
  keyHead.appendChild(keyCaption);
  keyBox.appendChild(keyHead);

  const keyBody = document.createElement("div");
  keyBody.id = "zk-keys-" + crypto.randomUUID();
  keyHead.setAttribute("aria-controls", keyBody.id);
  keyBox.appendChild(keyBody);

  const keyList = document.createElement("div");
  keyList.style.cssText = "display:flex;flex-direction:column;gap:4px";
  keyBody.appendChild(keyList);

  const keyCss = {
    field: [
      "width:100%", "box-sizing:border-box", "height:26px", "padding:0 8px", "border-radius:7px",
      "border:1px solid rgba(127,127,127,.35)", "background:transparent", "color:inherit",
      "font:inherit", "font-variant-numeric:tabular-nums",
    ].join(";"),
    button: [
      "height:26px", "padding:0 8px", "border-radius:7px", "border:1px solid rgba(127,127,127,.35)",
      "background:rgba(127,127,127,.08)", "color:inherit", "cursor:pointer", "font:inherit",
      "font-weight:600", "white-space:nowrap",
    ].join(";"),
  };
  const keyButton = (text, title, extra) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.title = title || "";
    b.style.cssText = keyCss.button + ";" + (extra || "");
    return b;
  };

  const addRow = document.createElement("div");
  addRow.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr) 58px;gap:6px;align-items:center;margin-top:4px";
  const addInput = document.createElement("input");
  addInput.type = "password";
  addInput.autocomplete = "off";
  addInput.spellcheck = false;
  addInput.placeholder = "Paste zk_live_… key to add";
  addInput.style.cssText = keyCss.field;
  const addBtn = keyButton("Add", "Add a Zarnkina API key (+250M/day limit)");
  const doAdd = () => {
    const v = addInput.value.trim();
    if (!v) return;
    addInput.value = "";
    saveKeys({ add: v });
  };
  addBtn.onclick = doAdd;
  addInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); doAdd(); } };
  addRow.append(addInput, addBtn);
  keyBody.appendChild(addRow);

  const keyNote = document.createElement("div");
  keyNote.style.cssText = "opacity:.55;font-size:11px";
  keyNote.textContent = "Saved to keys.json · each key adds 250M tokens/day";
  keyBody.appendChild(keyNote);
  root.appendChild(keyBox);

  function paintKeysOpen() {
    keyCaption.textContent = "Keys" + (keys.length ? ` · ${keys.length}` : "");
    keyHead.setAttribute("aria-expanded", String(keysOpen()));
    keyBody.style.cssText = `display:${keysOpen() ? "grid" : "none"};gap:8px;padding:2px 4px`;
  }
  keyHead.onclick = () => { setKeysOpen(!keysOpen()); paintKeysOpen(); };
  paintKeysOpen();

  let keySig = "";
  function renderKeys() {
    paintKeysOpen();
    keyList.textContent = "";
    if (!keys.length) {
      const empty = document.createElement("div");
      empty.textContent = "No pool keys yet — OpenCode's own credential is forwarded until you add one";
      empty.style.cssText = "opacity:.5;font-size:11px";
      keyList.appendChild(empty);
      return;
    }
    const rowStyle = "display:grid;grid-template-columns:minmax(0,1fr) 54px 54px 60px 26px;gap:5px;align-items:center";
    keys.forEach((current, idx) => {
      const i = idx + 1;
      const row = document.createElement("div");
      row.style.cssText = rowStyle;

      const input = document.createElement("input");
      input.type = "password";
      input.readOnly = true;
      input.autocomplete = "off";
      input.spellcheck = false;
      input.value = KEY_MASK;
      input.title = `Key ${i}: ${current.hint}`;
      input.style.cssText = keyCss.field;

      let editing = false;
      const reveal = keyButton("Show", `Show key ${i}`);
      reveal.onclick = async () => {
        if (editing) return;
        if (input.type === "text") {
          input.type = "password";
          input.value = KEY_MASK;
          reveal.textContent = "Show";
          return;
        }
        try {
          const r = await fetch(`${keysUrl}/reveal?slot=${i}`, { cache: "no-store" });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
          input.type = "text";
          input.value = j.key;
          reveal.textContent = "Hide";
        } catch (e) {
          keyNote.textContent = "Reveal failed: " + ((e && e.message) || "unreachable");
        }
      };

      const finishEdit = () => {
        editing = false;
        input.readOnly = true;
        input.type = "password";
        input.value = KEY_MASK;
        input.placeholder = "";
        edit.textContent = "Edit";
        reveal.disabled = false;
        reveal.style.opacity = "1";
      };
      const edit = keyButton("Edit", `Edit key ${i}`);
      edit.onclick = () => {
        if (!editing) {
          editing = true;
          input.readOnly = false;
          input.type = "password";
          input.value = "";
          input.placeholder = "new key";
          edit.textContent = "Save";
          reveal.disabled = true;
          reveal.style.opacity = ".45";
          input.focus();
          return;
        }
        const v = input.value.trim();
        if (!v) { finishEdit(); return; }
        saveKeys({ set: i, key: v });
      };
      input.onkeydown = (e) => {
        if (!editing) return;
        if (e.key === "Enter") { e.preventDefault(); edit.onclick(); }
        if (e.key === "Escape") { e.preventDefault(); finishEdit(); }
      };

      const sid = sessionId();
      const isPinned = !!sid && Number(pins[sid]) === i;
      const pinBtn = keyButton(
        isPinned ? "Pinned" : "Pin",
        sid ? `Pin this session to Key ${i}` : "Open a session first",
        isPinned ? "border:1px solid rgba(120,200,140,.65);background:rgba(120,200,140,.16)" : ""
      );
      pinBtn.disabled = !sid;
      pinBtn.style.opacity = sid ? "1" : ".45";
      pinBtn.onclick = () => {
        const id = sessionId();
        if (id) saveKeys({ pin: { session: id, key: i } });
      };

      const delBtn = keyButton("×", `Remove key ${i}`, "padding:0");
      delBtn.onclick = () => saveKeys({ remove: i });

      row.append(input, reveal, edit, pinBtn, delBtn);
      keyList.appendChild(row);
    });
  }

  async function saveKeys(payload) {
    try {
      const r = await fetch(keysUrl, { method: "POST", cache: "no-store", body: JSON.stringify(payload) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
      keys = j.keys || [];
      pins = j.pins || {};
      keySig = JSON.stringify([keys, pins, sessionId()]);
      renderKeys();
      keyNote.textContent = "Saved to keys.json · each key adds 250M tokens/day";
      refresh();
    } catch (e) {
      keyNote.textContent = "Key update failed: " + ((e && e.message) || "unreachable");
    }
  }

  // ---- Footer ----
  const footer = document.createElement("div");
  footer.style.cssText = "margin-top:auto;padding-top:6px;opacity:.5;font-size:11px";
  root.appendChild(footer);

  function renderKeyFilter() {
    if (keys.length < 2) {
      setKeyView("all");
      keyFilterBox.remove();
      return;
    }
    if (!keyFilterBox.parentNode) head.insertBefore(keyFilterBox, refreshBtn);
    const ids = ["all", ...keys.map((k) => String(k.index))];
    if (!ids.includes(keyView())) setKeyView("all");
    const sig = ids.join(",");
    if (sig !== keyOptionsSig) {
      keyOptionsSig = sig;
      keySelect.textContent = "";
      for (const id of ids) {
        const o = document.createElement("option");
        o.value = id;
        o.textContent = id === "all" ? "All keys" : `Key ${id}`;
        keySelect.appendChild(o);
      }
    }
    keySelect.value = keyView();
  }

  let data = panelCache.data;
  let error = null;

  function paint() {
    for (const [k, b] of Object.entries(buttons)) {
      b.setAttribute("aria-pressed", String(k === win));
    }

    table.textContent = "";
    if (error || !data) {
      usedIds = null;
      showUnused();
    }
    if (error) {
      for (const v of Object.values(cardValues)) v.textContent = "—";
      footer.textContent = "";
      const row = document.createElement("div");
      row.textContent = "Proxy offline: " + error;
      row.style.cssText = "opacity:.7;padding:8px 0";
      table.appendChild(row);
      return;
    }
    if (!data) {
      cardValues.requests.textContent = "…";
      return;
    }

    renderKeyFilter();

    const selectedKey = keyView();
    const dailyMap = data.dailyPerKey || data.keyBudgets || {};
    const dailyEntries = selectedKey === "all"
      ? Object.values(dailyMap)
      : (dailyMap[selectedKey] ? [dailyMap[selectedKey]] : []);
    const capToday = dailyEntries.reduce((s, d) => s + (Number(d.limit || d.budget) || DEFAULT_DAILY_LIMIT), 0) || DEFAULT_DAILY_LIMIT;
    const usedToday = dailyEntries.reduce((s, d) => s + (Number(d.used ?? d.totalTokens) || 0), 0);
    const remToday = Math.max(0, capToday - usedToday);
    cardValues.remaining.textContent = fmt(remToday);
    cardValues.remaining.parentElement.title =
      `${remToday.toLocaleString()} of ${capToday.toLocaleString()} daily tokens left (${(100 - (usedToday / capToday) * 100).toFixed(2)}%)`;

    const perKey = selectedKey !== "all" && data.perKey?.[win]?.[selectedKey];
    const w = selectedKey === "all"
      ? data.windows?.[win]
      : (perKey ? perKey.total : { requests: 0, input: 0, output: 0, cached: 0, reasoning: 0, totalTokens: 0 });

    if (!w) {
      usedIds = null;
      showUnused();
      footer.textContent = "No data yet for " + win;
      return;
    }

    cardValues.requests.textContent = String(w.requests || 0);
    const inputs = inputBreakdown(w);
    cardValues.input.textContent = fmt(inputs.uncached);
    cardValues.cached.textContent = fmt(inputs.cached);
    cardValues.input.parentElement.title = cardValues.cached.parentElement.title = inputs.title;
    cardValues.output.textContent = fmt(w.output || 0);

    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const c of COLUMNS) hr.appendChild(th(c.label, c.align, c.title));
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    const rowsSrc = selectedKey === "all" ? (data.models?.[win] || {}) : (perKey ? perKey.models : {});
    const rows = Object.entries(rowsSrc)
      .filter(([, m]) => (m.requests || 0) > 0)
      .sort((a, b) => (b[1].totalTokens || 0) - (a[1].totalTokens || 0) || (b[1].requests || 0) - (a[1].requests || 0));

    usedIds = new Set(rows.map(([id]) => id));
    showUnused();

    if (rows.length === 0) {
      const tr = document.createElement("tr");
      const empty = td("No requests in this time window", "left", { last: true, muted: true });
      empty.colSpan = COLUMNS.length;
      tr.appendChild(empty);
      tbody.appendChild(tr);
    } else {
      for (const [name, m] of rows) {
        const tr = document.createElement("tr");
        const modelInput = inputBreakdown(m);
        tr.appendChild(td(displayModel(name), "left", { model: true, title: name }));
        tr.appendChild(td(String(m.requests || 0), "right"));
        tr.appendChild(td(fmt(modelInput.uncached), "right", { title: modelInput.title }));
        tr.appendChild(td(fmt(modelInput.cached), "right", { title: modelInput.title }));
        tr.appendChild(td(fmt(m.output || 0), "right"));
        tr.appendChild(td(fmt(m.reasoning || 0), "right", { muted: !(m.reasoning > 0) }));
        tr.appendChild(td(m.avgTps ? String(m.avgTps) : "—", "right", { muted: !m.avgTps, title: tpsTitle(m) }));
        tr.appendChild(td(secs(m.ttftMs), "right", { muted: !m.ttftMs, title: ttftTitle(m) }));
        tr.appendChild(td(secs(m.avgMs), "right", { muted: !m.avgMs }));
        tr.appendChild(td(fmt(m.totalTokens || (m.input + m.output)), "right", {
          strong: true,
          title: `${(m.totalTokens || (m.input + m.output)).toLocaleString()} total tokens`,
        }));
        tbody.appendChild(tr);
      }
    }
    table.appendChild(tbody);

    if (rows.length > 1) {
      const tfoot = document.createElement("tfoot");
      const tr = document.createElement("tr");
      tr.style.background = "rgba(127,127,127,.06)";
      tr.appendChild(td("Total", "left", { strong: true, last: true }));
      tr.appendChild(td(String(w.requests || 0), "right", { strong: true, last: true }));
      tr.appendChild(td(fmt(inputs.uncached), "right", { strong: true, last: true, title: inputs.title }));
      tr.appendChild(td(fmt(inputs.cached), "right", { strong: true, last: true, title: inputs.title }));
      tr.appendChild(td(fmt(w.output || 0), "right", { strong: true, last: true }));
      tr.appendChild(td(fmt(w.reasoning || 0), "right", { strong: true, last: true }));
      tr.appendChild(td(w.avgTps ? String(w.avgTps) : "—", "right", { strong: true, last: true, title: tpsTitle(w) }));
      tr.appendChild(td(secs(w.ttftMs), "right", { strong: true, last: true, title: ttftTitle(w) }));
      tr.appendChild(td(secs(w.avgMs), "right", { strong: true, last: true }));
      tr.appendChild(td(fmt(w.totalTokens || ((w.input || 0) + (w.output || 0))), "right", { strong: true, last: true }));
      tfoot.appendChild(tr);
      table.appendChild(tfoot);
    }

    footer.textContent = `auto ${Math.round(refreshMs / 1000)}s · updated ${new Date(data.updated || Date.now()).toLocaleTimeString()}`;
  }

  const born = Date.now();
  let inFlight = false;
  async function refresh() {
    if (!root.isConnected && Date.now() - born > 15000) {
      clearInterval(timer);
      return;
    }
    if (inFlight) return;
    if (Date.now() >= catalogDue) void syncCatalog();
    inFlight = true;
    setRefreshing(true);
    try {
      const [usageRes, keysRes] = await Promise.all([
        fetch(endpoint, { cache: "no-store", connection: "close" }),
        fetch(keysUrl, { cache: "no-store", connection: "close" }).catch(() => null),
      ]);
      if (!usageRes.ok) throw new Error("HTTP " + usageRes.status);
      data = await usageRes.json();
      panelCache.data = data;
      setUsageData(data);
      error = null;
      if (keysRes && keysRes.ok) {
        const kj = await keysRes.json();
        if (Array.isArray(kj.sessions)) {
          sessions = kj.sessions;
          panelCache.sessions = sessions;
          renderSessions();
        }
        if (Array.isArray(kj.keys)) {
          keys = kj.keys;
          pins = kj.pins || {};
          panelCache.keys = keys;
          panelCache.pins = pins;
          const sig = JSON.stringify([keys, pins, sessionId()]);
          if (sig !== keySig) {
            keySig = sig;
            renderKeys();
          }
        }
      }
    } catch (e) {
      error = (e && e.message) || "unreachable";
    } finally {
      inFlight = false;
      setRefreshing(false);
    }
    paint();
  }

  const timer = setInterval(refresh, refreshMs);
  onCleanup(() => {
    clearInterval(timer);
    clearTimeout(copyTimer);
    catalogAbort.abort();
  });

  paint();
  refresh();
  return root;
}

module.exports = {
  default: Plugin.define({
    i18n: { en: { title: "Zarnkina usage", heading: "Usage" } },
    setup(ctx) {
      const endpoint = (ctx.options && ctx.options.usageEndpoint) || "http://127.0.0.1:17335/usage";
      const refreshMs = Math.max(1000, Number(ctx.options && ctx.options.refreshMs) || 5000);
      const key = `${ctx.id}:usage`;
      const statusUrl = endpoint.replace(/\/usage\/?$/, "/status");

      // Poll status once a second, skipping a tick if the previous call hasn't
      // finished yet so slow networks never pile up overlapping requests.
      // `connection: close` avoids reusing a pooled loopback socket right at
      // Node's 5s keepAliveTimeout boundary (sporadic ECONNRESET otherwise).
      let statusInFlight = false;
      const statusTimer = setInterval(async () => {
        if (statusInFlight) return;
        statusInFlight = true;
        try {
          const r = await fetch(statusUrl, { cache: "no-store", connection: "close" });
          setProxyStatus(r.ok ? await r.json() : null);
        } catch {
          setProxyStatus(null);
        } finally {
          statusInFlight = false;
        }
      }, 1000);

      const tickTimer = setInterval(() => setTick((n) => n + 1), 1000);

      const workingProvider = {
        id: "zarnkina",
        show: (input) => {
          tick();
          const seconds = elapsedSeconds(input.session);
          if (seconds === null) return undefined;
          const s = proxyStatus();
          const retry = s && s.sessions && input.session ? s.sessions[input.session.id] : null;
          const suffix = retry ? ` · retrying ${retry.retries} · HTTP ${retry.status}` : "";
          return {
            label: `Working (${formatSeconds(seconds)}${suffix})`,
            icon: "status",
            tone: retry ? "warning" : undefined,
            title: retry
              ? `${displayModel(retry.model)} returned HTTP ${retry.status}; Zarnkina proxy is retrying`
              : "Zarnkina is working",
          };
        },
      };
      ctx.add(Registry.define("prism-usage.working-providers"), workingProvider);
      const shared = ctx.use(Contract.define("prism-usage.working"));
      ctx.add(ComposerPill, () => (shared().status === "active" ? undefined : {
        id: "working",
        order: 5,
        show(input) {
          const session = input.session;
          if (session.server.data.session.get(session.id)?.model?.providerID === workingProvider.id) {
            return workingProvider.show(input);
          }
        },
      }));

      const tab = {
        id: "usage",
        get title() { return ctx.t("title"); },
        closable: "compact",
        fallback: true,
      };

      const open = () => {
        const session = ctx.sessions.current();
        if (session) ctx.layout.open(key, session);
      };

      ctx.add(Panel, {
        id: "usage",
        region: "side",
        width: "narrow",
        mobile: {
          get title() { return ctx.t("title"); },
          order: 40,
          kind: "menu",
          icon: "status",
          cached: true,
        },
        list: (input) => (input.open.includes("usage") ? [tab] : []),
        render: () => buildPanel(
          ctx.ui,
          endpoint,
          refreshMs,
          ctx.t("heading"),
          () => {
            const s = ctx.sessions && ctx.sessions.current ? ctx.sessions.current() : null;
            return s && s.id ? s.id : null;
          },
          (id) => {
            const s = ctx.sessions && ctx.sessions.current ? ctx.sessions.current() : null;
            return s && s.server && s.server.data && s.server.data.session && s.server.data.session.get(id);
          },
          () => ctx.client.rpc(catalogRpc).sync({})
        ),
      });

      ctx.add(MenuItem, () => ({
        menu: "session.panel",
        id: "usage",
        title: ctx.t("title"),
        icon: "status",
        description: "250M/day · tokens · tps",
        run: open,
      }));

      ctx.add(Command, () => ({
        id: "usage",
        title: ctx.t("title"),
        section: "navigation",
        run: open,
      }));

      return () => {
        clearInterval(statusTimer);
        clearInterval(tickTimer);
      };
    },
  }),
};
