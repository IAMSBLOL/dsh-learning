import { runtimeChatOutcome } from "../shared/contract.ts";
import type { RuntimeChatOutcome, RuntimeChatRequest } from "../shared/contract.ts";

export interface RuntimeClient {
  chat(request: RuntimeChatRequest): Promise<RuntimeChatOutcome>;
}

export function createRuntimeClient(baseUrl: string): RuntimeClient {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat`;
  return {
    async chat(request: RuntimeChatRequest): Promise<RuntimeChatOutcome> {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      if (!response.ok) {
        throw new Error(`Agent Runtime 返回 HTTP ${response.status}。`);
      }
      const outcome = runtimeChatOutcome.safeParse(await response.json());
      if (!outcome.success) {
        throw new Error("Agent Runtime 返回了无法识别的响应体。");
      }
      return outcome.data;
    },
  };
}
