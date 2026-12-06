import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { z } from "zod";
import { createOrderAgent } from "./agent.ts";
import { summarizeEvents } from "./events.ts";

const chatInput = z.strictObject({
  message: z.string().trim().min(1).max(4000),
  sessionId: z
    .string()
    .regex(/^session-[a-f0-9]{32}$/)
    .optional(),
});
const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65535)
  .parse(process.env.PORT ?? "3000");

const agent = createOrderAgent();
const app = new Hono();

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
  const request = chatInput.safeParse(body);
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
  try {
    const response = await agent.chat(message, sessionId);
    if (response.kind === "missing") {
      return context.json({ error: { code: "SESSION_NOT_FOUND", message: "未找到该会话。" } }, 404);
    }
    if (response.kind === "busy") {
      return context.json(
        { error: { code: "SESSION_BUSY", message: "该会话正在处理上一条消息。" } },
        409,
      );
    }

    const { result } = response;
    const payload = {
      sessionId: result.sessionId,
      answer: result.finishReason === "completed" ? result.finalResponse : "",
      finishReason: result.finishReason,
      events: summarizeEvents(result.events),
    };
    if (result.finishReason !== "completed") {
      return context.json(
        { ...payload, error: { code: "AGENT_TURN_FAILED", message: "Agent 本轮未正常完成。" } },
        502,
      );
    }
    return context.json(payload);
  } catch (error: unknown) {
    console.error("DSH 执行异常", error);
    return context.json(
      { error: { code: "HARNESS_ERROR", message: "DSH 执行异常，请查看服务终端。" } },
      502,
    );
  }
});

await agent.start();
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (address) => {
  console.log(`订单 Agent 已启动 http://127.0.0.1:${address.port}/chat`);
});

async function shutdown(): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  await agent.close();
  await closed;
}

function onShutdown(): void {
  shutdown().catch((error: unknown) => {
    console.error("关闭订单 Agent 失败", error);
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
