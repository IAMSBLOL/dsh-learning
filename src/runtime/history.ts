import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatHistory, ChatHistoryMessage } from "../shared/contract.ts";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingPath(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { code?: unknown }).code === "ENOENT"
  );
}

async function readdirIfExists(dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error: unknown) {
    if (isMissingPath(error)) return undefined;
    throw error;
  }
}

/** All text blocks of a DSH message, excluding reasoning, tool calls and other blocks. */
function textContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Locate the newest plain JSONL generation of one DSH session.
 *
 * Layout: `<sessionsRoot>/<projectKey>/<sessionId>/session.v<N>.jsonl`.
 * We scan project directories instead of recomputing DSH's path encoding.
 */
async function findSessionLog(
  sessionsRoot: string,
  sessionId: string,
): Promise<string | undefined> {
  const projects = await readdirIfExists(sessionsRoot);
  if (projects === undefined) return undefined;
  let newest: { path: string; version: number } | undefined;
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const sessionDir = join(sessionsRoot, project.name, sessionId);
    const entries = await readdirIfExists(sessionDir);
    if (entries === undefined) continue;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = /^session\.v(\d+)\.jsonl$/.exec(entry.name);
      if (match === null) continue;
      const version = Number(match[1]);
      if (newest === undefined || version > newest.version) {
        newest = { path: join(sessionDir, entry.name), version };
      }
    }
  }
  return newest?.path;
}

/**
 * Rebuilds the visible chat transcript from the DSH session log.
 *
 * Only human `user/message` events (`source.kind === "user"`) and the text
 * blocks of `assistant/message` events are returned. System prompts, runtime
 * injections, reasoning, tool traffic and usage stay out. A missing log is an
 * existing session with no visible messages yet.
 */
export async function readChatHistory(
  sessionsRoot: string,
  sessionId: string,
): Promise<ChatHistory> {
  const logPath = await findSessionLog(sessionsRoot, sessionId);
  if (logPath === undefined) return { sessionId, title: null, messages: [] };

  const lines = (await readFile(logPath, "utf8")).split("\n");
  let lastContentLine = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]?.trim() !== "") {
      lastContentLine = index;
      break;
    }
  }

  let title: string | null = null;
  let currentTurn = 0;
  const messages: ChatHistoryMessage[] = [];

  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // A turn being appended right now can leave a half-written final line.
      if (index === lastContentLine) break;
      throw new Error("会话日志包含无法解析的行。");
    }
    if (!isRecord(event)) throw new Error("会话日志包含无法识别的行。");

    const { type, data } = event;
    if (type === "turn/start" && isRecord(data) && typeof data.turn === "number") {
      currentTurn = data.turn;
    } else if (type === "user/message" && isRecord(data)) {
      if (!isRecord(data.source) || data.source.kind !== "user" || currentTurn === 0) continue;
      const content = textContent(data.content);
      if (content.trim() === "") continue;
      messages.push({ role: "user", content, turn: currentTurn });
    } else if (type === "assistant/message" && isRecord(data) && isRecord(data.message)) {
      const content = textContent(data.message.content);
      if (content.trim() === "") continue;
      const turn = typeof data.turn === "number" ? data.turn : currentTurn;
      if (turn === 0) continue;
      messages.push({ role: "assistant", content, turn });
    } else if (type === "session/title" && isRecord(data) && typeof data.title === "string") {
      title = data.title;
    }
  }

  return { sessionId, title, messages };
}
