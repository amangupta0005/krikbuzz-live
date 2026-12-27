import * as webpush from "web-push";
import type { BallEvent } from "@krikbuzz/shared";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import { redis } from "../redis/client.js";

let configured = false;

export function isWebPushConfigured(): boolean {
  return Boolean(config.vapidPublicKey && config.vapidPrivateKey && config.vapidSubject);
}

function ensureConfigured(): boolean {
  if (!isWebPushConfigured()) return false;
  if (!configured) {
    webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
    configured = true;
  }
  return true;
}

/**
 * Sends Web Push notifications (VAPID) for a wicket ball to all stored subscriptions.
 * Uses a Redis claim lock so only one server instance delivers per (matchId, seq).
 * Automatically prunes expired 404/410 subscriptions.
 */
export function scheduleWicketPush(ball: BallEvent): void {
  if (!ball.isWicket) return;
  if (!ensureConfigured()) return;

  setImmediate(async () => {
    try {
      const claimed = await redis.set(
        `push:claim:${ball.matchId}:${ball.seq}`,
        "1",
        "EX",
        60,
        "NX",
      );
      if (claimed !== "OK") return;

      const subs = await pool.query<{
        id: string;
        endpoint: string;
        p256dh: string;
        auth: string;
      }>(
        `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE match_id = $1`,
        [ball.matchId],
      );

      if (subs.rows.length === 0) return;

      const payload = JSON.stringify({
        title: "WICKET! — Krikbuzz Live",
        body: `${ball.batter} departs (${ball.wicketKind ?? "out"}) off ${ball.bowler} in over ${ball.over}.${ball.ballInOver}.`,
        seq: ball.seq,
        matchId: ball.matchId,
      });

      let sent = 0;
      let removed = 0;
      for (const sub of subs.rows) {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
          );
          sent++;
        } catch (err: unknown) {
          const statusCode = (err as { statusCode?: number }).statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await pool.query(`DELETE FROM push_subscriptions WHERE id = $1`, [sub.id]);
            removed++;
          } else {
            logger.warn({ err, matchId: ball.matchId, statusCode }, "Web Push send failed");
          }
        }
      }

      logger.info({ matchId: ball.matchId, seq: ball.seq, sent, removed }, "Wicket push batch done");
    } catch (err) {
      logger.warn({ err, matchId: ball.matchId, seq: ball.seq }, "Wicket push dispatch error");
    }
  });
}
