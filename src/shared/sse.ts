import type { SSEStreamingApi } from "hono/streaming";

/**
 * Serializes SSE writes onto one WritableStream writer and keeps the
 * connection alive with idle comments.
 *
 * The Web Streams writer rejects concurrent writes, so every write is chained
 * onto a single promise queue. Write failures (a client that disconnected)
 * are swallowed and mark the writer closed: a run keeps producing even when
 * nobody is reading, and later frames become no-ops.
 */
export class SseWriter {
  private readonly stream: SSEStreamingApi;
  private readonly heartbeatMs: number;
  private readonly timer: ReturnType<typeof setInterval>;
  private chain: Promise<unknown> = Promise.resolve();
  private terminated = false;
  private lastActivity = Date.now();

  constructor(stream: SSEStreamingApi, heartbeatMs = 15_000) {
    this.stream = stream;
    this.heartbeatMs = heartbeatMs;
    this.timer = setInterval(() => this.beat(), heartbeatMs);
  }

  get closed(): boolean {
    return this.terminated || this.stream.aborted || this.stream.closed;
  }

  /** Write one JSON-encoded `data:` frame. */
  frame(data: unknown): Promise<void> {
    return this.enqueue(() => this.stream.writeSSE({ data: JSON.stringify(data) }));
  }

  /** Write an SSE comment frame (keeps proxies from timing the stream out). */
  comment(text: string): Promise<void> {
    return this.enqueue(() => this.stream.write(`: ${text}\n\n`));
  }

  /** Stop the heartbeat and any further writes. */
  close(): void {
    this.terminated = true;
    clearInterval(this.timer);
  }

  private beat(): void {
    if (!this.closed && Date.now() - this.lastActivity >= this.heartbeatMs) {
      void this.comment("ping");
    }
  }

  private enqueue(task: () => Promise<unknown>): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.lastActivity = Date.now();
    const step = this.chain.then(task).catch(() => {
      this.terminated = true;
    });
    this.chain = step;
    return step.then(() => undefined);
  }
}
