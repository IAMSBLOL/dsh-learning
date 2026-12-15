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

export type PublicChatInput = z.infer<typeof publicChatInput>;
export type RuntimeChatRequest = z.infer<typeof runtimeChatInput>;
export type RuntimeChatOutcome = z.infer<typeof runtimeChatOutcome>;
export type RuntimeErrorCode = "RESUME_FAILED" | "RUN_FAILED";

export function generateSessionId(): string {
  return `session-${randomUUID().replaceAll("-", "")}`;
}
