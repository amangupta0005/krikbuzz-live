# Krikbuzz Live

A real-time cricket match centre built as a TypeScript monorepo (`packages/shared`, `apps/server`, `apps/simulator`, `apps/web`), powered by **Aiven Free PostgreSQL 18.7**, **Render Key Value (Redis/Valkey)**, and **Google Gemini (`gemini-3.5-flash-lite`)**.

## Live Links

- **Web App (Vercel, Hobby):** https://krikbuzz-live-zeta-three.vercel.app
- **API Server 1 (Render Free, Singapore — active 24/7):** https://krikbuzz-server-1.onrender.com (`wss://krikbuzz-server-1.onrender.com/ws`)
- **API Server 2 (Render Free, Singapore — used for dual-instance testing; suspend after testing to stay within Render's free monthly hours):** https://krikbuzz-server-2.onrender.com
- **GitHub Repository (Public):** https://github.com/amangupta0005/krikbuzz-live
- **Architecture Doc:** [ARCHITECTURE.md](./ARCHITECTURE.md)

> **Free-tier unattended plan (through 31 Jan 2027):** Vercel Hobby serves `apps/web` pointing only to `server-1`. Suspending `server-2` keeps `server-1` within Render's free `750 hrs/month`. Aiven Free Postgres does not expire after 30 days (projected `~329 MB` by 31 Jan 2027, well under `1 GB`).

## Test Logins

- **Fan account:** Sign up directly in the UI (**Sign in / Sign up → Switch to Sign up** — signup always creates role `fan`, requires 8+ character password). Or use a dedicated reviewer account you create during review.
- **Admin account:** Seeded automatically from `ADMIN_EMAIL` / `ADMIN_PASSWORD` environment variables (never committed to Git). Contact the author if reviewer admin access is needed.

## Feature Status

| Feature | Status | Notes |
|---|---|---|
| Live scoreboard & ball-by-ball WS | **Live & Verified** | `wss://` reconnect with backoff + jitter, gap refill, innings dividers, `Prev Inn` summary |
| Auth & RBAC (`fan`/`admin`) | **Live & Verified** | `scrypt` hashing, JWT Bearer, forced `fan` on signup, login rate limit, prod fail-fast secret check |
| Simulator (`RUN_SIMULATOR=true`) | **Live & Verified** | Redis lease lock (`1.8s` TTL), `< 3s` failover (`2,526 ms` measured), consistent striker/non-striker/bowler |
| Over predictions & leaderboard | **Live & Verified** | DB-locked to next unstarted over, `UNIQUE(user, match, innings, over)`, idempotent `10`/`3`/`0` scoring |
| Fan chat | **Live & Verified** | `5 msg / 10s` Redis limit (`429`), blocklist + Gemini moderation (`timeoutMs: 3000`, `422`, `fallbackUsed: false`) |
| Commentary | **Live & Verified** | Async per-ball only; 0 LLM calls with 0 subscribers (unit-tested); template fallback |
| Ask the Match | **Live & Verified** | Code computes facts; LLM phrases only; numeric check, unsupported & prompt-injection refusal |
| AI Innings Summary (3 highlights) | **Live & Verified** | Fact-checked against computed innings facts with deterministic fallback |
| Closed-app Wicket Web Push (VAPID) | **Live & Verified** | Real `web-push` dispatch + ON/OFF toggle (`POST`/`DELETE /push/subscribe`) |
| PWA & Offline Scorecard | **Live & Verified (phone)** | Service worker + `localStorage` cache verified in Airplane Mode on Android |
| Voice "Ask the Match" | **Implemented** | Web Speech API with graceful text fallback |

## API Contract

- `GET /api/health` → `{"status":"ok"}`
- `GET /api/time` → `{"serverTime": <ms>, "dbTime": <ms>}` *(calibration helper; `/api/health` unchanged)*
- `POST /api/auth/signup` `{email,password,name}` → `{token,user}` (always role `fan`)
- `POST /api/auth/login` `{email,password}` → `{token,user}` (Bearer auth, rate limited)
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{"balls":[...]}`
- `WS /ws?matchId=<id>&since=<seq>` (events with `"type":"ball"` and increasing integer `"seq"`)
- `POST /api/matches/:id/predictions` `{innings,over,bucket}` (`"0-5" | "6-10" | "11+"`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{text}` (`429` rate limit, `422` moderation)
- `POST /api/matches/:id/ask` `{question}` → `{"answer":"..."}`
- `POST /api/matches/:id/simulate` (admin only)

## Local Setup

1. Copy `.env.example` to `.env` and fill in values (never commit `.env`).
2. Start Postgres & Redis:
   ```bash
   docker compose up -d postgres redis
   ```
3. Install, build & run tests:
   ```bash
   npm install
   npm run build
   npm test
   ```
4. Start services (separate terminals):
   ```bash
   PORT=4001 INSTANCE_ID=server-1 npm start --workspace=apps/server
   PORT=4002 INSTANCE_ID=server-2 npm start --workspace=apps/server
   npm start --workspace=apps/simulator
   npm run dev --workspace=apps/web
   ```

## Test Results (All Real Runs, Including Failures)

### Unit, Contract, E2E & Failover
- **Commentary quota & daily cap (Redis, midnight PT reset):**
  - Minute cap: `COMMENTARY_MAX_PER_MIN=8` (`4/min` max for normal balls, prioritizing **wickets & boundaries**).
  - Daily cap: `COMMENTARY_MAX_PER_DAY=300` stored atomically in Redis (`commentary:daily:<YYYY-MM-DD>`, `America/Los_Angeles`, 48h TTL) — well below the typical ~1,500 RPD free-tier cap (check your live project limit at https://aistudio.google.com/rate-limit) so **moderation & Ask** keep quota.
  - `429` backoff: `60 s` cooldown on `HTTP 429`, single attempt, zero retry storms.
  - **When Gemini quota runs out:** AI features cleanly fall back to the **deterministic blocklist** (moderation), **templates** (commentary), and **fact-based deterministic answers** (Ask & Innings Summary) — live balls are never delayed.
  - **50-client connect time:** **`789 ms`** (`50/50` clients receiving balls, `0` closes).
  - **Measured live AI commentary share right after rollout (`65 s` window, `26` balls):** **`0 / 26` (`0.0%`) LLM, `26 / 26` (`100%`) template** — Gemini free-tier daily quota had been exhausted by the earlier unthrottled `24/min` loop. Both moderation (`92 ms` → `fallback_approved`, `fallbackUsed: true`) and Ask (`502 ms` → deterministic `facts` answer) degraded gracefully with zero errors.
- **GitHub Actions CI/CD:** Run `52099547804` — all 3 jobs passed (`Build & Unit Tests`, `Contract, Load & Playwright E2E`, `Deploy`).
- **Live contract tests on Aiven + Render (`scripts/contract-test.mjs`, incl. admin login + simulate):** **ALL PASSED**.
- **Live 30s offline `wss://` reconnect on Aiven + Render (`scripts/verify-specifics.mjs`):** **PASSED** — received `12` balls (`27..38`), `0` missed, `0` duplicates; Ask matched scorecard (`32/1`, `4.0` ov); unsupported & prompt-injection refused; VAPID key active.
- **Playwright E2E (`npx playwright test`):** **2/2 passed in `6.3s`**.
- **Simulator failover (local Postgres timestamps):** killed active simulator at `seq=837`; standby acquired lock and resumed at `seq=838` with **`2,526 ms`** inter-ball gap (under `3 s`).
- **Live Gemini AI moderation (`timeoutMs: 3000`, `maxAttempts: 1`, `gemini-3.5-flash-lite`):**
  - Clean message: `201`, `fallbackUsed: false`, `approved`, LLM `858 ms` (wall `1,085 ms`)
  - 3 non-blocklisted abusive messages: all **`422`**, **`fallbackUsed: false`**, `blocked`, LLM `672 / 1,050 / 800 ms`
  - `POST /ask`: `200`, `llm_verified`, wall `1,397 ms`
  - `GET /summary` (3 highlights): `200`, `llm_verified`, wall `807 ms`

### Live 5-Minute 50-Client `wss://` Load Tests (`scripts/live-5min-load-test.mjs`)

Clock calibration uses `25` samples/server against `GET /api/time` (`SELECT clock_timestamp()` in Postgres, which stamps `emittedAt`), keeping the `5` lowest-RTT samples (uncertainty = half min RTT).

| Run | DB / Topology | Result | Checked Seqs (Deliveries) | Missed / Dup | `> 1000 ms` | Corrected p50 / p95 / p99 / max | Notes |
|---|---|---|---|---|---|---|---|
| **Render PG #1** | Render PG, 25/25 split | PASS | `113` (`1170..1282`, `5,650`) | `0 / 0` | **`0`** | `82 / 177 / 182 / 647 ms` | `DB→Pub` p50 `8ms`, `Redis` p50 `1ms`, `WsSend` p50 `0ms` |
| **Render PG #2a** | Render PG, 25/25 split | **FAIL** | — | — | — | — | `fetch failed (read ECONNRESET)` during initial clock calibration |
| **Render PG #2b** | Render PG, 25/25 split | PASS | `123` (`1312..1434`, `6,150`) | `0 / 0` | `24` (all `seq=1312`) | `80 / 176 / 275 / 3434 ms` | All 24 were `startSeq+1` DB replay during TLS handshake; **live balls: `0` > `1s`** |
| **Render PG #3** | Render PG, 25/25 split | PASS | `123` (`1446..1568`, `6,150`) | `0 / 0` | `8` (all `seq=1446`) | `78 / 149 / 179 / 3332 ms` | All 8 were `startSeq+1` DB replay during TLS handshake; **live balls: `0` > `1s`** |
| **Aiven PG #1** | Aiven PG, 25/25 split | **Partial (rollover bug)** | `121` (`237..357`, `3,025`) | **`3,025`** / `0` | `8` (all `seq=237`) | `398 / 487 / 739 / 1326 ms` | `server-1` held stale in-memory `lastSeenSeq` from old Render DB during cutover (`25/25` on `server-2` received 100%); **largest ball gap: `2,515 ms`** |
| **Aiven PG #2** | Aiven PG, `50/50` on `server-1` | **Partial (rollover drain)** | `122` (`375..496`, `4,758`) | **`1,342`** / `0` | `33` (all `seq=375`) | `375 / 462 / 569 / 1823 ms` | Exact `39/50` clients received 100%; `11/50` failed hydration (`FATAL 53300` before `PG_POOL_MAX=8` fix). Largest ball gap: `2,513 ms` |
| **Aiven PG #3 (settled, pre-fix)** | Aiven PG, `50/50` on `server-1` | **FAIL (root cause found)** | `121` (`575..695`, `4,598`) | **`1,452`** / `0` | `4` (all `seq=575`) | `373 / 455 / 461 / 1043 ms` | `12/50` failed WS hydration with Postgres `FATAL 53300: too many clients already / remaining connection slots reserved` (`pool max: 20` × 2 servers > Aiven free ~20 conn limit). Largest ball gap: `2,986 ms` |
| **Aiven PG #4 (post-fix `ee85092`)** | Aiven PG, `50/50` on `server-1` | **PASS** | `121` (`885..1005`, **`6,050`**) | **`0 / 0`** | **`0`** | **`377 / 458 / 465 / 943 ms`** | Fixed by capping `PG_POOL_MAX=8` + `15s` pool wait. **50/50 clients received 100%**. `DB→Pub` p50 `301ms`, `Redis` p50 `1ms`, `WsSend` p50 `0ms`, `Net` p50 `75ms`. **Largest ball gap: `2,516 ms`** |

## Known Limitations

- **Aiven cross-region write latency:** `DB → RedisPublish` is `~301–324 ms` p50 (vs `~7–8 ms` on Render's co-located Postgres), keeping live delivery comfortably under `1 s` (`p50 377 ms`, `p95 458 ms`, `max 943 ms`).
- **Aiven free connection limit:** ~20 total connections; mitigated by capping `PG_POOL_MAX=8` per server instance (default in `apps/server/src/db/pool.ts`).
- **Gemini free-tier RPM on commentary:** At 1 ball / `2.5 s` (`24` balls/min), Gemini free tier can return `HTTP 429`; commentary safely falls back to deterministic templates without delaying any ball.
- **Render free tier:** Web services sleep after 15 minutes idle (mitigated by keeping only `server-1` active with an external 5-minute uptime ping on `/api/health`).
- **Storage growth:** Measured `~278.8 KB / 1,000 balls` (`~329 MB` projected by 31 Jan 2027, well under Aiven's `1 GB` limit).

## AI Usage Log

- **What AI wrote/automated:** Monorepo scaffold, `packages/shared` scoring/facts/schemas, `apps/server` API/WS hub/RBAC/moderation/push/embedded simulator, `apps/simulator`, `apps/web` Next.js UI/PWA/offline cache, `render.yaml`, `apps/web/vercel.json`, `.github/workflows/ci.yml`, `ARCHITECTURE.md`, `README.md`, and unit/contract/load/E2E test scripts; ran automated tests, browser checks for Render/Vercel config, and empirical root-cause debugging.
- **What the author (Aman) did:** Defined requirements and priorities, approved the architecture/schema, created and connected GitHub, Render, Vercel, and Aiven accounts, supplied API keys/secrets directly into `.env`/Render (outside Git), verified real-device behavior on an Android phone (live streaming, Airplane Mode offline cache, innings dividers, predictions, and Wicket Alerts), and caught real UX issues (signup validation error clarity, Wicket Alerts ON/OFF toggle, batter/bowler consistency, and innings transition separators).
