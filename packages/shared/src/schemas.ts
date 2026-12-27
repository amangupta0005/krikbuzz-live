import { z } from "zod";

export const UserRoleSchema = z.enum(["fan", "admin"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const ExtrasTypeSchema = z.enum(["wide", "no_ball", "bye", "leg_bye"]);
export type ExtrasType = z.infer<typeof ExtrasTypeSchema>;

export const PredictionBucketSchema = z.enum(["0-5", "6-10", "11+"]);
export type PredictionBucket = z.infer<typeof PredictionBucketSchema>;

export const SignupRequestSchema = z.object({
  email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(80),
});
export type SignupRequest = z.infer<typeof SignupRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()),
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const PublicUserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  name: z.string(),
  role: UserRoleSchema,
});
export type PublicUser = z.infer<typeof PublicUserSchema>;

export const BallEventSchema = z.object({
  type: z.literal("ball"),
  matchId: z.string().min(1),
  seq: z.number().int().positive(),
  innings: z.number().int().positive(),
  over: z.number().int().nonnegative(),
  ballInOver: z.number().int().positive(),
  runsBat: z.number().int().nonnegative(),
  extrasType: ExtrasTypeSchema.nullable(),
  extrasRuns: z.number().int().nonnegative(),
  isLegal: z.boolean(),
  isWicket: z.boolean(),
  wicketKind: z.string().nullable(),
  batter: z.string().min(1),
  bowler: z.string().min(1),
  commentary: z.string().nullable().optional(),
  emittedAt: z.string(),
  timings: z
    .object({
      redisPublishAt: z.number().optional(),
      redisReceiveAt: z.number().optional(),
      wsSendAt: z.number().optional(),
    })
    .optional(),
});
export type BallEvent = z.infer<typeof BallEventSchema>;

export const CommentaryEventSchema = z.object({
  type: z.literal("commentary"),
  matchId: z.string().min(1),
  seq: z.number().int().positive(),
  text: z.string().min(1),
  source: z.enum(["llm", "template"]),
  emittedAt: z.string(),
});
export type CommentaryEvent = z.infer<typeof CommentaryEventSchema>;

export const ChatEventSchema = z.object({
  type: z.literal("chat"),
  matchId: z.string().min(1),
  id: z.string(),
  userName: z.string(),
  text: z.string(),
  createdAt: z.string(),
});
export type ChatEvent = z.infer<typeof ChatEventSchema>;

export const LeaderboardEntrySchema = z.object({
  userId: z.string(),
  name: z.string(),
  points: z.number().int().nonnegative(),
  exactCount: z.number().int().nonnegative(),
  adjacentCount: z.number().int().nonnegative(),
  totalPredictions: z.number().int().nonnegative(),
});
export type LeaderboardEntry = z.infer<typeof LeaderboardEntrySchema>;

export const LeaderboardEventSchema = z.object({
  type: z.literal("leaderboard"),
  matchId: z.string().min(1),
  entries: z.array(LeaderboardEntrySchema),
});
export type LeaderboardEvent = z.infer<typeof LeaderboardEventSchema>;

export const WsServerEventSchema = z.discriminatedUnion("type", [
  BallEventSchema,
  CommentaryEventSchema,
  ChatEventSchema,
  LeaderboardEventSchema,
]);
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;

export const PredictionRequestSchema = z.object({
  innings: z.number().int().positive(),
  over: z.number().int().nonnegative(),
  bucket: PredictionBucketSchema,
});
export type PredictionRequest = z.infer<typeof PredictionRequestSchema>;

export const ChatRequestSchema = z.object({
  text: z.string().trim().min(1).max(280),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const AskRequestSchema = z.object({
  question: z.string().trim().min(1).max(300),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

export const AskIntentKindSchema = z.enum([
  "score",
  "run_rate",
  "wickets",
  "last_over",
  "specific_over",
  "boundaries",
  "extras",
  "top_over",
  "powerplay",
  "unsupported",
]);
export type AskIntentKind = z.infer<typeof AskIntentKindSchema>;

export const AskIntentSchema = z.object({
  intent: AskIntentKindSchema,
  over: z.number().int().nonnegative().optional(),
});
export type AskIntent = z.infer<typeof AskIntentSchema>;

export const SimulateRequestSchema = z
  .object({
    count: z.number().int().min(1).max(20).optional(),
    runsBat: z.number().int().min(0).max(6).optional(),
    extrasType: ExtrasTypeSchema.nullable().optional(),
    extrasRuns: z.number().int().min(0).max(6).optional(),
    isWicket: z.boolean().optional(),
    wicketKind: z.string().max(40).nullable().optional(),
    batter: z.string().min(1).max(60).optional(),
    bowler: z.string().min(1).max(60).optional(),
  })
  .optional();
export type SimulateRequest = z.infer<typeof SimulateRequestSchema>;
