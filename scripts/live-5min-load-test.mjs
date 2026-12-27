import WebSocket from "ws";

const INSTANCES = (
  process.env.WS_INSTANCES ??
  "wss://krikbuzz-server-1.onrender.com,wss://krikbuzz-server-2.onrender.com"
).split(",");
const API_URL = process.env.API_URL ?? "https://krikbuzz-server-1.onrender.com";
const MATCH_ID = process.env.MATCH_ID ?? "demo";
const CLIENT_COUNT = Number.parseInt(process.env.CLIENT_COUNT ?? "50", 10);
const DURATION_MS = Number.parseInt(process.env.DURATION_MS ?? "305000", 10);

async function measureClockOffsetMs() {
  // Warm up + take 10 RTT samples against server Date header (second granularity)
  // Average midpoint difference across samples cancels out sub-second quantization.
  const offsets = [];
  for (let i = 0; i < 10; i++) {
    const t0 = Date.now();
    const res = await fetch(`${API_URL}/api/health`);
    const t1 = Date.now();
    const dateHdr = res.headers.get("date");
    if (dateHdr) {
      const serverSecMs = Date.parse(dateHdr);
      // Server Date header truncates to whole second; add 500ms expected center.
      const rttMidLocal = (t0 + t1) / 2;
      offsets.push(rttMidLocal - (serverSecMs + 500));
    }
    await new Promise((r) => setTimeout(r, 170));
  }
  offsets.sort((a, b) => a - b);
  return Math.round(offsets[Math.floor(offsets.length / 2)] ?? 0);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx]);
}

async function main() {
  const clockOffsetMs = await measureClockOffsetMs();
  console.log(`Estimated clock offset (local - serverUtc): ${clockOffsetMs} ms`);

  const ballsRes = await fetch(`${API_URL}/api/matches/${MATCH_ID}/balls?since=0`).then((r) => r.json());
  const startSeq = ballsRes.balls.length > 0 ? ballsRes.balls[ballsRes.balls.length - 1].seq : 0;
  console.log(
    `Connecting ${CLIENT_COUNT} wss:// clients across ${INSTANCES.join(", ")} (since=${startSeq}) for ${Math.round(DURATION_MS / 1000)}s...`,
  );

  const perInstanceCount = Object.fromEntries(INSTANCES.map((u) => [u, 0]));
  const receivedByClient = Array.from({ length: CLIENT_COUNT }, () => new Set());
  const duplicatesByClient = Array.from({ length: CLIENT_COUNT }, () => 0);
  const allSeqs = new Set();
  const rawLatencies = [];
  const correctedLatencies = [];
  const clients = [];

  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, i) => {
      const wsBase = INSTANCES[i % INSTANCES.length];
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
              rawLatencies.push(receivedLocal - emittedUtc);
              correctedLatencies.push(Math.max(0, receivedLocal - clockOffsetMs - emittedUtc));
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
  // Exclude the very last in-flight seq at disconnect boundary
  const checkedSeqs = sortedSeqs.length > 2 ? sortedSeqs.slice(0, -1) : sortedSeqs;

  let missedBalls = 0;
  let duplicateBalls = 0;
  for (let i = 0; i < CLIENT_COUNT; i++) {
    duplicateBalls += duplicatesByClient[i];
    for (const seq of checkedSeqs) {
      if (!receivedByClient[i].has(seq)) missedBalls++;
    }
  }

  rawLatencies.sort((a, b) => a - b);
  correctedLatencies.sort((a, b) => a - b);

  console.log("\n=== 5-MINUTE LIVE RENDER 50-CLIENT WSS LOAD TEST ===");
  console.log(`Duration:        ${actualDurationSec} s`);
  console.log(`Instances:       ${JSON.stringify(perInstanceCount)}`);
  console.log(`Seqs checked:    ${checkedSeqs.length} (${checkedSeqs[0]}..${checkedSeqs[checkedSeqs.length - 1]})`);
  console.log(`Total deliveries:${correctedLatencies.length}`);
  console.log(`Missed balls:    ${missedBalls}`);
  console.log(`Duplicate balls: ${duplicateBalls}`);
  console.log(`Clock offset:    ${clockOffsetMs} ms (local - serverUtc)`);
  console.log(`Raw p50/p95/max: ${percentile(rawLatencies, 50)} / ${percentile(rawLatencies, 95)} / ${Math.round(rawLatencies[rawLatencies.length - 1] ?? 0)} ms`);
  console.log(`Corrected p50:   ${percentile(correctedLatencies, 50)} ms`);
  console.log(`Corrected p95:   ${percentile(correctedLatencies, 95)} ms`);
  console.log(`Corrected p99:   ${percentile(correctedLatencies, 99)} ms`);
  console.log(`Corrected max:   ${Math.round(correctedLatencies[correctedLatencies.length - 1] ?? 0)} ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
