import type { RunResult } from "@deepseek-ai/dsh-sdk-client";
import { ORDER_TOOL, orderInput, orderResult } from "./order-tool.ts";

type SessionEvent = RunResult["events"][number];

function parseToolJson(text: string): unknown {
  if (text.length > 1024) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Projects one session event into a stable, client-facing shape.
 *
 * Stateful: `tool/call` records the call name so a later `tool/result` can
 * recover it. Batch summaries build a fresh projector per batch; the streaming
 * path keeps one projector for the whole turn so the mapping survives.
 */
export function createEventProjector() {
  const calls = new Map<string, string>();

  function project(event: SessionEvent) {
    const { seq, type } = event;
    switch (type) {
      case "turn/start":
        return { seq, type, turn: event.data.turn };
      case "turn/end":
        return { seq, type, turn: event.data.turn, reason: event.data.reason.kind };
      case "step/start":
      case "step/end":
      case "system/message":
      case "assistant/message":
        return { seq, type, turn: event.data.turn, step: event.data.step };
      case "request/header": {
        const { config, tools } = event.data.header;
        return {
          seq,
          type,
          provider: config.provider,
          model: config.model,
          tools: tools?.map((tool) => tool.name) ?? [],
        };
      }
      case "tool/call": {
        const { turn, step, callId, name } = event.data;
        calls.set(callId, name);
        const input =
          name === ORDER_TOOL
            ? orderInput.safeParse(parseToolJson(event.data.arguments)).data
            : undefined;
        return { seq, type, turn, step, callId, name, input: input ?? null };
      }
      case "tool/result": {
        const { turn, step, message, error } = event.data;
        const callId = message.toolCallId;
        const name = calls.get(callId) ?? null;
        const isError = message.isError === true;
        const text = message.content.find((block) => block.type === "text")?.text;
        const result =
          name === ORDER_TOOL && !isError && text !== undefined
            ? orderResult.safeParse(parseToolJson(text)).data
            : undefined;
        return {
          seq,
          type,
          turn,
          step,
          callId,
          name,
          isError,
          result: result ?? null,
          errorCode: error?.code ?? null,
        };
      }
      default:
        return undefined;
    }
  }

  return { project };
}

export type ProjectedEvent = Exclude<
  ReturnType<ReturnType<typeof createEventProjector>["project"]>,
  undefined
>;

export function summarizeEvents(events: RunResult["events"]) {
  const projector = createEventProjector();
  return events.map((event) => projector.project(event)).filter((event) => event !== undefined);
}
