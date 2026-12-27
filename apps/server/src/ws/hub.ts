import type { IncomingMessage, Server as HttpServer } from "node:http";
import { URL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import type { BallEvent, WsServerEvent } from "@krikbuzz/shared";
import { config } from "../config.js";
import { getBallsRange, getBallsSince } from "../db/balls.js";
import { logger } from "../logger.js";
import { matchChannel, redisSub } from "../redis/client.js";

interface ClientState {
  ws: WebSocket;
  matchId: string;
  isAlive: boolean;
  mode: "buffering" | "live";
  buffer: WsServerEvent[];
  lastSentBallSeq: number;
}

export class MatchWsHub {
  private readonly wss: WebSocketServer;
  private readonly clientsByMatch = new Map<string, Set<ClientState>>();
  private readonly subscribedMatches = new Set<string>();
  private readonly lastSeenSeqByMatch = new Map<string, number>();
  private readonly refillInFlight = new Map<string, Promise<void>>();
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly onBallObserved?: (ball: BallEvent, subscriberCount: number) => void;

  constructor(
    server: HttpServer,
    options?: {
      onBallObserved?: (ball: BallEvent, subscriberCount: number) => void;
    },
  ) {
    this.onBallObserved = options?.onBallObserved;
    this.wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        if (url.pathname !== "/ws") {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleConnection(ws, req, url);
        });
      } catch (err) {
        logger.warn({ err }, "WS upgrade error");
        socket.destroy();
      }
    });

    redisSub.on("message", (channel, message) => {
      void this.handleRedisMessage(channel, message);
    });

    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeat();
    }, config.wsHeartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  public getSubscriberCount(matchId: string): number {
    return this.clientsByMatch.get(matchId)?.size ?? 0;
  }

  public async ensureSubscribed(matchId: string): Promise<void> {
    if (this.subscribedMatches.has(matchId)) return;
    this.subscribedMatches.add(matchId);
    await redisSub.subscribe(matchChannel(matchId));
    logger.info({ matchId }, "Subscribed to Redis match channel");
  }

  public close(): void {
    clearInterval(this.heartbeatTimer);
    for (const set of this.clientsByMatch.values()) {
      for (const client of set) {
        client.ws.terminate();
      }
    }
    this.wss.close();
  }

  private handleConnection(ws: WebSocket, _req: IncomingMessage, url: URL): void {
    const matchId = url.searchParams.get("matchId")?.trim();
    if (!matchId) {
      ws.close(1008, "matchId query parameter is required");
      return;
    }

    const sinceRaw = url.searchParams.get("since") ?? "0";
    const parsedSince = Number.parseInt(sinceRaw, 10);
    const sinceSeq = Number.isFinite(parsedSince) && parsedSince >= 0 ? parsedSince : 0;

    const client: ClientState = {
      ws,
      matchId,
      isAlive: true,
      mode: "buffering",
      buffer: [],
      lastSentBallSeq: sinceSeq,
    };

    // 1. Register socket in buffering mode BEFORE querying DB so zero events are lost
    let set = this.clientsByMatch.get(matchId);
    if (!set) {
      set = new Set();
      this.clientsByMatch.set(matchId, set);
    }
    set.add(client);

    ws.on("pong", () => {
      client.isAlive = true;
    });

    ws.on("error", (err) => {
      logger.warn({ err, matchId }, "WS client error");
    });

    ws.on("close", () => {
      const group = this.clientsByMatch.get(matchId);
      if (group) {
        group.delete(client);
        if (group.size === 0) this.clientsByMatch.delete(matchId);
      }
    });

    void this.hydrateAndFlush(client, sinceSeq);
  }

  private async hydrateAndFlush(client: ClientState, sinceSeq: number): Promise<void> {
    try {
      await this.ensureSubscribed(client.matchId);
      const dbBalls = await getBallsSince(client.matchId, sinceSeq);

      if (client.ws.readyState !== WebSocket.OPEN) return;

      for (const ball of dbBalls) {
        if (!this.sendSafe(client, JSON.stringify(ball))) return;
        client.lastSentBallSeq = Math.max(client.lastSentBallSeq, ball.seq);
        const seen = this.lastSeenSeqByMatch.get(client.matchId) ?? 0;
        if (ball.seq > seen) this.lastSeenSeqByMatch.set(client.matchId, ball.seq);
      }

      // Flush buffered live events, deduplicating balls with seq <= lastSentBallSeq
      const pending = client.buffer.splice(0, client.buffer.length);
      for (const event of pending) {
        if (event.type === "ball") {
          if (event.seq <= client.lastSentBallSeq) continue;
          if (!this.sendSafe(client, JSON.stringify(event))) return;
          client.lastSentBallSeq = event.seq;
        } else {
          if (!this.sendSafe(client, JSON.stringify(event))) return;
        }
      }

      client.mode = "live";
    } catch (err) {
      logger.error({ err, matchId: client.matchId }, "Failed to hydrate WS client");
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.close(1011, "Internal replay error");
      }
    }
  }

  private async handleRedisMessage(channel: string, raw: string): Promise<void> {
    if (!channel.startsWith("match:") || !channel.endsWith(":events")) return;
    let event: WsServerEvent;
    try {
      event = JSON.parse(raw) as WsServerEvent;
    } catch {
      logger.warn({ channel }, "Invalid JSON on Redis channel");
      return;
    }

    if (event.type === "ball") {
      const receivedAt = Date.now();
      event = {
        ...event,
        timings: {
          ...event.timings,
          redisReceiveAt: receivedAt,
        },
      };
      await this.handleBallEvent(event);
      return;
    }

    if ("matchId" in event && typeof event.matchId === "string") {
      this.broadcast(event.matchId, event);
    }
  }

  private async handleBallEvent(event: BallEvent): Promise<void> {
    const matchId = event.matchId;
    const prev = this.lastSeenSeqByMatch.get(matchId) ?? 0;

    // Duplicate or stale pub/sub delivery
    if (event.seq <= prev) return;

    // Gap detected: refill missing balls (prev, event.seq) from Postgres
    if (prev > 0 && event.seq > prev + 1) {
      logger.warn({ matchId, prev, incoming: event.seq }, "Pub/sub seq gap detected; refilling from DB");
      await this.refillGap(matchId, prev, event.seq);
    }

    const updatedPrev = this.lastSeenSeqByMatch.get(matchId) ?? 0;
    if (event.seq > updatedPrev) {
      this.lastSeenSeqByMatch.set(matchId, event.seq);
      this.broadcast(matchId, event);
      this.onBallObserved?.(event, this.getSubscriberCount(matchId));
    }
  }

  private async refillGap(matchId: string, afterSeq: number, beforeSeq: number): Promise<void> {
    const existing = this.refillInFlight.get(matchId);
    if (existing) {
      await existing;
      return;
    }

    const work = (async () => {
      try {
        const missing = await getBallsRange(matchId, afterSeq, beforeSeq);
        for (const ball of missing) {
          const current = this.lastSeenSeqByMatch.get(matchId) ?? 0;
          if (ball.seq > current) {
            this.lastSeenSeqByMatch.set(matchId, ball.seq);
            this.broadcast(matchId, ball);
          }
        }
      } catch (err) {
        logger.error({ err, matchId, afterSeq, beforeSeq }, "Failed to refill seq gap from DB");
      } finally {
        this.refillInFlight.delete(matchId);
      }
    })();

    this.refillInFlight.set(matchId, work);
    await work;
  }

  private broadcast(matchId: string, event: WsServerEvent): void {
    const group = this.clientsByMatch.get(matchId);
    if (!group || group.size === 0) return;

    const payload =
      event.type === "ball"
        ? JSON.stringify({
            ...event,
            timings: {
              ...event.timings,
              wsSendAt: Date.now(),
            },
          })
        : JSON.stringify(event);
    for (const client of group) {
      if (client.mode === "buffering") {
        client.buffer.push(event);
        continue;
      }
      if (event.type === "ball") {
        if (event.seq <= client.lastSentBallSeq) continue;
        if (this.sendSafe(client, payload)) {
          client.lastSentBallSeq = event.seq;
        }
      } else {
        this.sendSafe(client, payload);
      }
    }
  }

  private sendSafe(client: ClientState, payload: string): boolean {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    if (client.ws.bufferedAmount > config.wsMaxBufferedBytes) {
      logger.warn(
        { matchId: client.matchId, bufferedAmount: client.ws.bufferedAmount },
        "Dropping slow WS client due to backpressure",
      );
      client.ws.terminate();
      return false;
    }
    client.ws.send(payload, (err) => {
      if (err) {
        logger.warn({ err, matchId: client.matchId }, "WS send error; terminating socket");
        client.ws.terminate();
      }
    });
    return true;
  }

  private runHeartbeat(): void {
    for (const group of this.clientsByMatch.values()) {
      for (const client of group) {
        if (!client.isAlive) {
          logger.info({ matchId: client.matchId }, "Terminating unresponsive WS client");
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }
  }
}
