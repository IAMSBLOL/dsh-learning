import {
  chatHistorySchema,
  chatStreamFrame,
  runtimeChatOutcome,
  runtimeStreamError,
} from "../shared/contract.ts";
import type {
  ChatHistory,
  ChatStreamFrame,
  RuntimeChatRequest,
  RuntimeChatOutcome,
} from "../shared/contract.ts";

export type RuntimeStreamErrorCode =
  | "SESSION_BUSY"
  | "RESUME_FAILED"
  | "INVALID_REQUEST"
  | "HARNESS_ERROR";

export type StreamChatResult =
  | { kind: "error"; code: RuntimeStreamErrorCode; message: string }
  | { kind: "ok"; frames: AsyncIterable<ChatStreamFrame> };

export interface RuntimeClient {
  chat(request: RuntimeChatRequest): Promise<RuntimeChatOutcome>;
  streamChat(request: RuntimeChatRequest): Promise<StreamChatResult>;
  history(sessionId: string): Promise<ChatHistory>;
}

export function createRuntimeClient(baseUrl: string): RuntimeClient {
  const base = baseUrl.replace(/\/+$/, "");
  const endpoint = `${base}/chat`;
  const streamEndpoint = `${base}/chat/stream`;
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
    async streamChat(request: RuntimeChatRequest): Promise<StreamChatResult> {
      let response: Response;
      try {
        response = await fetch(streamEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        });
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          kind: "error",
          code: "HARNESS_ERROR",
          message: `Agent Runtime 不可达：${detail}`,
        };
      }

      if (!response.ok) {
        const parsed = runtimeStreamError.safeParse(await response.json().catch(() => null));
        if (parsed.success) {
          const code: RuntimeStreamErrorCode = parsed.data.error.code;
          return { kind: "error", code, message: parsed.data.error.message };
        }
        return {
          kind: "error",
          code: "HARNESS_ERROR",
          message: `Agent Runtime 返回 HTTP ${response.status}。`,
        };
      }

      return { kind: "ok", frames: parseRuntimeStream(response.body) };
    },
    async history(sessionId: string): Promise<ChatHistory> {
      const response = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/messages`);
      if (!response.ok) {
        throw new Error(`Agent Runtime 返回 HTTP ${response.status}。`);
      }
      const history = chatHistorySchema.safeParse(await response.json());
      if (!history.success) {
        throw new Error("Agent Runtime 返回了无法识别的历史响应体。");
      }
      if (history.data.sessionId !== sessionId) {
        throw new Error("Agent Runtime 返回了其他会话的历史。");
      }
      return history.data;
    },
  };
}

/** Stream `data:` frames out of the runtime response, validating each one. */
async function* parseRuntimeStream(
  body: ReadableStream<Uint8Array> | null,
): AsyncGenerator<ChatStreamFrame> {
  if (!body) {
    throw new Error("Agent Runtime 没有返回流式响应体。");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame = parseSseData(raw);
        if (frame !== undefined) yield frame;
        boundary = buffer.indexOf("\n\n");
      }
    }
    const tail = parseSseData(buffer);
    if (tail !== undefined) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function parseSseData(raw: string): ChatStreamFrame | undefined {
  const dataLines: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    }
  }
  if (dataLines.length === 0) return undefined;

  let json: unknown;
  try {
    json = JSON.parse(dataLines.join("\n"));
  } catch {
    throw new Error("Agent Runtime 返回了无法解析的流帧。");
  }
  const parsed = chatStreamFrame.safeParse(json);
  if (!parsed.success) {
    throw new Error("Agent Runtime 返回了无法识别的流帧。");
  }
  return parsed.data;
}
