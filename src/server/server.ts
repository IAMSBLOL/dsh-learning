import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { z } from "zod";
import { generateSessionId, publicChatInput } from "../shared/contract.ts";
import type { RuntimeChatOutcome } from "../shared/contract.ts";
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
  let resolvedId: string;
  let resume: boolean;
  try {
    if (sessionId !== undefined) {
      if (registry.find(sessionId) === undefined) {
        return context.json(
          { error: { code: "SESSION_NOT_FOUND", message: "未找到该会话。" } },
          404,
        );
      }
      resolvedId = sessionId;
      resume = true;
    } else {
      resolvedId = generateSessionId();
      registry.create(resolvedId);
      resume = false;
    }
  } catch (error: unknown) {
    console.error("会话注册表异常", error);
    return context.json(
      { error: { code: "HARNESS_ERROR", message: "会话注册表异常，请查看服务终端。" } },
      502,
    );
  }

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
