"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deriveMatchState,
  type BallEvent,
  type ChatEvent,
  type LeaderboardEntry,
  type PredictionBucket,
  type PublicUser,
  type WsServerEvent,
} from "@krikbuzz/shared";

const API_URLS = (
  process.env.NEXT_PUBLIC_API_URLS ??
  process.env.NEXT_PUBLIC_API_URL ??
  "http://localhost:4001"
)
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

const WS_URLS = (
  process.env.NEXT_PUBLIC_WS_URLS ??
  process.env.NEXT_PUBLIC_WS_URL ??
  "ws://localhost:4001"
)
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

function pickInitialServerIndex(): number {
  const count = Math.max(API_URLS.length, WS_URLS.length, 1);
  return Math.floor(Math.random() * count);
}

const DEFAULT_API_URL = API_URLS[0] ?? "http://localhost:4001";
const DEFAULT_WS_URL = WS_URLS[0] ?? "ws://localhost:4001";

type ConnState = "connecting" | "live" | "reconnecting" | "error";

interface ChatMsg {
  id: string;
  userName: string;
  text: string;
  createdAt: string;
}

function ballChipInfo(ball: BallEvent): { label: string; cls: string } {
  if (ball.isWicket) return { label: "W", cls: "chip wicket" };
  if (ball.extrasType === "wide") return { label: `${ball.extrasRuns}wd`, cls: "chip extra" };
  if (ball.extrasType === "no_ball") return { label: `${ball.runsBat + ball.extrasRuns}nb`, cls: "chip extra" };
  if (ball.runsBat === 6) return { label: "6", cls: "chip six" };
  if (ball.runsBat === 4) return { label: "4", cls: "chip four" };
  return { label: String(ball.runsBat + ball.extrasRuns), cls: "chip" };
}

function mergeBallsBySeq(existing: BallEvent[], incoming: BallEvent[]): BallEvent[] {
  const map = new Map<number, BallEvent>();
  for (const b of existing) map.set(b.seq, b);
  for (const b of incoming) {
    const prev = map.get(b.seq);
    map.set(b.seq, prev ? { ...prev, ...b, commentary: b.commentary ?? prev.commentary } : b);
  }
  return Array.from(map.values()).sort((a, b) => a.seq - b.seq);
}

export function MatchCentre({ matchId }: { matchId: string }) {
  const [balls, setBalls] = useState<BallEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connState, setConnState] = useState<ConnState>("connecting");
  const [announcement, setAnnouncement] = useState("");
  const [isOffline, setIsOffline] = useState(false);

  // Auth
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authName, setAuthName] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [showAuth, setShowAuth] = useState(false);

  // Predictions & leaderboard
  const [bucket, setBucket] = useState<PredictionBucket>("6-10");
  const [predStatus, setPredStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);

  // Chat
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatFeedback, setChatFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Ask the match (with optional voice)
  const [askInput, setAskInput] = useState("");
  const [askAnswer, setAskAnswer] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [listening, setListening] = useState(false);

  // Innings summary (Extra)
  const [summaryHighlights, setSummaryHighlights] = useState<string[] | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Wicket alerts status
  const [alertsStatus, setAlertsStatus] = useState<"idle" | "enabled" | "blocked" | "unsupported">("idle");
  const [alertsMsg, setAlertsMsg] = useState<string | null>(null);

  // Admin simulate
  const [simBusy, setSimBusy] = useState(false);
  const [simMsg, setSimMsg] = useState<string | null>(null);

  const lastSeqRef = useRef(0);
  const retryCountRef = useRef(0);
  const wsRef = useRef<WebSocket | null>(null);
  const refetchInFlightRef = useRef(false);
  const serverIndexRef = useRef<number>(pickInitialServerIndex());

  const getApiUrl = useCallback(
    () => API_URLS[serverIndexRef.current % API_URLS.length] ?? DEFAULT_API_URL,
    [],
  );
  const getWsUrl = useCallback(
    () => WS_URLS[serverIndexRef.current % WS_URLS.length] ?? DEFAULT_WS_URL,
    [],
  );

  const state = useMemo(() => deriveMatchState(balls), [balls]);
  const recentBalls = useMemo(() => [...balls].slice(-12), [balls]);
  const latestFeed = useMemo(() => [...balls].reverse().slice(0, 25), [balls]);

  // Register PWA service worker + load saved auth & offline scorecard
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }
    const savedToken = localStorage.getItem("krikbuzz_token");
    const savedUser = localStorage.getItem("krikbuzz_user");
    if (savedToken && savedUser) {
      try {
        setToken(savedToken);
        setUser(JSON.parse(savedUser) as PublicUser);
      } catch {
        localStorage.removeItem("krikbuzz_token");
        localStorage.removeItem("krikbuzz_user");
      }
    }

    const cachedBalls = localStorage.getItem(`krikbuzz_balls_${matchId}`);
    if (cachedBalls) {
      try {
        const parsed = JSON.parse(cachedBalls) as BallEvent[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          setBalls(parsed);
          lastSeqRef.current = parsed[parsed.length - 1]?.seq ?? 0;
        }
      } catch {
        // ignore invalid cache
      }
    }

    const savedAlertsPref = localStorage.getItem("krikbuzz_alerts_enabled");
    if (savedAlertsPref === "false") {
      setAlertsStatus("idle");
    } else if ("Notification" in window && Notification.permission === "granted") {
      setAlertsStatus("enabled");
    } else if ("Notification" in window && Notification.permission === "denied") {
      setAlertsStatus("blocked");
    }

    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    setIsOffline(!navigator.onLine);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [matchId]);

  // Persist scorecard cache for offline mode
  useEffect(() => {
    if (balls.length > 0) {
      try {
        localStorage.setItem(`krikbuzz_balls_${matchId}`, JSON.stringify(balls.slice(-120)));
      } catch {
        // storage quota full
      }
    }
  }, [balls, matchId]);

  const fetchGap = useCallback(
    async (sinceSeq: number) => {
      if (refetchInFlightRef.current) return;
      refetchInFlightRef.current = true;
      try {
        const res = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/balls?since=${sinceSeq}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { balls: BallEvent[] };
        if (data.balls.length > 0) {
          setBalls((prev) => mergeBallsBySeq(prev, data.balls));
          const maxSeq = data.balls[data.balls.length - 1]?.seq ?? sinceSeq;
          lastSeqRef.current = Math.max(lastSeqRef.current, maxSeq);
        }
        setLoadError(null);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : "Failed to load balls");
      } finally {
        refetchInFlightRef.current = false;
        setLoading(false);
      }
    },
    [matchId],
  );

  // Initial HTTP hydration (balls, leaderboard, chat)
  useEffect(() => {
    void fetchGap(0);
    fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/leaderboard`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { entries?: LeaderboardEntry[] } | null) => {
        if (d?.entries) setLeaderboard(d.entries);
      })
      .catch(() => undefined);

    fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/chat`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { messages?: ChatMsg[] } | null) => {
        if (d?.messages) setChat(d.messages);
      })
      .catch(() => undefined);
  }, [matchId, fetchGap]);

  // WebSocket with exponential backoff + jitter & gap refetch
  useEffect(() => {
    let closedByUnmount = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closedByUnmount) return;
      setConnState(retryCountRef.current === 0 ? "connecting" : "reconnecting");
      const url = `${getWsUrl()}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeqRef.current}`;
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        retryCountRef.current = 0;
        setConnState("live");
      };

      ws.onmessage = (ev) => {
        let msg: WsServerEvent;
        try {
          msg = JSON.parse(String(ev.data)) as WsServerEvent;
        } catch {
          return;
        }

        if (msg.type === "ball") {
          // Detect seq gap on client and refetch from REST API
          if (lastSeqRef.current > 0 && msg.seq > lastSeqRef.current + 1) {
            void fetchGap(lastSeqRef.current);
          }
          if (msg.seq > lastSeqRef.current) {
            lastSeqRef.current = msg.seq;
          }
          setBalls((prev) => mergeBallsBySeq(prev, [msg]));
          const desc = msg.isWicket
            ? `Wicket! ${msg.batter} out off ${msg.bowler}.`
            : `Over ${msg.over}.${msg.ballInOver}: ${msg.runsBat + msg.extrasRuns} runs.`;
          setAnnouncement(desc);

          // Optional browser wicket notification when permitted and toggled ON
          if (
            msg.isWicket &&
            typeof window !== "undefined" &&
            localStorage.getItem("krikbuzz_alerts_enabled") !== "false" &&
            "Notification" in window &&
            Notification.permission === "granted"
          ) {
            new Notification("WICKET! — Krikbuzz Live", {
              body: `${msg.batter} departs off ${msg.bowler}`,
            });
          }
        } else if (msg.type === "commentary") {
          setBalls((prev) =>
            prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.text } : b)),
          );
        } else if (msg.type === "chat") {
          const chatEvent = msg as ChatEvent;
          setChat((prev) => {
            if (prev.some((m) => m.id === chatEvent.id)) return prev;
            return [
              ...prev.slice(-49),
              {
                id: chatEvent.id,
                userName: chatEvent.userName,
                text: chatEvent.text,
                createdAt: chatEvent.createdAt,
              },
            ];
          });
        } else if (msg.type === "leaderboard") {
          setLeaderboard(msg.entries);
        }
      };

      ws.onerror = () => {
        setConnState("error");
      };

      ws.onclose = () => {
        if (closedByUnmount) return;
        setConnState("reconnecting");
        const attempt = retryCountRef.current;
        retryCountRef.current += 1;
        // Fail over to the next server instance when multiple URLs are configured
        if (WS_URLS.length > 1) {
          serverIndexRef.current = (serverIndexRef.current + 1) % WS_URLS.length;
        }
        const base = Math.min(1000 * 2 ** attempt, 15_000);
        const jitter = Math.floor(Math.random() * base * 0.5);
        reconnectTimer = setTimeout(connect, base + jitter);
      };
    };

    connect();

    return () => {
      closedByUnmount = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [matchId, fetchGap]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    const endpoint = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
    const body =
      authMode === "signup"
        ? { email: authEmail, password: authPassword, name: authName }
        : { email: authEmail, password: authPassword };

    try {
      const res = await fetch(`${getApiUrl()}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { token?: string; user?: PublicUser; error?: string };
      if (!res.ok || !data.token || !data.user) {
        setAuthError(data.error ?? "Authentication failed");
        return;
      }
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem("krikbuzz_token", data.token);
      localStorage.setItem("krikbuzz_user", JSON.stringify(data.user));
      setShowAuth(false);
      setAuthPassword("");
    } catch {
      setAuthError("Network error. Is the server running?");
    }
  }

  function handleLogout() {
    setToken(null);
    setUser(null);
    localStorage.removeItem("krikbuzz_token");
    localStorage.removeItem("krikbuzz_user");
  }

  async function handlePredict() {
    setPredStatus(null);
    if (!token) {
      setShowAuth(true);
      setPredStatus({ kind: "error", text: "Sign in to submit a prediction." });
      return;
    }

    try {
      const res = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/predictions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          innings: state.currentInnings,
          over: state.nextUnstartedOver,
          bucket,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setPredStatus({ kind: "error", text: data.error ?? `Failed (${res.status})` });
        return;
      }
      setPredStatus({
        kind: "ok",
        text: `Locked "${bucket}" for Innings ${state.currentInnings}, Over ${state.nextUnstartedOver}.`,
      });
    } catch {
      setPredStatus({ kind: "error", text: "Network error submitting prediction." });
    }
  }

  async function handleChatSend(e: React.FormEvent) {
    e.preventDefault();
    setChatFeedback(null);
    if (!token) {
      setShowAuth(true);
      return;
    }
    const text = chatInput.trim();
    if (!text) return;

    try {
      const res = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setChatFeedback({ kind: "error", text: data.error ?? `Error ${res.status}` });
        return;
      }
      setChatInput("");
    } catch {
      setChatFeedback({ kind: "error", text: "Network error sending message." });
    }
  }

  async function handleAsk(questionText?: string) {
    const q = (questionText ?? askInput).trim();
    if (!q) return;
    setAskBusy(true);
    setAskError(null);
    try {
      const res = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q }),
      });
      const data = (await res.json()) as { answer?: string; error?: string };
      if (!res.ok) {
        setAskError(data.error ?? "Failed to get answer");
        return;
      }
      setAskAnswer(data.answer ?? "");
    } catch {
      setAskError("Network error querying match facts.");
    } finally {
      setAskBusy(false);
    }
  }

  function handleVoiceAsk() {
    const SpeechRecognition =
      (window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike })
        .SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike })
        .webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setAskError("Voice input is not supported in this browser — type your question instead.");
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = "en-US";
    recognition.interimResults = false;
    setListening(true);
    setAskError(null);

    recognition.onresult = (event: SpeechRecognitionEventLike) => {
      const transcript = event.results?.[0]?.[0]?.transcript ?? "";
      setAskInput(transcript);
      setListening(false);
      if (transcript) void handleAsk(transcript);
    };
    recognition.onerror = () => {
      setListening(false);
      setAskError("Could not capture voice input. Try typing.");
    };
    recognition.onend = () => setListening(false);
    recognition.start();
  }

  async function handleSimulateBall() {
    if (!token || user?.role !== "admin") return;
    setSimBusy(true);
    setSimMsg(null);
    try {
      const res = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/simulate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ count: 1 }),
      });
      if (!res.ok) {
        const d = (await res.json()) as { error?: string };
        setSimMsg(d.error ?? `Failed (${res.status})`);
      } else {
        setSimMsg("Ball simulated!");
      }
    } catch {
      setSimMsg("Network error simulating ball.");
    } finally {
      setSimBusy(false);
    }
  }

  async function toggleWicketAlerts() {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setAlertsStatus("unsupported");
      setAlertsMsg("This browser does not support notifications.");
      return;
    }

    // Turn OFF when currently enabled
    if (alertsStatus === "enabled") {
      localStorage.setItem("krikbuzz_alerts_enabled", "false");
      if ("serviceWorker" in navigator) {
        try {
          const reg = await navigator.serviceWorker.ready;
          const sub = await reg.pushManager.getSubscription();
          if (sub) {
            await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/push/subscribe`, {
              method: "DELETE",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ endpoint: sub.endpoint }),
            }).catch(() => undefined);
            await sub.unsubscribe();
          }
        } catch {
          // Foreground notifications are still disabled via localStorage
        }
      }
      setAlertsStatus("idle");
      setAlertsMsg("Wicket alerts turned OFF.");
      return;
    }

    const perm = await Notification.requestPermission();
    if (perm === "denied") {
      setAlertsStatus("blocked");
      setAlertsMsg("Notifications are blocked in your browser settings. Allow them for localhost:3005.");
      return;
    }
    if (perm !== "granted") {
      setAlertsMsg("Notification permission dismissed.");
      return;
    }

    localStorage.setItem("krikbuzz_alerts_enabled", "true");
    setAlertsStatus("enabled");
    let pushSaved = false;

    // Register real Web Push subscription (VAPID) for closed-app notifications
    if ("serviceWorker" in navigator) {
      try {
        const keyRes = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/push/public-key`);
        const { publicKey } = (await keyRes.json()) as { publicKey?: string | null };
        if (publicKey) {
          const reg = await navigator.serviceWorker.ready;
          const padding = "=".repeat((4 - (publicKey.length % 4)) % 4);
          const base64 = (publicKey + padding).replace(/-/g, "+").replace(/_/g, "/");
          const raw = window.atob(base64);
          const applicationServerKey = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) applicationServerKey[i] = raw.charCodeAt(i);

          const sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey,
          });
          const subRes = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/push/subscribe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(sub.toJSON()),
          });
          pushSaved = subRes.ok;
        }
      } catch {
        // Fallback to foreground Notification API already handled on wicket event
      }
    }

    // Immediate test confirmation so user sees alerts working right away
    try {
      new Notification("Krikbuzz Live — Wicket Alerts ON", {
        body: "You will be notified whenever a wicket falls.",
      });
    } catch {
      // Service worker path handles display on mobile browsers
    }

    setAlertsMsg(
      pushSaved
        ? "Wicket alerts ON (foreground + closed-app Web Push subscribed). If no popup appeared, check your device Notification settings / Do Not Disturb."
        : "Wicket alerts ON (open-tab notifications active).",
    );
  }

  async function handleLoadSummary() {
    setSummaryBusy(true);
    setSummaryError(null);
    try {
      const res = await fetch(`${getApiUrl()}/api/matches/${encodeURIComponent(matchId)}/summary`);
      const data = (await res.json()) as {
        summary?: { highlights?: string[] };
        error?: string;
      };
      if (!res.ok || !data.summary?.highlights) {
        setSummaryError(data.error ?? "Could not load innings summary.");
        return;
      }
      setSummaryHighlights(data.summary.highlights);
    } catch {
      setSummaryError("Network error loading summary.");
    } finally {
      setSummaryBusy(false);
    }
  }

  return (
    <main className="container">
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>

      <header className="topbar">
        <div className="brand">
          <span
            className={`dot-live ${connState === "reconnecting" ? "reconnecting" : connState === "error" ? "error" : ""}`}
            aria-hidden="true"
          />
          <h1>Krikbuzz Live</h1>
          <span
            className={`badge ${connState === "live" ? "live" : connState === "reconnecting" ? "warn" : "danger"}`}
          >
            {connState === "live"
              ? "LIVE"
              : connState === "reconnecting"
                ? "RECONNECTING..."
                : connState === "connecting"
                  ? "CONNECTING..."
                  : "DISCONNECTED"}
          </span>
          {isOffline && <span className="badge warn">OFFLINE CACHE</span>}
        </div>

        <div className="row">
          <button
            type="button"
            className={alertsStatus === "enabled" ? "primary" : undefined}
            onClick={() => void toggleWicketAlerts()}
            aria-pressed={alertsStatus === "enabled"}
          >
            {alertsStatus === "enabled"
              ? "Wicket Alerts ON"
              : alertsStatus === "blocked"
                ? "Alerts Blocked"
                : "Wicket Alerts"}
          </button>
          {user ? (
            <>
              <span className="badge">
                {user.name} ({user.role})
              </span>
              {user.role === "admin" && (
                <button
                  type="button"
                  className="primary"
                  disabled={simBusy}
                  onClick={() => void handleSimulateBall()}
                >
                  {simBusy ? "Bowling..." : "Simulate Ball"}
                </button>
              )}
              <button type="button" onClick={handleLogout}>
                Sign out
              </button>
            </>
          ) : (
            <button type="button" className="primary" onClick={() => setShowAuth((v) => !v)}>
              Sign in / Sign up
            </button>
          )}
        </div>
      </header>

      {simMsg && <div className="banner ok">{simMsg}</div>}
      {alertsMsg && (
        <div className={`banner ${alertsStatus === "blocked" || alertsStatus === "unsupported" ? "error" : "ok"}`} role="status">
          {alertsMsg}
        </div>
      )}
      {connState === "reconnecting" && (
        <div className="banner warn" role="status">
          Connection lost — reconnecting with backoff and syncing missed balls…
        </div>
      )}
      {loadError && balls.length === 0 && (
        <div className="banner error" role="alert">
          Could not load live match data: {loadError}
        </div>
      )}

      {showAuth && !user && (
        <section className="card" style={{ marginBottom: 16 }} aria-label="Authentication">
          <h2>
            <span>{authMode === "signup" ? "Create Fan Account" : "Sign In"}</span>
            <button
              type="button"
              onClick={() => setAuthMode(authMode === "signup" ? "login" : "signup")}
            >
              Switch to {authMode === "signup" ? "Sign in" : "Sign up"}
            </button>
          </h2>
          {authError && <div className="banner error">{authError}</div>}
          <form className="row" onSubmit={handleAuthSubmit}>
            {authMode === "signup" && (
              <input
                type="text"
                placeholder="Name"
                aria-label="Name"
                required
                value={authName}
                onChange={(e) => setAuthName(e.target.value)}
              />
            )}
            <input
              type="email"
              placeholder="Email"
              aria-label="Email"
              required
              value={authEmail}
              onChange={(e) => setAuthEmail(e.target.value)}
            />
            <input
              type="password"
              placeholder="Password (min 8 chars)"
              aria-label="Password"
              required
              minLength={authMode === "signup" ? 8 : 1}
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
            />
            <button type="submit" className="primary">
              {authMode === "signup" ? "Create Account" : "Sign In"}
            </button>
          </form>
        </section>
      )}

      <section className="card scoreboard" aria-label="Live Scoreboard">
        <div>
          <div style={{ color: "var(--muted)", fontSize: "0.85rem", fontWeight: 600 }}>
            IND vs AUS · Innings {state.currentInnings} · Seq #{state.lastSeq}
          </div>
          <div className="score-big">
            {state.runs}/{state.wickets}
          </div>
          <div className="score-meta">
            <span>Overs: {state.overs}</span>
            <span>RR: {state.runRate.toFixed(2)}</span>
            <span>4s: {state.fours}</span>
            <span>6s: {state.sixes}</span>
            <span>Extras: {state.extras}</span>
            {state.currentInnings > 1 && state.inningsMap[state.currentInnings - 1] && (
              <span style={{ color: "#fcd34d" }}>
                Prev Inn {state.currentInnings - 1}:{" "}
                {state.inningsMap[state.currentInnings - 1]!.runs}/
                {state.inningsMap[state.currentInnings - 1]!.wickets} (
                {state.inningsMap[state.currentInnings - 1]!.overs})
              </span>
            )}
          </div>
          <div className="ball-strip" aria-label="Recent deliveries">
            {recentBalls.map((b) => {
              const info = ballChipInfo(b);
              return (
                <span key={b.seq} className={info.cls} title={`Over ${b.over}.${b.ballInOver}`}>
                  {info.label}
                </span>
              );
            })}
          </div>
        </div>
      </section>

      <div className="grid">
        <div className="stack">
          <section className="card" aria-label="Ball-by-ball commentary">
            <h2>
              <span>Ball-by-Ball Commentary</span>
              <span className="badge">{balls.length} balls</span>
            </h2>
            {loading && balls.length === 0 ? (
              <p style={{ color: "var(--muted)" }}>Loading match feed…</p>
            ) : latestFeed.length === 0 ? (
              <p style={{ color: "var(--muted)" }}>
                Waiting for the first delivery of the match…
              </p>
            ) : (
              <div className="feed">
                {latestFeed.map((b, idx) => {
                  const chip = ballChipInfo(b);
                  const nextOlder = latestFeed[idx + 1];
                  const isInningsBoundary = nextOlder && nextOlder.innings !== b.innings;
                  const endedInn = nextOlder ? state.inningsMap[nextOlder.innings] : undefined;
                  return (
                    <div key={b.seq} style={{ display: "contents" }}>
                      <article className="feed-item">
                        <div className="feed-head">
                          <span>
                            <strong>
                              Inn {b.innings} · {b.over}.{b.ballInOver}
                            </strong>{" "}
                            · {b.bowler} to {b.batter}
                          </span>
                          <span className={chip.cls}>{chip.label}</span>
                        </div>
                        <div className="commentary">
                          {b.commentary ??
                            (b.isWicket
                              ? `WICKET! ${b.batter} out (${b.wicketKind ?? "dismissed"}).`
                              : b.extrasType
                                ? `${b.extrasType} (+${b.extrasRuns + b.runsBat})`
                                : `${b.runsBat} run${b.runsBat === 1 ? "" : "s"}`)}
                        </div>
                      </article>
                      {isInningsBoundary && nextOlder && (
                        <div
                          role="separator"
                          aria-label={`Innings ${b.innings} begins`}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            margin: "6px 0",
                            fontSize: "0.75rem",
                            fontWeight: 700,
                            color: "#fcd34d",
                            letterSpacing: "0.04em",
                            textTransform: "uppercase",
                          }}
                        >
                          <span style={{ flex: 1, height: 1, background: "rgba(245, 158, 11, 0.35)" }} />
                          <span>
                            Innings {b.innings} Start
                            {endedInn
                              ? ` · Inn ${endedInn.innings} finished ${endedInn.runs}/${endedInn.wickets} (${endedInn.overs})`
                              : ""}
                          </span>
                          <span style={{ flex: 1, height: 1, background: "rgba(245, 158, 11, 0.35)" }} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="card" aria-label="Ask the Match">
            <h2>Ask the Match (Fact-Checked)</h2>
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void handleAsk();
              }}
            >
              <input
                type="text"
                placeholder="Ask about score, run rate, wickets, boundaries, over 0..."
                aria-label="Ask the match a question"
                value={askInput}
                onChange={(e) => setAskInput(e.target.value)}
              />
              <button type="button" onClick={handleVoiceAsk} disabled={listening}>
                {listening ? "Listening…" : "Voice"}
              </button>
              <button type="submit" className="primary" disabled={askBusy}>
                {askBusy ? "Asking…" : "Ask"}
              </button>
            </form>
            {askError && (
              <div className="banner error" style={{ marginTop: 10 }}>
                {askError}
              </div>
            )}
            {askAnswer && (
              <div className="banner ok" style={{ marginTop: 10 }}>
                {askAnswer}
              </div>
            )}
          </section>

          <section className="card" aria-label="AI Innings Summary">
            <h2>
              <span>Innings Summary (3 Highlights)</span>
              <button
                type="button"
                onClick={() => void handleLoadSummary()}
                disabled={summaryBusy}
              >
                {summaryBusy ? "Loading…" : summaryHighlights ? "Refresh" : "Generate Summary"}
              </button>
            </h2>
            {summaryError && <div className="banner error">{summaryError}</div>}
            {summaryHighlights ? (
              <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6, fontSize: "0.9rem" }}>
                {summaryHighlights.map((h, idx) => (
                  <li key={idx}>{h}</li>
                ))}
              </ul>
            ) : (
              <p style={{ margin: 0, color: "var(--muted)", fontSize: "0.85rem" }}>
                Fact-checked highlights generated strictly from current match data.
              </p>
            )}
          </section>
        </div>

        <div className="stack">
          <section className="card" aria-label="Next Over Prediction">
            <h2>
              <span>Predict Next Over</span>
              <span className="badge live">
                Inn {state.currentInnings} · Over {state.nextUnstartedOver}
              </span>
            </h2>
            <p style={{ margin: "0 0 10px", color: "var(--muted)", fontSize: "0.82rem" }}>
              Runs in the next unstarted over. <strong>10 pts</strong> exact, <strong>3 pts</strong>{" "}
              adjacent.
            </p>
            <div className="row" role="group" aria-label="Run buckets">
              {(["0-5", "6-10", "11+"] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  className={`bucket-btn ${bucket === b ? "active" : ""}`}
                  onClick={() => setBucket(b)}
                  aria-pressed={bucket === b}
                >
                  {b}
                </button>
              ))}
              <button type="button" className="primary" onClick={() => void handlePredict()}>
                Lock Pick
              </button>
            </div>
            {predStatus && (
              <div
                className={`banner ${predStatus.kind === "ok" ? "ok" : "error"}`}
                style={{ marginTop: 10 }}
              >
                {predStatus.text}
              </div>
            )}
          </section>

          <section className="card" aria-label="Predictions Leaderboard">
            <h2>Leaderboard</h2>
            {leaderboard.length === 0 ? (
              <p style={{ color: "var(--muted)", margin: 0, fontSize: "0.85rem" }}>
                No predictions scored yet.
              </p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Player</th>
                    <th>Pts</th>
                    <th>Exact</th>
                  </tr>
                </thead>
                <tbody>
                  {leaderboard.map((entry) => (
                    <tr key={entry.userId}>
                      <td>{entry.name}</td>
                      <td>
                        <strong>{entry.points}</strong>
                      </td>
                      <td>{entry.exactCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card" aria-label="Live Fan Chat">
            <h2>
              <span>Fan Chat</span>
              <span className="badge">5 msgs / 10s</span>
            </h2>
            <div className="feed" style={{ maxHeight: 210, marginBottom: 10 }}>
              {chat.length === 0 ? (
                <p style={{ color: "var(--muted)", margin: 0, fontSize: "0.85rem" }}>
                  No messages yet. Say hello!
                </p>
              ) : (
                chat.map((m) => (
                  <div key={m.id} className="feed-item" style={{ padding: "7px 10px" }}>
                    <strong style={{ fontSize: "0.8rem", color: "#6ee7b7" }}>{m.userName}</strong>{" "}
                    <span style={{ fontSize: "0.86rem" }}>{m.text}</span>
                  </div>
                ))
              )}
            </div>
            {chatFeedback && <div className="banner error">{chatFeedback.text}</div>}
            <form className="row" onSubmit={handleChatSend}>
              <input
                type="text"
                placeholder={user ? "Say something…" : "Sign in to chat"}
                aria-label="Chat message"
                maxLength={280}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
              />
              <button type="submit" className="primary">
                Send
              </button>
            </form>
          </section>
        </div>
      </div>
    </main>
  );
}

interface SpeechRecognitionEventLike {
  results?: ArrayLike<ArrayLike<{ transcript: string }>>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
}
