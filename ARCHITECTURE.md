# Krikbuzz Live — Architecture

## 1. System Diagram

```mermaid
flowchart LR
  User["Browser / Mobile PWA<br/>(apps/web on Vercel)"] <-->|HTTPS REST + wss://| S1["krikbuzz-server-1<br/>(Express 5 + ws + RUN_SIMULATOR)"]
  User <-.->|Failover wss://| S2["krikbuzz-server-2<br/>(Standby / Load-test instance)"]
  S1 <-->|Source of truth + advisory locks| PG[("PostgreSQL<br/>(Aiven Free / Singapore)")]
  S2 <-->|Gap refill + queries| PG
  S1 <-->|pub/sub + sim lock + rate limits| R[("Redis / Valkey<br/>(Render Free / Singapore)")]
  S2 <-->|pub/sub + rate limits| R
  S1 -->|Optional async commentary / Ask / moderation| LLM["LLMProvider<br/>(Gemini 3.5 Flash-Lite / fallback)"]
  S1 -->|VAPID Web Push on wickets| Push["Browser Push Service"]
```

## 2. Data Model

All state is stored in PostgreSQL with strict constraints:

| Table | Key Constraints & Purpose |
|---|---|
| `users` | `email UNIQUE`, `password_hash` (`scrypt` salt:hash), `role CHECK (role IN ('fan', 'admin'))` |
| `matches` | `id TEXT PRIMARY KEY` (e.g. `'demo'`), team metadata, status |
| `balls` | `UNIQUE (match_id, seq)`, `seq > 0`, `innings > 0`, `over_number >= 0`, `is_legal` (`false` for `wide`/`no_ball`), `published_at` stamped by Postgres `now()`. Indexed on `(match_id, innings, over_number)`. |
| `predictions` | `UNIQUE (user_id, match_id, innings, over_number)`, `bucket IN ('0-5', '6-10', '11+')`, `points` (`10`/`3`/`0`), `scored_at` (`NULL` until idempotently scored on over completion). |
| `chat_messages` | Persisted approved messages with `moderation_status` (`approved` / `fallback_approved`). |
| `push_subscriptions` | `endpoint UNIQUE`, `p256dh`, `auth` for closed-app VAPID Web Push wicket notifications (auto-pruned on `404`/`410`). |

## 3. Core Reliability & Design Trade-offs

- **Postgres as source of truth (persist-before-publish):** Every delivery is committed in a transaction guarded by `pg_advisory_xact_lock(hashtext(match_id))` and `UNIQUE (match_id, seq)` *before* publishing to Redis.
- **Single pure scoring function (`packages/shared/src/scoring.ts`):** `deriveMatchState(balls)` computes runs, wickets, legal balls, overs (`3.4`), run rate, extras, boundaries, and `nextUnstartedOver` identically on both server and web client.
- **Embedded Redis-locked simulator (`RUN_SIMULATOR=true`):** Runs inside the server process to fit free hosting without an extra worker service. Lease key `sim:lock:<matchId>` (`TTL 1800 ms`, renew `500 ms`, poll `250 ms`) with Lua check-and-expire/delete guarantees only one publisher and `< 3 s` failover. Measured failover gap: **`2,526 ms`** (`seq 837 -> 838`).
- **Consistent crease state:** Striker, non-striker, and per-over bowler are derived deterministically from Postgres balls in the current innings so simulator failover never resets or randomizes players.
- **Lossless WebSocket reconnect & gap refill:**
  1. On `WS /ws?matchId=<id>&since=<seq>`, the server registers the socket in **`buffering` mode first**.
  2. Queries Postgres for all balls with `seq > since` ordered ASC and sends them, recording `lastSentBallSeq`.
  3. Flushes buffered live Redis pub/sub events with `seq > lastSentBallSeq` (zero duplicates, zero gaps), then switches to `live` mode.
  4. On Redis pub/sub sequence gaps (`incoming > lastSeen + 1`), server instances perform a single-flight Postgres range refill `(lastSeen, incoming)`.
  5. Client reconnects with exponential backoff + full jitter and refetches `GET /api/matches/:id/balls?since=<lastSeq>` on gaps.
- **Socket hygiene:** Ping/pong heartbeat every `15 s` (`ws.terminate()` on missed pong) and slow-socket eviction when `ws.bufferedAmount > 256 KB`.
- **Single-claim async side effects:** Commentary (`commentary:claim:<matchId>:<seq>`) and wicket Web Push (`push:claim:<matchId>:<seq>`) use Redis `SET NX EX 60` so only one instance executes them per ball, never delaying `{type:"ball"}` delivery.

## 4. Grounded AI Pipeline

All LLM calls run behind `LLMProvider` (`apps/server/src/llm/provider.ts`) with timeouts, retries, and deterministic fallbacks:

- **Commentary:** Generated asynchronously *only from that single ball's fields*. Zero LLM calls when `subscriberCount === 0` (verified by unit test; emits deterministic template instead).
- **Chat moderation:** Deterministic blocklist runs first; LLM moderation uses a `3000 ms` timeout and `1` attempt, blocking abusive non-blocklisted messages (`422`, `fallbackUsed: false`) and falling back cleanly (`fallback_approved`) if the LLM times out/fails.
- **Ask the Match & Innings Summary:** Server computes structured numeric facts from Postgres. The LLM only selects a Zod-whitelisted intent or phrases computed facts. Prompt-injection attempts are rejected, user input is delimited, and every number in the LLM response is verified against the allowed facts set (falling back to deterministic factual templates on mismatch).

## 5. Storage Projection (to 31 Jan 2027)

Measured directly from PostgreSQL on `3,409` real balls:
- `pg_total_relation_size('balls')`: `950,272` bytes (`0.91 MB`) including indexes.
- **Per 1,000 balls:** **`~278.8 KB` (`0.272 MB`)**.
- At 1 ball / `2.5 s` (`34,560` balls/day) over `35` days (`27 Dec 2026 -> 31 Jan 2027`): `~1,209,600` balls ≈ **`~329 MB`** (`~32%` of a `1 GB` Aiven free Postgres disk, leaving `~695 MB` margin).

## 6. What Breaks First at 100,000 Fans

1. **Single-node WebSocket memory & JSON serialization:** One Node process saturates around 10–50k idle sockets and repeated serialization burns CPU. *Fix:* serialize once per ball, scale WS gateways horizontally behind L4/L7 LB, or move to `uWebSockets.js` / edge fan-out.
2. **Postgres reconnect storms:** After a wicket or deploy, 100k clients hitting `GET /balls?since=...` overwhelm DB connections. *Fix:* Redis ring-buffer cache for recent balls, short-TTL CDN caching, PgBouncer, and jittered reconnects.
3. **Redis pub/sub single-thread fan-out:** One channel fanning out to dozens of gateway instances bottlenecks. *Fix:* shard with Redis Streams, NATS, or Kafka.
4. **LLM latency & cost spikes on wickets:** Concurrent Ask requests during big moments. *Fix:* cache Ask responses by `(matchId, intent, lastSeq)`, rate-limit Ask per IP/user, and keep commentary `O(1)` per ball (already done).
