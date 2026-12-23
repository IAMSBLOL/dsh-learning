import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { runtimeChatInput, sessionIdSchema } from "../shared/contract.ts";
import { SseWriter } from "../shared/sse.ts";
import { createOrderAgent } from "./agent.ts";
import { summarizeEvents } from "./events.ts";

const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65535)
  .parse(process.env.AGENT_RUNTIME_PORT ?? "3100");
const hostname = process.env.AGENT_RUNTIME_HOST ?? "127.0.0.1";

const agent = createOrderAgent();
const app = new Hono();

app.post("/chat", async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { error: { code: "INVALID_REQUEST", message: "内部请求体必须是 JSON。" } },
      400,
    );
  }
  const request = runtimeChatInput.safeParse(body);
  if (!request.success) {
    return context.json({ error: { code: "INVALID_REQUEST", message: "内部契约参数无效。" } }, 400);
  }

  const outcome = await agent.chat(
    request.data.message,
    request.data.sessionId,
    request.data.resume,
  );
  if (outcome.kind === "done") {
    const { result } = outcome;
    return context.json({
      kind: "done",
      result: {
        sessionId: result.sessionId,
        finalResponse: result.finalResponse,
        finishReason: result.finishReason,
        events: summarizeEvents(result.events),
      },
    });
  }
  return context.json(outcome);
});

app.post("/chat/stream", async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { error: { code: "INVALID_REQUEST", message: "内部请求体必须是 JSON。" } },
      400,
    );
  }
  const request = runtimeChatInput.safeParse(body);
  if (!request.success) {
    return context.json({ error: { code: "INVALID_REQUEST", message: "内部契约参数无效。" } }, 400);
  }

  const start = await agent.chatStream(
    request.data.message,
    request.data.sessionId,
    request.data.resume,
  );
  if (start.kind === "busy") {
    return context.json(
      { error: { code: "SESSION_BUSY", message: "该会话正在处理上一条消息。" } },
      409,
    );
  }
  if (start.kind === "error") {
    return context.json({ error: { code: start.code, message: start.message } }, 502);
  }

  return streamSSE(context, async (stream) => {
    const writer = new SseWriter(stream);
    try {
      await start.run((frame) => writer.frame(frame));
    } finally {
      writer.close();
    }
  });
});

app.get("/sessions/:sessionId/messages", async (context) => {
  const parsed = sessionIdSchema.safeParse(context.req.param("sessionId"));
  if (!parsed.success) {
    return context.json({ error: { code: "INVALID_REQUEST", message: "会话 ID 格式无效。" } }, 400);
  }
  try {
    return context.json(await agent.history(parsed.data));
  } catch (error: unknown) {
    console.error("读取会话历史失败", error);
    return context.json({ error: { code: "HISTORY_FAILED", message: "读取会话历史失败。" } }, 500);
  }
});

await agent.start();
const server = serve({ fetch: app.fetch, hostname, port }, (address) => {
  console.log(`订单 Agent Runtime 已启动 http://127.0.0.1:${address.port}/chat`);
});

async function shutdown(): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  await closed;
  await agent.close();
}

function onShutdown(): void {
  shutdown().catch((error: unknown) => {
    console.error("关闭订单 Agent Runtime 失败", error);
    process.exitCode = 1;
  });
}

server.once("error", (error) => {
  console.error("Agent Runtime HTTP 服务启动失败", error);
  process.exitCode = 1;
  onShutdown();
});
process.once("SIGINT", onShutdown);
process.once("SIGTERM", onShutdown);
