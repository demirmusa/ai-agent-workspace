import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Server-Sent Events connections: a full state on connect, then every change as one `data:` message. Each connection
 * carries `T`, what its sender needs to know about the listener (state-stream.ts keeps who is listening).
 */
const SLOW_CLIENT_BYTES = 4_000_000, HEARTBEAT_MS = 15_000;
/** The `id:` line of a message; a message without one keeps the last id the client received. */
const eventId = (id: string | undefined): string => id === undefined ? '' : `id: ${id}\n`;

export class EventStreams<T> {
  private readonly streams = new Map<ServerResponse, T>();
  private heartbeat: NodeJS.Timeout | undefined;
  constructor(private readonly onDrop: (stream: ServerResponse, listener: T) => void) {}

  get size(): number { return this.streams.size; }
  listener(stream: ServerResponse): T | undefined { return this.streams.get(stream); }
  /** The open connections and their listeners. */
  entries(): IterableIterator<[ServerResponse, T]> { return this.streams.entries(); }

  /** `id` is the message's event id: a client that reconnects sends the last one it received back as `Last-Event-ID`. */
  open(request: IncomingMessage, response: ServerResponse, initial: unknown, listener: T, id?: string): void {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.write(`retry: 1500\n${eventId(id)}data: ${JSON.stringify(initial)}\n\n`);
    this.streams.set(response, listener);
    this.heartbeat ??= setInterval(() => {
      for (const stream of this.streams.keys()) this.write(stream, ': keepalive\n\n');
    }, HEARTBEAT_MS).unref();
    const drop = (): void => this.drop(response);
    request.once('close', drop); response.once('close', drop); response.once('error', drop);
  }

  /** Sends one event to the given connections (by default every one); one that cannot keep up is disconnected, reconnects and receives a fresh full state. */
  send(type: string, value: object, to: Iterable<ServerResponse> = this.streams.keys(), id?: string): void {
    if (!this.streams.size) return;
    let message: string | undefined;
    for (const stream of to) {
      if (!this.streams.has(stream)) continue;
      message ??= `${eventId(id)}data: ${JSON.stringify({ type, ...value })}\n\n`;
      this.write(stream, message);
    }
  }

  /** Closes one connection; an EventSource reconnects by itself. */
  end(stream: ServerResponse): void { this.drop(stream); stream.end(); }
  close(): void { for (const stream of this.streams.keys()) this.end(stream); }

  private write(stream: ServerResponse, message: string): void {
    if (stream.writableLength > SLOW_CLIENT_BYTES) this.end(stream); else stream.write(message);
  }

  private drop(stream: ServerResponse): void {
    const listener = this.streams.get(stream);
    if (!this.streams.delete(stream)) return;
    if (!this.streams.size) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
    this.onDrop(stream, listener!);
  }
}
