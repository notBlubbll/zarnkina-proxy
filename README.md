# zarnkina-proxy

An OpenCode V2 plugin, OpenCode Desktop sidebar panel, and standalone daemon
for Zarnkina (`categories-marble-commerce-scale.trycloudflare.com`). Based on `fasfas-proxy`
and `prism-proxy`, with a **250,000,000 tokens/day meter per key**, key pooling,
session pinning, pre-commit retries, early SSE keepalives, and full usage
accounting.

## Why

- **250M tokens/day limit per key**: tracks daily input + output tokens per key
  and displays live **Tokens / day** meters with a reset countdown in the
  OpenCode Desktop sidebar.
- **Header-timeout protection & streaming**: Text requests to `/v1/chat/completions`
  stream by default when `stream` is omitted (an explicit `stream: false` keeps a
  buffered reply), with `TCP_NODELAY` and immediate header flushing. Because
  Zarnkina's Cloudflare Worker buffers full completions server-side before
  emitting SSE chunks in a burst, the proxy sends early `200 text/event-stream`
  headers and `: keepalive` comments every 10 seconds so OpenCode never fails
  with `Timed out waiting for response headers`, while still allowing pre-commit
  retries on transient `429`/`5xx`/network errors.
- **Thinking / reasoning support**: Every model configures
  `compatibility.reasoningField: "reasoning_content"` and per-model
  `reasoningEffort` variants (`low` / `medium` / `high` / `xhigh` / `max`
  matching `/v1/models`) so OpenCode exposes thinking-effort options and renders
  thinking blocks natively.
- **Key pool**: stores multiple keys in `keys.json` (git-ignored), pins each
  OpenCode session to one key, and prefers keys with the fewest active sessions
  and lowest daily usage. When `keys.json` is empty, the client's inbound
  `Authorization` header is forwarded unchanged.

## Daily limit

| Meter | Default | Env |
| --- | --- | --- |
| Tokens / day | `250,000,000` per key | `ZARNKINA_DAILY_TOKEN_LIMIT` |
| Daily reset | `utc` (`00:00 UTC`) | `ZARNKINA_DAILY_RESET` (`utc` or `local`) |

## Install

### As OpenCode V2 plugins (recommended)

```sh
git clone https://github.com/notBlubbll/zarnkina-proxy.git
cd zarnkina-proxy
cp keys.json.example keys.json   # paste your zk_live_... key(s)

# Install the auto-starting proxy plugin + Desktop sidebar usage panel
mkdir -p ~/.config/opencode/plugins/zarnkina-proxy
cp index.js keys.json ~/.config/opencode/plugins/zarnkina-proxy/
cp -r desktop-usage-panel ~/.config/opencode/plugins/zarnkina-usage

opencode reload
```

`desktop-usage-panel/` automatically registers the `zarnkina` provider and syncs
its live model catalog from `/v1/models` — you do not even need to paste a
`providers.zarnkina` block into `opencode.json`. (If you prefer manual provider
config instead, [`opencode.zarnkina.json`](./opencode.zarnkina.json) is included.)

### Standalone daemon

```sh
cp keys.json.example keys.json   # paste your zk_live_... key(s)
node index.js                    # or: bun index.js
```

Listens on `http://127.0.0.1:17335` (`http://127.0.0.1:17335/v1` for OpenAI-compatible
clients, `http://127.0.0.1:17335/dashboard` for the fallback web dashboard).

## Desktop sidebar panel

`desktop-usage-panel/` adds a **Zarnkina usage** tab to the OpenCode Desktop
session side region:

- **Daily token limit** meter per key (`Tokens / day` against the `250M/day`
  limit, with live reset countdown and amber/red warning thresholds at 75%/90%)
- **Summary cards**: Requests, Uncached input, Cached input (with hover cache-hit
  %), Output, and Left today
- **Per-model table** across `Today` (`24u`) / `24h` / `7d` / `30d` / `All`
  windows (Req, Uncached, Cached, Out, Reason, `tok/s`, TTFT, avg latency, Total)
- **Unused models** drawer with search and **Sync models** (fetches `/v1/models`
  live and reloads OpenCode's provider catalog)
- **Sessions** table showing active/idle sessions pinned to keys
- **Recent errors** collapsible log
- **Ping models** button with **Copy for Discord**
- **Keys** manager (Show/Hide, Edit/Save, Pin to current session, Remove, Add)
- **Working / Retrying** composer pill (integrates with `prism-usage.working-providers`
  when installed, or renders standalone)

Open **Zarnkina usage** from the side panel's **+** menu or the Command Palette.

## Keys

`keys.json` supports up to 16 keys:

```json
{
  "keys": ["zk_live_..."],
  "pins": {},
  "seen": {}
}
```

- `GET /keys` — masked keys, session pins, and active sessions
- `POST /keys` — accepts `{"add":"..."}`, `{"set":1,"key":"..."}`, `{"remove":1}`, `{"pin":{"session":"ses_...","key":1}}`
- `GET /keys/reveal?slot=1` — returns the full key to loopback clients only

## Endpoints

- `GET /healthz` / `GET /health` — health and instance ID
- `GET /status` — active count, daily 250M/key meter, reset time, retry states, recent errors
- `GET /usage` — `24u` / `24h` / `7d` / `30d` / `all` windows, per-model and per-key stats
- `GET /keys`, `POST /keys`, `GET /keys/reveal?slot=N` — key pool management
- `POST /ping` — pings every live model in `/v1/models`
- `GET /dashboard` — web dashboard fallback
- `POST /admin/reload` with `x-zarnkina-admin: 1` — hot-reload `index.js`

## Env vars

| Var | Default | Meaning |
| --- | --- | --- |
| `ZARNKINA_PROXY_PORT` | `17335` | listen port (`127.0.0.1` only) |
| `ZARNKINA_PROXY_UPSTREAM` | `https://categories-marble-commerce-scale.trycloudflare.com/v1` | upstream base URL |
| `ZARNKINA_PROXY_KEYS` | — | comma-separated keys added to the pool |
| `ZARNKINA_PROXY_KEYS_FILE` | `keys.json` | key/pin store path |
| `ZARNKINA_DAILY_TOKEN_LIMIT` | `250000000` | daily token limit per key |
| `ZARNKINA_DAILY_RESET` | `utc` | `utc` (`00:00 UTC`) or `local` (local midnight) |
| `ZARNKINA_EARLY_HEADER_MS` | `10000` | send early SSE headers + keepalives after this delay |
| `ZARNKINA_MAX_ATTEMPTS` | `200` | hard cap on upstream attempts per request |
| `ZARNKINA_RETRY_WINDOW_MS` | `600000` | keep retrying transient upstream failures for up to this long before surfacing the error (early SSE keepalives hold the client meanwhile) |
| `ZARNKINA_KEEPALIVE_MS` | `10000` | `: keepalive` comment interval while waiting |
| `ZARNKINA_UPSTREAM_HEADER_TIMEOUT_MS` | `120000` | upstream response header timeout before retry |
| `ZARNKINA_UPSTREAM_BODY_TIMEOUT_MS` | `600000` | upstream stream/body idle timeout |
| `ZARNKINA_PROXY_PING_TIMEOUT_MS` | `30000` | per-model ping timeout |

## Files

- `index.js` — proxy, daily token meter, key pool, pre-commit retries, usage accounting
- `desktop-usage-panel/` — OpenCode V2 provider plugin & Desktop sidebar panel
- `opencode.zarnkina.json` — optional manual OpenCode provider block
- `keys.json.example` — placeholder key file
- `keys.json` — real key(s), git-ignored
- `.zarnkina-usage.json` / `.zarnkina-usage.jsonl` — usage history, git-ignored
- `.zarnkina-proxy.log` — log, git-ignored

## License

MIT
