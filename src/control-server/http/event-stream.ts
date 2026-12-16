import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Server-Sent Events connections: a full state on connect, then every change as one `data:` message. Each connection
 * carries `T`, what its sender needs to know about the listener (state-stream.ts keeps who is listening).
 */
const SLOW_CLIENT_BYTES = 4_000_000, HEARTBEAT_MS = 15_000;

export class EventStreams<T> {
  private readonly streams = new Map<ServerResponse, { heartbeat: NodeJS.Timeout; listener: T }>();

  get size(): number { return this.streams.size; }
  /** The open connections and their listeners. */
  entries(): [ServerResponse, T][] { return [...this.streams].map(([stream, { listener }]) => [stream, listener]); }

  open(request: IncomingMessage, response: ServerResponse, initial: unknown, listener: T): void {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.write(`retry: 1500\ndata: ${JSON.stringify(initial)}\n\n`);
    const heartbeat = setInterval(() => { response.write(': keepalive\n\n'); }, HEARTBEAT_MS); heartbeat.unref();
    this.streams.set(response, { heartbeat, listener });
    const drop = (): void => this.drop(response);
    request.once('close', drop); response.once('close', drop); response.once('error', drop);
  }

  /** Sends one event to the given connections (by default every one); one that cannot keep up is disconnected, reconnects and receives a fresh full state. */
  send(type: string, value: object, to: Iterable<ServerResponse> = this.streams.keys()): void {
    if (!this.streams.size) return;
    const message = `data: ${JSON.stringify({ type, ...value })}\n\n`;
    for (const stream of to) {
      if (!this.streams.has(stream)) continue;
      if (stream.writableLength > SLOW_CLIENT_BYTES) this.end(stream); else stream.write(message);
    }
  }

  /** Closes one connection; an EventSource reconnects by itself. */
  end(stream: ServerResponse): void { this.drop(stream); stream.end(); }
  close(): void { for (const stream of [...this.streams.keys()]) this.end(stream); }

  private drop(stream: ServerResponse): void {
    const entry = this.streams.get(stream); if (!entry) return;
    clearInterval(entry.heartbeat); this.streams.delete(stream);
  }
}
