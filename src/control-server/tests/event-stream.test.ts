import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { EventStreams } from '../http/event-stream.js';

afterEach(() => { vi.useRealTimers(); });

function client() {
  const request = new EventEmitter() as IncomingMessage;
  const response = Object.assign(new EventEmitter(), { write: vi.fn(), writeHead: vi.fn(), end: vi.fn(), writableLength: 0 });
  return { request, response, stream: response as unknown as ServerResponse };
}

it('shares one heartbeat, drops slow readers and releases closed listeners once without a state change', () => {
  vi.useFakeTimers();
  const drop = vi.fn(), streams = new EventStreams<string>(drop);
  const a = client(), b = client();
  streams.open(a.request, a.stream, {}, 'a');
  streams.open(b.request, b.stream, {}, 'b');
  expect(vi.getTimerCount()).toBe(1);
  a.response.writableLength = Number.MAX_SAFE_INTEGER;
  vi.advanceTimersToNextTimer();
  expect(a.response.end).toHaveBeenCalledOnce();
  expect(b.response.write).toHaveBeenLastCalledWith(': keepalive\n\n');
  a.response.emit('close');
  b.request.emit('close');
  b.response.emit('close');
  expect(drop.mock.calls.map(([, listener]) => listener)).toEqual(['a', 'b']);
  expect(streams.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
