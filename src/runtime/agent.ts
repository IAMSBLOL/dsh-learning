import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import type { RunResult } from "@deepseek-ai/dsh-sdk-client";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RuntimeErrorCode } from "../shared/contract.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

const relayConfig = z.object({
  OPENAI_BASE_URL: z
    .string({ error: "填写中转站的 API 根地址，例如 https://relay.example.com/v1" })
    .trim()
    .pipe(z.url({ protocol: /^https?$/, error: "填写有效的 HTTP 或 HTTPS API 根地址" }))
    .refine((value) => {
      const { username, password, search, hash, pathname } = new URL(value);
      return (
        !username &&
        !password &&
        !search &&
        !hash &&
        !/\/(chat\/completions|responses)\/?$/.test(pathname)
      );
    }, "填写 API 根地址，不含凭证、查询参数或具体接口路径")
    .transform((value) => value.replace(/\/+$/, "")),
  OPENAI_API_KEY: z.string({ error: "填写中转站的 API Key" }).trim().min(1, "填写中转站的 API Key"),
  OPENAI_MODEL: z.string({ error: "填写中转站的模型 ID" }).trim().min(1, "填写中转站的模型 ID"),
  OPENAI_API_PROTOCOL: z
    .enum(["openai-completions", "openai-responses"])
    .default("openai-completions"),
});

export type ChatResult =
  | { kind: "done"; result: RunResult }
  | { kind: "busy" }
  | { kind: "error"; code: RuntimeErrorCode; message: string };

export function createOrderAgent() {
  const config = relayConfig.safeParse(process.env);
  if (!config.success) {
    const issues = config.error.issues.map(
      (issue) => `${issue.path.join(".")}（${issue.message}）`,
    );
    throw new Error(`请检查环境变量或项目 .env 中的中转站配置：${issues.join("、")}。`);
  }
  const harness = new DeepSeekHarness({
    cwd: root,
    processCwd: root,
    dshHome: resolve(root, process.env.ORDER_AGENT_DSH_HOME ?? ".dsh-data"),
    profile: "sdk-minimal",
    patches: [resolve(root, "order-agent.patch.yml")],
    provider: "openai-relay",
    model: config.data.OPENAI_MODEL,
    env: { ...process.env, ...config.data },
    maxTokens: 2048,
    initializeTimeoutMs: 30_000,
  });
  const openedSessions = new Set<string>();
  const busySessions = new Set<string>();

  return {
    start: () => harness.start(),
    close: () => harness.close(),
    async chat(message: string, sessionId: string, resume: boolean): Promise<ChatResult> {
      const session = harness.session(sessionId);
      const { id } = session;
      if (busySessions.has(id)) return { kind: "busy" } as const;
      busySessions.add(id);
      try {
        if (resume && !openedSessions.has(id)) {
          try {
            await harness.resumeSession(id);
          } catch (error: unknown) {
            const detail = error instanceof Error ? error.message : String(error);
            return {
              kind: "error",
              code: "RESUME_FAILED",
              message: `会话恢复失败：${detail}`,
            } as const;
          }
          openedSessions.add(id);
        }

        const result = await session.run(message);
        openedSessions.add(id);
        return { kind: "done", result } as const;
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        return { kind: "error", code: "RUN_FAILED", message: `执行失败：${detail}` } as const;
      } finally {
        busySessions.delete(id);
      }
    },
  };
}
