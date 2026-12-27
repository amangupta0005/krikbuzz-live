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

## Verification

- **Unit tests**: `npm test` (17/17 passed across 3 files)
- **Contract tests**: `node scripts/contract-test.mjs` (all passed with live Postgres, Redis, and Gemini `gemini-3.5-flash-lite`)
- **Specific checks** (30s offline reconnect, Ask facts, unsupported & prompt-injection refusal, VAPID key): `node scripts/verify-specifics.mjs` (passed: 12 balls replayed `338..349`, 0 missed, 0 duplicates)
- **50-client dual-instance load test**: `node scripts/load-test.mjs` (passed: 0 missed balls, p50 `13 ms`, p95 `48 ms`, max `151 ms` across `:4001` & `:4002`)
- **Playwright E2E**: `npx playwright test` (2/2 passed in `6.3s` against `http://localhost:3005`)
- **Live LLM verification (`gemini-3.5-flash-lite`)**: commentary (`1567 ms`), moderation (`1443 ms`), ask phrasing (`1132 ms`), innings summary (`1189 ms`) — all `fallbackUsed: false`
- **Simulator failover**: killed active simulator (`seq=337`); standby acquired `sim:lock:demo` after 10s TTL and resumed at `seq=338` (innings 3)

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
