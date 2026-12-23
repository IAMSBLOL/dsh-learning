import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { generateSessionId, publicChatInput, sessionIdSchema } from "../shared/contract.ts";
import type { ChatHistory, RuntimeChatOutcome } from "../shared/contract.ts";
import { SseWriter } from "../shared/sse.ts";
import { createSessionRegistry } from "./registry.ts";
import { createRuntimeClient } from "./runtime-client.ts";

const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65535)
  .parse(process.env.PORT ?? "3000");
const runtimeUrl = z
  .string()
  .url()
  .parse(process.env.AGENT_RUNTIME_URL ?? "http://127.0.0.1:3100");

const registry = createSessionRegistry();
const runtime = createRuntimeClient(runtimeUrl);
const app = new Hono();

type SessionResolution =
  | { kind: "resolved"; sessionId: string; resume: boolean }
  | {
      kind: "error";
      status: 404 | 502;
      error: { code: "SESSION_NOT_FOUND" | "HARNESS_ERROR"; message: string };
    };

/** Resolve a client's optional `sessionId` into a session to chat on. */
function resolveSession(sessionId: string | undefined): SessionResolution {
  try {
    if (sessionId !== undefined) {
      if (registry.find(sessionId) === undefined) {
        return {
          kind: "error",
          status: 404,
          error: { code: "SESSION_NOT_FOUND", message: "未找到该会话。" },
        };
      }
      return { kind: "resolved", sessionId, resume: true };
    }
    const id = generateSessionId();
    registry.create(id);
    return { kind: "resolved", sessionId: id, resume: false };
  } catch (error: unknown) {
    console.error("会话注册表异常", error);
    return {
      kind: "error",
      status: 502,
      error: { code: "HARNESS_ERROR", message: "会话注册表异常，请查看服务终端。" },
    };
  }
}

app.post("/chat", async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { error: { code: "INVALID_REQUEST", message: "请求体必须是 JSON。" } },
      400,
    );
  }
  const request = publicChatInput.safeParse(body);
  if (!request.success) {
    return context.json(
      {
        error: {
          code: "INVALID_REQUEST",
          message: "请提交 1–4000 字符的 message。续聊时请附上服务返回的 sessionId。",
        },
      },
      400,
    );
  }

  const { message, sessionId } = request.data;
  const resolution = resolveSession(sessionId);
  if (resolution.kind === "error") {
    return context.json({ error: resolution.error }, resolution.status);
  }
  const { sessionId: resolvedId, resume } = resolution;

  let outcome: RuntimeChatOutcome;
  try {
    outcome = await runtime.chat({ sessionId: resolvedId, message, resume });
  } catch (error: unknown) {
    console.error("Agent Runtime 调用失败", error);
    return context.json(
      { error: { code: "HARNESS_ERROR", message: "Agent Runtime 不可达或调用失败。" } },
      502,
    );
  }

  try {
    registry.touch(resolvedId);
  } catch (error: unknown) {
    console.error("更新会话活动时间失败", error);
  }

  if (outcome.kind === "busy") {
    return context.json(
      { error: { code: "SESSION_BUSY", message: "该会话正在处理上一条消息。" } },
      409,
    );
  }
  if (outcome.kind === "error") {
    return context.json({ error: { code: "HARNESS_ERROR", message: outcome.message } }, 502);
  }

  const { result } = outcome;
  const payload = {
    sessionId: result.sessionId,
    answer: result.finishReason === "completed" ? result.finalResponse : "",
    finishReason: result.finishReason,
    events: result.events,
  };
  if (result.finishReason !== "completed") {
    return context.json(
      { ...payload, error: { code: "AGENT_TURN_FAILED", message: "Agent 本轮未正常完成。" } },
      502,
    );
  }
  return context.json(payload);
});

app.post("/chat/stream", async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { error: { code: "INVALID_REQUEST", message: "请求体必须是 JSON。" } },
      400,
    );
  }
  const request = publicChatInput.safeParse(body);
  if (!request.success) {
    return context.json(
      {
        error: {
          code: "INVALID_REQUEST",
          message: "请提交 1–4000 字符的 message。续聊时请附上服务返回的 sessionId。",
        },
      },
      400,
    );
  }

  const { message, sessionId } = request.data;
  const resolution = resolveSession(sessionId);
  if (resolution.kind === "error") {
    return context.json(
      {
        error: {
          code: resolution.error.code,
          message: resolution.error.message,
        },
      },
      resolution.status,
    );
  }
  const { sessionId: resolvedId, resume } = resolution;

  const start = await runtime.streamChat({ sessionId: resolvedId, message, resume });
  if (start.kind === "error") {
    if (start.code === "SESSION_BUSY") {
      return context.json({ error: { code: "SESSION_BUSY", message: start.message } }, 409);
    }
    return context.json({ error: { code: "HARNESS_ERROR", message: start.message } }, 502);
  }

  return streamSSE(context, async (stream) => {
    const writer = new SseWriter(stream);
    let terminal = false;
    try {
      for await (const frame of start.frames) {
        if (frame.type === "done" || frame.type === "error") {
          terminal = true;
        }
        await writer.frame(frame);
      }
      if (!terminal) {
        await writer.frame({
          type: "error",
          error: { code: "HARNESS_ERROR", message: "Agent Runtime 流意外中断。" },
        });
      }
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!terminal) {
        await writer.frame({
          type: "error",
          error: { code: "HARNESS_ERROR", message: `流式处理失败：${detail}` },
        });
      }
    } finally {
      writer.close();
    }
    try {
      registry.touch(resolvedId);
    } catch (error: unknown) {
      console.error("更新会话活动时间失败", error);
    }
  });
});

app.get("/sessions/:sessionId/messages", async (context) => {
  const parsed = sessionIdSchema.safeParse(context.req.param("sessionId"));
  if (!parsed.success) {
    return context.json({ error: { code: "INVALID_REQUEST", message: "会话 ID 格式无效。" } }, 400);
  }
  const sessionId = parsed.data;

  let exists: boolean;
  try {
    exists = registry.find(sessionId) !== undefined;
  } catch (error: unknown) {
    console.error("会话注册表异常", error);
    return context.json(
      { error: { code: "HARNESS_ERROR", message: "会话注册表异常，请查看服务终端。" } },
      502,
    );
  }
  if (!exists) {
    return context.json({ error: { code: "SESSION_NOT_FOUND", message: "未找到该会话。" } }, 404);
  }

  let history: ChatHistory;
  try {
    history = await runtime.history(sessionId);
  } catch (error: unknown) {
    console.error("Agent Runtime 调用失败", error);
    return context.json(
      { error: { code: "HARNESS_ERROR", message: "Agent Runtime 不可达或调用失败。" } },
      502,
    );
  }
  return context.json(history);
});

const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (address) => {
  console.log(`订单 Agent 服务已启动 http://127.0.0.1:${address.port}/chat`);
  console.log(`会话注册表与转发目标 Agent Runtime ${runtimeUrl}`);
});

async function shutdown(): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  await closed;
  registry.close();
}

function onShutdown(): void {
  shutdown().catch((error: unknown) => {
    console.error("关闭订单 Agent 服务失败", error);
    process.exitCode = 1;
  });
}

server.once("error", (error) => {
  console.error("HTTP 服务启动失败", error);
  process.exitCode = 1;
  onShutdown();
});
process.once("SIGINT", onShutdown);
process.once("SIGTERM", onShutdown);
