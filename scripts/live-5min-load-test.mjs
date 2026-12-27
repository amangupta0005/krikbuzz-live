import WebSocket from "ws";

const HTTP_INSTANCES = (
  process.env.HTTP_INSTANCES ??
  "https://krikbuzz-server-1.onrender.com,https://krikbuzz-server-2.onrender.com"
).split(",");
const WS_INSTANCES = (
  process.env.WS_INSTANCES ??
  "wss://krikbuzz-server-1.onrender.com,wss://krikbuzz-server-2.onrender.com"
).split(",");
const MATCH_ID = process.env.MATCH_ID ?? "demo";
const CLIENT_COUNT = Number.parseInt(process.env.CLIENT_COUNT ?? "50", 10);
const DURATION_MS = Number.parseInt(process.env.DURATION_MS ?? "305000", 10);
const SAMPLES_PER_SERVER = Number.parseInt(process.env.CLOCK_SAMPLES ?? "25", 10);

async function calibrateServerClock(baseUrl) {
  // Warm up connection once so TLS handshake & DB pool don't skew RTT
  await fetch(`${baseUrl}/api/time`).catch(() => undefined);

  const samples = [];
  for (let i = 0; i < SAMPLES_PER_SERVER; i++) {
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/time`);
    const t1 = Date.now();
    const { serverTime, dbTime } = await res.json();
    const rtt = t1 - t0;
    const midpoint = (t0 + t1) / 2;
    const clockTime = Number.isFinite(dbTime) ? dbTime : serverTime;
    const offset = midpoint - clockTime; // local - postgresUtc (exact clock that stamps emittedAt)
    const nodeVsDbMs = serverTime - clockTime;
    samples.push({ rtt, offset, nodeVsDbMs, hasDbTime: Number.isFinite(dbTime) });
    await new Promise((r) => setTimeout(r, 80));
  }

  samples.sort((a, b) => a.rtt - b.rtt);
  const best = samples.slice(0, 5);
  const avgOffset = best.reduce((acc, s) => acc + s.offset, 0) / best.length;
  const avgNodeVsDb = best.reduce((acc, s) => acc + s.nodeVsDbMs, 0) / best.length;
  const minRtt = best[0].rtt;
  const maxBestRtt = best[best.length - 1].rtt;
  const uncertaintyMs = Math.round(minRtt / 2);

  return {
    baseUrl,
    samples: samples.length,
    bestCount: best.length,
    minRttMs: minRtt,
    maxBestRttMs: maxBestRtt,
    offsetMs: Math.round(avgOffset),
    nodeVsDbMs: Math.round(avgNodeVsDb),
    hasDbTime: best.every((s) => s.hasDbTime),
    uncertaintyMs,
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx]);
}

async function main() {
  console.log(`Calibrating clocks (${SAMPLES_PER_SERVER} samples/server, keeping 5 lowest RTT)...`);
  const calibrations = [];
  for (const httpUrl of HTTP_INSTANCES) {
    const cal = await calibrateServerClock(httpUrl);
    calibrations.push(cal);
    console.log(
      `  ${cal.baseUrl}: dbOffset=${cal.offsetMs} ms (±${cal.uncertaintyMs} ms = half min RTT ${cal.minRttMs} ms), best RTT=${cal.minRttMs}..${cal.maxBestRttMs} ms, node-vs-db=${cal.nodeVsDbMs} ms (hasDbTime=${cal.hasDbTime})`,
    );
  }

  const offsetByWsIndex = HTTP_INSTANCES.map((_, idx) => calibrations[idx].offsetMs);
  const serverSpreadMs =
    calibrations.length > 1
      ? Math.abs(calibrations[0].offsetMs - calibrations[1].offsetMs)
      : 0;
  console.log(`Inter-server clock offset spread: ${serverSpreadMs} ms`);
  console.log(
    "Ball timestamp source: PostgreSQL now() via INSERT ... RETURNING published_at (emittedAt).",
  );

  const apiUrl = HTTP_INSTANCES[0];
  const ballsRes = await fetch(`${apiUrl}/api/matches/${MATCH_ID}/balls?since=0`).then((r) =>
    r.json(),
  );
  const startSeq = ballsRes.balls.length > 0 ? ballsRes.balls[ballsRes.balls.length - 1].seq : 0;
  console.log(
    `\nConnecting ${CLIENT_COUNT} wss:// clients across ${WS_INSTANCES.join(", ")} (since=${startSeq}) for ${Math.round(DURATION_MS / 1000)}s...`,
  );

  const perInstanceCount = Object.fromEntries(WS_INSTANCES.map((u) => [u, 0]));
  const receivedByClient = Array.from({ length: CLIENT_COUNT }, () => new Set());
  const duplicatesByClient = Array.from({ length: CLIENT_COUNT }, () => 0);
  const deliveries = []; // { seq, rawMs, correctedMs, emittedUtc, ... }
  const emittedBySeq = new Map();
  const allSeqs = new Set();
  const clients = [];

  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, i) => {
      const idx = i % WS_INSTANCES.length;
      const wsBase = WS_INSTANCES[idx];
      const clientOffsetMs = offsetByWsIndex[idx];
      perInstanceCount[wsBase]++;

      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/ws?matchId=${MATCH_ID}&since=${startSeq}`);
        clients.push(ws);
        ws.on("open", () => resolve());
        ws.on("error", reject);
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === "ball" && msg.seq > startSeq) {
            const receivedLocal = Date.now();
            if (receivedByClient[i].has(msg.seq)) {
              duplicatesByClient[i]++;
              return;
            }
            receivedByClient[i].add(msg.seq);
            allSeqs.add(msg.seq);
            const emittedUtc = Date.parse(msg.emittedAt);
            if (Number.isFinite(emittedUtc)) {
              if (!emittedBySeq.has(msg.seq)) emittedBySeq.set(msg.seq, emittedUtc);
              const rawMs = receivedLocal - emittedUtc;
              const correctedMs = Math.max(0, rawMs - clientOffsetMs);
              const t = msg.timings ?? {};
              const dbToPubMs =
                typeof t.redisPublishAt === "number" ? t.redisPublishAt - emittedUtc : null;
              const pubSubMs =
                typeof t.redisReceiveAt === "number" && typeof t.redisPublishAt === "number"
                  ? t.redisReceiveAt - t.redisPublishAt
                  : null;
              const recvToSendMs =
                typeof t.wsSendAt === "number" && typeof t.redisReceiveAt === "number"
                  ? t.wsSendAt - t.redisReceiveAt
                  : null;
              const netMs =
                typeof t.wsSendAt === "number"
                  ? receivedLocal - clientOffsetMs - t.wsSendAt
                  : null;
              deliveries.push({
                seq: msg.seq,
                server: idx === 0 ? "server-1" : "server-2",
                client: i,
                rawMs,
                correctedMs,
                dbToPubMs,
                pubSubMs,
                recvToSendMs,
                netMs,
              });
            }
          }
        });
      });
    }),
  );

  console.log(`All ${CLIENT_COUNT} clients connected. Split: ${JSON.stringify(perInstanceCount)}`);
  const startedAt = Date.now();
  await new Promise((r) => setTimeout(r, DURATION_MS));
  const actualDurationSec = Math.round((Date.now() - startedAt) / 1000);

  for (const ws of clients) ws.close();

  const sortedSeqs = [...allSeqs].sort((a, b) => a - b);
  const checkedSeqs = sortedSeqs.length > 2 ? sortedSeqs.slice(0, -1) : sortedSeqs;
  const checkedSet = new Set(checkedSeqs);

  let missedBalls = 0;
  let duplicateBalls = 0;
  for (let i = 0; i < CLIENT_COUNT; i++) {
    duplicateBalls += duplicatesByClient[i];
    for (const seq of checkedSeqs) {
      if (!receivedByClient[i].has(seq)) missedBalls++;
    }
  }

  const checkedDeliveries = deliveries.filter((d) => checkedSet.has(d.seq));
  const rawLatencies = checkedDeliveries.map((d) => d.rawMs).sort((a, b) => a - b);
  const correctedLatencies = checkedDeliveries.map((d) => d.correctedMs).sort((a, b) => a - b);
  const slowDeliveries = checkedDeliveries
    .filter((d) => d.correctedMs > 1000)
    .sort((a, b) => b.correctedMs - a.correctedMs);

  const stageStats = (key) => {
    const vals = checkedDeliveries
      .map((d) => d[key])
      .filter((v) => typeof v === "number")
      .sort((a, b) => a - b);
    if (vals.length === 0) return "n/a";
    return `p50=${percentile(vals, 50)}ms p95=${percentile(vals, 95)}ms max=${Math.round(vals[vals.length - 1])}ms`;
  };

  console.log("\n=== 5-MINUTE LIVE RENDER 50-CLIENT WSS LOAD TEST (MS CALIBRATED) ===");
  console.log(`Duration:           ${actualDurationSec} s`);
  console.log(`Instances:          ${JSON.stringify(perInstanceCount)}`);
  console.log(`All seqs seen:      ${sortedSeqs.length} (${sortedSeqs[0]}..${sortedSeqs[sortedSeqs.length - 1]}) -> ${deliveries.length} raw deliveries`);
  console.log(`Seqs checked:       ${checkedSeqs.length} (${checkedSeqs[0]}..${checkedSeqs[checkedSeqs.length - 1]}) -> ${checkedDeliveries.length} deliveries (1 boundary seq excluded)`);
  console.log(`Missed balls:       ${missedBalls}`);
  console.log(`Duplicate balls:    ${duplicateBalls}`);
  console.log(`Deliveries >1000ms: ${slowDeliveries.length}`);
  console.log(`Raw p50/p95/max:    ${percentile(rawLatencies, 50)} / ${percentile(rawLatencies, 95)} / ${Math.round(rawLatencies[rawLatencies.length - 1] ?? 0)} ms`);
  console.log(`Corrected p50:      ${percentile(correctedLatencies, 50)} ms`);
  console.log(`Corrected p95:      ${percentile(correctedLatencies, 95)} ms`);
  console.log(`Corrected p99:      ${percentile(correctedLatencies, 99)} ms`);
  console.log(`Corrected max:      ${Math.round(correctedLatencies[correctedLatencies.length - 1] ?? 0)} ms`);

  let largestGapMs = 0;
  let largestGapPair = "";
  for (let i = 1; i < checkedSeqs.length; i++) {
    const prevSeq = checkedSeqs[i - 1];
    const currSeq = checkedSeqs[i];
    const tPrev = emittedBySeq.get(prevSeq);
    const tCurr = emittedBySeq.get(currSeq);
    if (typeof tPrev === "number" && typeof tCurr === "number") {
      const gap = tCurr - tPrev;
      if (gap > largestGapMs) {
        largestGapMs = gap;
        largestGapPair = `${prevSeq}->${currSeq}`;
      }
    }
  }
  console.log(`Largest ball gap:   ${largestGapMs} ms (${largestGapPair})`);
  console.log("\n--- Stage Breakdown ---");
  console.log(`DB->RedisPublish:   ${stageStats("dbToPubMs")}`);
  console.log(`RedisPub->Receive:  ${stageStats("pubSubMs")}`);
  console.log(`Receive->WsSend:    ${stageStats("recvToSendMs")}`);
  console.log(`WsSend->ClientNet:  ${stageStats("netMs")}`);

  if (slowDeliveries.length > 0) {
    const slowSeqs = [...new Set(slowDeliveries.map((d) => d.seq))].sort((a, b) => a - b);
    const slowServers = [...new Set(slowDeliveries.map((d) => d.server))].sort();
    console.log(`\n--- Slow Deliveries (>1000ms): ${slowDeliveries.length} total, ${slowSeqs.length} unique seq(s) [${slowSeqs.join(",")}], servers [${slowServers.join(",")}] ---`);
    for (const d of slowDeliveries) {
      console.log(
        `  seq=${d.seq} server=${d.server} client=${d.client} total=${Math.round(d.correctedMs)}ms (dbToPub=${d.dbToPubMs} pubSub=${d.pubSubMs} recvToSend=${d.recvToSendMs} net=${Math.round(d.netMs ?? 0)})`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
