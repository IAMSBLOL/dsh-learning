import { randomUUID } from "node:crypto";
import { z } from "zod";

export const sessionIdSchema = z.string().regex(/^session-[a-f0-9]{32}$/);
export const messageSchema = z.string().trim().min(1).max(4000);

export const publicChatInput = z.strictObject({
  message: messageSchema,
  sessionId: sessionIdSchema.optional(),
});

export const runtimeChatInput = z.strictObject({
  sessionId: sessionIdSchema,
  message: messageSchema,
  resume: z.boolean(),
});

export const runtimeChatOutcome = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("done"),
    result: z.strictObject({
      sessionId: sessionIdSchema,
      finalResponse: z.string(),
      finishReason: z.string().nullable(),
      events: z.array(z.unknown()),
    }),
  }),
  z.strictObject({ kind: z.literal("busy") }),
  z.strictObject({
    kind: z.literal("error"),
    code: z.enum(["RESUME_FAILED", "RUN_FAILED"]),
    message: z.string(),
  }),
]);

/** One visible chat message reconstructed from a DSH session log. */
export const chatHistoryMessageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  turn: z.number().int().positive(),
});

/** Read-only transcript shared by the runtime history endpoint and the public server. */
export const chatHistorySchema = z.strictObject({
  sessionId: sessionIdSchema,
  title: z.string().nullable(),
  messages: z.array(chatHistoryMessageSchema),
});

export const streamErrorCode = z.enum(["AGENT_TURN_FAILED", "HARNESS_ERROR"]);

/** One event-stream frame sent by `POST /chat/stream` (runtime and server share it). */
export const chatStreamFrame = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("session"),
    sessionId: sessionIdSchema,
  }),
  z.strictObject({
    type: z.literal("event"),
    event: z.unknown(),
  }),
  z.strictObject({
    type: z.literal("done"),
    sessionId: sessionIdSchema,
    answer: z.string(),
    finishReason: z.string(),
  }),
  z.strictObject({
    type: z.literal("error"),
    error: z.strictObject({
      code: streamErrorCode,
      message: z.string(),
      finishReason: z.string().optional(),
    }),
  }),
]);

/** JSON error the runtime stream endpoint returns before committing to a 200 stream. */
export const runtimeStreamError = z.strictObject({
  error: z.strictObject({
    code: z.enum(["INVALID_REQUEST", "SESSION_BUSY", "RESUME_FAILED"]),
    message: z.string(),
  }),
});

export type PublicChatInput = z.infer<typeof publicChatInput>;
export type RuntimeChatRequest = z.infer<typeof runtimeChatInput>;
export type RuntimeChatOutcome = z.infer<typeof runtimeChatOutcome>;
export type ChatHistory = z.infer<typeof chatHistorySchema>;
export type ChatHistoryMessage = z.infer<typeof chatHistoryMessageSchema>;
export type RuntimeErrorCode = "RESUME_FAILED" | "RUN_FAILED";
export type ChatStreamFrame = z.infer<typeof chatStreamFrame>;
export type StreamErrorCode = z.infer<typeof streamErrorCode>;

export function generateSessionId(): string {
  return `session-${randomUUID().replaceAll("-", "")}`;
}
