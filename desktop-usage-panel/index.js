// desktop-usage-panel/index.js — OpenCode V2 server plugin for Zarnkina
// Registers the Zarnkina provider & models (routed through local zarnkina-proxy),
// injects x-opencode-session-id for session tracking & key pinning, syncs the
// live model catalog via RPC, and pairs with gui-experimental.cjs for the
// native OpenCode Desktop sidebar panel.

import { Model, Provider } from "@opencode/plugin";

const PROXY_ORIGIN = process.env.ZARNKINA_PROXY_URL || "http://127.0.0.1:17335";
const DEFAULT_API_KEY = process.env.ZARNKINA_API_KEY || "unused-with-a-key-pool";

const MODEL_LABELS = {
  "zarnkina-gemini-4-neon": "Gemini 4 Neon",
  "zarnkina-gemini-4-argon": "Gemini 4 Argon",
  "zarnkina-gemini-4-carbon": "Gemini 4 Carbon",
  "zarnkina-gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "zarnkina-deepseek-v4.1-flash-fast": "DeepSeek V4.1 Flash Fast",
  "zarnkina-deepseek-v4.1-flash-uncensored-fp8": "DeepSeek V4.1 Flash Uncensored",
  "zarnkina-deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
  "zarnkina-step-5-preview": "Step 5 Preview",
  "zarnkina-glm-5.3-flash-fast": "GLM 5.3 Flash Fast",
  "zarnkina-glm-5.3": "GLM 5.3",
  "zarnkina-kimi-k3.1-pro": "Kimi K3.1 Pro",
};

const DEFAULT_CATALOG = [
  { id: "zarnkina-gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 1048576, maxOutputTokens: 131072, image: true, reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { id: "zarnkina-gemini-4-argon", name: "Gemini 4 Argon", contextWindow: 1048576, maxOutputTokens: 131072, image: true, reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { id: "zarnkina-gemini-4-carbon", name: "Gemini 4 Carbon", contextWindow: 1048576, maxOutputTokens: 131072, image: true, reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { id: "zarnkina-gemini-4-hydrogen", name: "Gemini 4 Hydrogen", contextWindow: 1048576, maxOutputTokens: 131072, image: true, reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { id: "zarnkina-deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast", contextWindow: 1048576, maxOutputTokens: 131072, image: false, reasoning_efforts: ["low", "medium", "high"] },
  { id: "zarnkina-deepseek-v4.1-flash-uncensored-fp8", name: "DeepSeek V4.1 Flash Uncensored", contextWindow: 1048576, maxOutputTokens: 131072, image: false, reasoning_efforts: ["low", "medium", "high"] },
  { id: "zarnkina-deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", contextWindow: 1048576, maxOutputTokens: 131072, image: true, reasoning_efforts: ["low", "medium", "high"] },
  { id: "zarnkina-step-5-preview", name: "Step 5 Preview", contextWindow: 1048576, maxOutputTokens: 131072, image: false, reasoning_efforts: ["low", "medium", "high"] },
  { id: "zarnkina-glm-5.3-flash-fast", name: "GLM 5.3 Flash Fast", contextWindow: 1048576, maxOutputTokens: 131072, image: false, reasoning_efforts: ["low", "medium", "high"] },
  { id: "zarnkina-glm-5.3", name: "GLM 5.3", contextWindow: 1048576, maxOutputTokens: 131072, image: false, reasoning_efforts: ["low", "medium", "high"] },
  { id: "zarnkina-kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextWindow: 1048576, maxOutputTokens: 131072, image: true, reasoning_efforts: ["low", "medium", "high", "max"] },
];

const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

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

function normalizeCatalog(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of entries) {
    const id = raw?.id;
    if (typeof id !== "string" || !/^[\w][\w.-]*$/.test(id) || seen.has(id)) continue;
    if (raw.available === false) continue;
    seen.add(id);
    const efforts = Array.isArray(raw.reasoning_efforts)
      ? raw.reasoning_efforts.filter((e) => VALID_EFFORTS.has(e))
      : [];
    out.push({
      id,
      name: MODEL_LABELS[id] || raw.name || id,
      contextWindow: Number(raw.contextWindow) || 1048576,
      maxOutputTokens: Number(raw.maxOutputTokens) || 131072,
      image: raw.image !== false,
      reasoning_efforts: efforts,
    });
  }
  return out;
}

function buildModelInfo(providerID, spec) {
  const info = Model.Info.default(providerID, Model.ID.make(spec.id));
  info.name = MODEL_LABELS[spec.id] || spec.name || spec.id;
  info.capabilities = {
    tools: true,
    input: spec.image ? ["text", "image"] : ["text"],
    output: ["text"],
  };
  info.compatibility = {
    ...(info.compatibility || {}),
    reasoningField: "reasoning_content",
    maxTokensField: "max_tokens",
  };
  if (Array.isArray(spec.reasoning_efforts) && spec.reasoning_efforts.length > 0) {
    info.capabilities.reasoning = {
      supported: true,
      effort: spec.reasoning_efforts,
    };
    info.variants = spec.reasoning_efforts.map((effort) => ({
      id: effort,
      settings: { reasoningEffort: effort },
    }));
  }
  info.limit = {
    context: spec.contextWindow || 1048576,
    output: spec.maxOutputTokens || 131072,
  };
  info.cost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
  return info;
}

export default {
  id: "zarnkina-usage",
  async setup(ctx) {
    const usageEndpoint = ctx.options?.usageEndpoint || `${PROXY_ORIGIN}/usage`;
    const baseOrigin = new URL(".", usageEndpoint);
    const modelsEndpoint = new URL("v1/models", baseOrigin);
    const baseURL = new URL("v1", baseOrigin).href;
    const providerID = Provider.ID.make("zarnkina");

    const cacheKey = `zarnkina-catalog-v1:${modelsEndpoint.href}`;
    const saved = await ctx.storage.get(cacheKey);
    let catalog = Array.isArray(saved) && saved.length > 0 ? normalizeCatalog(saved) : DEFAULT_CATALOG;
    if (catalog.length === 0) catalog = DEFAULT_CATALOG;

    await ctx.provider.transform((editor) => {
      const models = catalog.map((spec) => buildModelInfo(providerID, spec));
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Zarnkina",
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL,
            apiKey: ctx.options?.apiKey || DEFAULT_API_KEY,
            timeout: 1800000,
            headerTimeout: 600000,
            chunkTimeout: 600000,
          },
        },
        models,
      });
    });

    await ctx.session.hook(
      "http.request",
      async (e) => {
        try {
          if (new URL(e.request.url).origin !== baseOrigin.origin) return;
          e.request.headers.set("x-opencode-session-id", e.sessionID);
        } catch {}
      },
      { providerID: "zarnkina" }
    );

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "zarnkina",
        description: "Zarnkina AI provider daily usage and 250M/day token limit tools",
      });

      editor.add({
        name: "usage",
        description: "Get Zarnkina daily usage statistics and remaining 250M/day token budget per key",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "zarnkina", codemode: true },
        execute: async () => {
          try {
            const response = await fetch(usageEndpoint, { cache: "no-store", signal: AbortSignal.timeout(5000) });
            if (!response.ok) return { content: `Proxy returned HTTP ${response.status}` };
            const u = await response.json();
            const today = u.windows?.["24u"] || {};
            const daily = u.dailyPerKey || u.keyBudgets || {};
            const limitM = Math.round((u.dailyTokenLimit || 250_000_000) / 1e6);
            let summary = "## Zarnkina Daily Usage Report\n\n";
            summary += `**Today (${u.dailyResetMode || "utc"}):** ${today.requests || 0} requests, ${((today.input || 0) + (today.output || 0)).toLocaleString()} tokens\n\n`;
            summary += `### Tokens / Day Meter (${limitM}M / day per key)\n`;
            for (const [slot, stats] of Object.entries(daily)) {
              const used = stats.used ?? stats.totalTokens ?? 0;
              summary += `- Key ${slot} (${stats.hint}): ${stats.usedPercent}% used (${used.toLocaleString()} / ${(stats.limit || 250_000_000).toLocaleString()}, ${stats.remaining.toLocaleString()} left today)\n`;
            }
            return { content: summary };
          } catch (err) {
            return { content: `Error fetching Zarnkina usage: ${err?.message || err}` };
          }
        },
      });

      editor.add({
        name: "dashboard",
        description: "Show Zarnkina usage sidebar panel instructions and web fallback URL",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "zarnkina", codemode: true },
        execute: async () => {
          const url = new URL("dashboard", baseOrigin).href;
          return {
            content: `Open the Zarnkina usage panel from the OpenCode Desktop side panel (+ menu -> "Zarnkina usage") or Command Palette ("Zarnkina usage").\nWeb fallback: ${url}`,
          };
        },
      });
    });

    const stop = new AbortController();
    let inFlight;

    async function readCatalog() {
      const response = await fetch(modelsEndpoint, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) throw new Error(`Zarnkina catalog returned HTTP ${response.status}`);
      const json = await response.json();
      const next = normalizeCatalog(json?.data);
      if (next.length > 0 && JSON.stringify(next) !== JSON.stringify(catalog)) {
        const old = catalog;
        catalog = next;
        try {
          await ctx.provider.reload();
        } catch (err) {
          catalog = old;
          throw err;
        }
        await ctx.storage.set(cacheKey, next);
      }
      return catalog.map((m) => m.id);
    }

    function sync() {
      return (inFlight ||= readCatalog().finally(() => {
        inFlight = undefined;
      }));
    }

    await ctx.rpc.register(catalogRpc, { sync });

    const initTimer = setTimeout(() => void sync().catch(() => {}), 2000);
    const interval = setInterval(() => void sync().catch(() => {}), 15 * 60 * 1000);
    try { initTimer.unref?.(); interval.unref?.(); } catch {}

    return () => {
      stop.abort();
      clearTimeout(initTimer);
      clearInterval(interval);
    };
  },
};
