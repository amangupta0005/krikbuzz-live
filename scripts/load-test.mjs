import WebSocket from "ws";

const INSTANCES = (process.env.WS_INSTANCES ?? "ws://localhost:4001,ws://localhost:4002").split(",");
const API_URL = process.env.API_URL ?? "http://localhost:4001";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@krikbuzz.live";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "AdminChangeMe123!";
const CLIENT_COUNT = Number.parseInt(process.env.CLIENT_COUNT ?? "50", 10);
const BALL_COUNT = Number.parseInt(process.env.BALL_COUNT ?? "10", 10);
const MATCH_ID = process.env.MATCH_ID ?? "demo";

async function loginAdmin() {
  const res = await fetch(`${API_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  if (!res.ok) throw new Error(`Admin login failed: ${res.status}`);
  const data = await res.json();
  return data.token;
}

async function getCurrentLastSeq() {
  const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/balls?since=0`);
  if (!res.ok) throw new Error(`Fetch balls failed: ${res.status}`);
  const data = await res.json();
  return data.balls.length > 0 ? data.balls[data.balls.length - 1].seq : 0;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function main() {
  const token = await loginAdmin();
  const startSeq = await getCurrentLastSeq();
  const expectedSeqs = new Set();
  const sentAtBySeq = new Map();

  console.log(`Connecting ${CLIENT_COUNT} WS clients across ${INSTANCES.join(", ")} (since=${startSeq})...`);

  const clients = [];
  const receivedByClient = Array.from({ length: CLIENT_COUNT }, () => new Set());
  const latencies = [];

  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, i) => {
      const wsBase = INSTANCES[i % INSTANCES.length];
      const url = `${wsBase}/ws?matchId=${MATCH_ID}&since=${startSeq}`;
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        clients.push(ws);
        ws.on("open", () => resolve());
        ws.on("error", reject);
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === "ball" && msg.seq > startSeq) {
            const receivedAt = Date.now();
            receivedByClient[i].add(msg.seq);
            const sentAt = sentAtBySeq.get(msg.seq) ?? Date.parse(msg.emittedAt);
            if (Number.isFinite(sentAt)) {
              latencies.push(Math.max(0, receivedAt - sentAt));
            }
          }
        });
      });
    }),
  );

  console.log(`All ${CLIENT_COUNT} clients connected. Simulating ${BALL_COUNT} balls...`);

  for (let b = 0; b < BALL_COUNT; b++) {
    const t0 = Date.now();
    const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/simulate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ count: 1 }),
    });
    if (!res.ok) throw new Error(`Simulate failed: ${res.status}`);
    const data = await res.json();
    const seq = data.balls[0].seq;
    expectedSeqs.add(seq);
    sentAtBySeq.set(seq, t0);
    await new Promise((r) => setTimeout(r, 300));
  }

  // Allow delivery settle window
  await new Promise((r) => setTimeout(r, 1500));

  let missedBalls = 0;
  for (let i = 0; i < CLIENT_COUNT; i++) {
    for (const seq of expectedSeqs) {
      if (!receivedByClient[i].has(seq)) missedBalls++;
    }
  }

  for (const ws of clients) ws.close();

  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const max = latencies.length > 0 ? latencies[latencies.length - 1] : 0;

  console.log("\n=== LOAD TEST REPORT ===");
  console.log(`Clients:      ${CLIENT_COUNT} across ${INSTANCES.length} instances`);
  console.log(`Balls sent:   ${BALL_COUNT} (${CLIENT_COUNT * BALL_COUNT} expected deliveries)`);
  console.log(`Delivered:    ${latencies.length}`);
  console.log(`Missed balls: ${missedBalls}`);
  console.log(`Latency p50:  ${p50} ms`);
  console.log(`Latency p95:  ${p95} ms`);
  console.log(`Latency max:  ${max} ms`);

  if (missedBalls > 0 || p95 > 1000) {
    console.error("LOAD TEST FAILED (missedBalls > 0 or p95 > 1000ms)");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
