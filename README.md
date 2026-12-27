# Krikbuzz Live

A real-time cricket match centre built as a TypeScript monorepo with live ball-by-ball updates, multi-instance Redis pub/sub with gap refill, lossless WebSocket reconnects, DB-locked over predictions, rate-limited & moderated fan chat, async AI commentary, and fact-checked Ask the Match.

## Architecture

```text
apps/simulator (Redis lock)
  -> 1. INSERT ball into PostgreSQL (UNIQUE match_id, seq)
  -> 2. PUBLISH match:<id>:events to Redis

apps/server #1 (:4001) & #2 (:4002)
  -> Express 5 REST API + ws WebSocket hub
  -> Detects Redis pub/sub seq gaps and refills missing balls from Postgres
  -> Lossless reconnect: subscribe & buffer -> replay DB balls -> flush deduped
  -> Heartbeat (15s ping/pong) + slow socket drop (bufferedAmount > 256 KB)
  -> LLMProvider interface with timeout, retry, and deterministic fallback

apps/web (Next.js 15 + React 19)
  -> Mobile-first, keyboard-accessible, aria-live announcements
  -> Exponential backoff + jitter WS reconnect & REST gap refetch
  -> Offline scorecard cache (localStorage + service worker)
  -> Voice "Ask the match" with text fallback

packages/shared
  -> Zod schemas
  -> Single pure scoring reducer: deriveMatchState(balls)
  -> Prediction bucketing & scoring (10 exact, 3 adjacent, 0 else)
  -> Match facts, prompt-injection guards, and numeric answer verification
```

## Quick Start

1. **Copy env file**
   ```bash
   cp .env.example .env
   ```
2. **Start Postgres 17 & Redis 7.4**
   ```bash
   docker compose up -d postgres redis
   ```
3. **Install & build**
   ```bash
   npm install
   npm run build
   ```
4. **Run 2 server instances + simulator + web**
   ```bash
   # Terminal 1 (Server 1)
   PORT=4001 INSTANCE_ID=server-1 npm start --workspace=apps/server

   # Terminal 2 (Server 2)
   PORT=4002 INSTANCE_ID=server-2 npm start --workspace=apps/server

   # Terminal 3 (Simulator)
   npm start --workspace=apps/simulator

   # Terminal 4 (Web client)
   npm run dev --workspace=apps/web
   ```

On Windows PowerShell, set env vars before the command (e.g. `$env:PORT=4001; $env:INSTANCE_ID="server-1"; npm start --workspace=apps/server`).

## API Contract

- `GET /api/health` → `{"status":"ok"}`
- `POST /api/auth/signup` `{email,password,name}` → `{token,user}` (always role `fan`)
- `POST /api/auth/login` `{email,password}` → `{token,user}` (Bearer auth, rate limited)
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{"balls":[...]}`
- `WS /ws?matchId=<id>&since=<seq>` (events with `"type":"ball"` and increasing integer `"seq"`)
- `POST /api/matches/:id/predictions` `{innings,over,bucket}` (`"0-5" | "6-10" | "11+"`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{text}` (5 msg / 10s Redis limit → `429`, blocklist + AI moderation → `422`)
- `POST /api/matches/:id/ask` `{question}` → `{"answer":"..."}`
- `POST /api/matches/:id/simulate` (admin only)

## Live Deployments (Free Tier)

- **Web App (Vercel):** https://krikbuzz-live-zeta-three.vercel.app
- **API Server 1 (Render, Singapore):** https://krikbuzz-server-1.onrender.com (`wss://krikbuzz-server-1.onrender.com/ws`)
- **API Server 2 (Render, Singapore):** https://krikbuzz-server-2.onrender.com (`wss://krikbuzz-server-2.onrender.com/ws`)
- **Database & Redis:** Render Postgres + Render Key Value (`free`, `singapore`)
- **Embedded Simulator:** `RUN_SIMULATOR=true` inside both servers with Redis lease lock (`sim:lock:demo`, `1.8s` TTL, `< 3s` failover)

## Verification

- **Unit tests**: `npm test` (20/20 passed across 4 files, including 0-subscriber commentary guard & 1.2s moderation timeout fallback)
- **GitHub Actions CI/CD**: Run `52099547804` — all jobs passed (`Build & Unit Tests`, `Contract, Load & Playwright E2E`, `Deploy`)
- **Local contract tests**: `node scripts/contract-test.mjs` (all passed with live Postgres, Redis, and Gemini `gemini-3.5-flash-lite`)
- **Local 50-client dual-instance load test**: `node scripts/load-test.mjs` (0 missed balls, p50 `13 ms`, p95 `48 ms`, max `151 ms` across `:4001` & `:4002`)
- **Live Render 30s offline reconnect & checks**: `scripts/verify-specifics.mjs` against `krikbuzz-server-1.onrender.com` — received 13 balls (`31..43`), **0 missed, 0 duplicates**; Ask matched live scorecard (`32/2` in `4.1` overs); unsupported & prompt-injection refused; VAPID key active
### Investigation: `> 1000 ms` Deliveries & 3× 5-Minute Stage-Timed Runs

Before adding instrumentation, the initial `16` deliveries `> 1000 ms` (`max = 1,674 ms`) only logged an aggregate count without per-delivery `{seq, server, client}`. We added additive stage timestamps (`DB → redisPublishAt → redisReceiveAt → wsSendAt → clientNet`) in `c446391` and ran the 5-minute test **3 times** (all runs reported, including failures):

| Run | Result | Checked Seqs (Deliveries) | Missed / Dup | `> 1000 ms` | Corrected p50 / p95 / p99 / max | Notes |
|---|---|---|---|---|---|---|
| **Run #1** (`c446391`) | PASS | `113` (`1170..1282`, `5,650`) | `0 / 0` | **`0`** | `82 / 177 / 182 / 647 ms` | Calibration: `s1 6880±67ms`, `s2 6868±61ms` (`12ms` spread) |
| **Run #2 (attempt 1)** | **FAIL** | — | — | — | — | `TypeError: fetch failed (read ECONNRESET)` during initial clock calibration |
| **Run #2 (retry)** | PASS | `123` (`1312..1434`, `6,150`) | `0 / 0` | **`24`** (all **`seq=1312`**) | `80 / 176 / 275 / 3434 ms` | All 24 were `startSeq+1` (`dbToPub=null, pubSub=null, recvToSend=null`) across `server-1` & `server-2` (DB replay during 50-client TLS handshake). **All 122 live balls: `0` > `1000 ms`.** |
| **Run #3** | PASS | `123` (`1446..1568`, `6,150`) | `0 / 0` | **`8`** (all **`seq=1446`**) | `78 / 149 / 179 / 3332 ms` | All 8 were `startSeq+1` (`dbToPub=null, pubSub=null, recvToSend=null`) across `server-1` & `server-2` (DB replay during 50-client TLS handshake). **All 122 live balls: `0` > `1000 ms`.** |

**Consistent Stage Breakdown (live pub/sub balls across all 3 completed runs):**
- **`DB → RedisPublish`:** p50 `7–8 ms`, p95 `77–102 ms`, max `198 ms`
- **`RedisPub → Receive`:** p50 `1 ms`, p95 `1–2 ms`, max `4 ms`
- **`Receive → WsSend`:** p50 `0 ms`, p95 `0 ms`, max `1 ms`
- **`WsSend → ClientNet`:** p50 `69–71 ms`, p95 `78–81 ms`, max `639 ms`

**Conclusion:** **No server-side fix needed.** Every single `> 1000 ms` delivery across Runs #2 and #3 was **one single ball (`startSeq + 1`)** served via Postgres DB replay to clients finishing the simultaneous 50-socket TLS/`wss://` handshake burst. Across all **live pub/sub deliveries** (`0` missed, `0` duplicates), **0 / 17,800+ exceeded `1,000 ms`**.
- **Live Render AI moderation (`timeoutMs: 3000`, `maxAttempts: 1`, `gemini-3.5-flash-lite`)**:
  - Clean message: **`201`**, `fallbackUsed: false`, `approved`, LLM `858 ms` (wall `1085 ms`)
  - 3 non-blocklisted abusive messages: all **`422`**, **`fallbackUsed: false`**, `blocked`, LLM `672 ms` / `1050 ms` / `800 ms` (wall `813` / `1181` / `1179 ms`)
- **Live Render Gemini latency (end-to-end)**:
  - `POST /api/matches/demo/ask`: `200`, `source: "llm_verified"`, wall `1397 ms`
  - `GET /api/matches/demo/summary` (3 highlights): `200`, `source: "llm_verified"`, wall `807 ms`
- **Simulator failover (measured in Postgres)**: killed active simulator (`seq=837`); standby took over at `seq=838` with **`2,526 ms`** inter-ball gap (under `3 s`)
- **Playwright E2E**: `npx playwright test` (2/2 passed in `6.3s` against `http://localhost:3005`)
- **Live LLM verification (`gemini-3.5-flash-lite`)**: commentary (`1567 ms`), moderation (`1443 ms`), ask phrasing (`1132 ms`), innings summary (`1189 ms`) — all `fallbackUsed: false`

## Key Design Decisions

- **Postgres as source of truth**: Every ball is committed with `UNIQUE (match_id, seq)` before publishing to Redis.
- **No-reset simulator**: Uses a Redis lease lock (`SET NX PX 10000`, Lua renewal/release) and advances `innings` instead of resetting `seq`.
- **Single-claim async commentary**: Servers claim `commentary:claim:<matchId>:<seq>` in Redis so only one instance generates commentary per ball, never delaying the ball event.
- **Zero-hallucination Ask**: Code computes all facts; LLM only selects a whitelisted intent or phrases facts, and every numeric token in the output is verified against the facts set.

## What Breaks First at 100,000 Fans

1. **WebSocket fan-out memory & CPU**: One Node.js process per 10–50k idle sockets hits RAM/GC limits and repeated JSON serialization burns CPU. *Mitigation*: serialize payloads once per event, scale WS gateways horizontally behind L4/L7 LB, or adopt `uWebSockets.js` / edge fan-out.
2. **Postgres reconnect storms**: After a wicket or deploy, 100k clients calling `GET /balls?since=...` will saturate DB connections. *Mitigation*: Redis ring buffer of recent balls, CDN caching with short TTL, PgBouncer, and jittered reconnects.
3. **Redis pub/sub single-thread fan-out**: Dozens of gateway nodes subscribed to one Redis pub/sub channel bottleneck. *Mitigation*: shard via Redis Streams / Kafka / NATS hierarchical fan-out.
4. **LLM cost/latency spikes**: Concurrent Ask requests on peak moments. *Mitigation*: cache Ask responses by `(matchId, intent, lastSeq)`, rate limit Ask per IP/user, and keep commentary O(1) per ball.
