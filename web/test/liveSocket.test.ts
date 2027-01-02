import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveSocket, STABLE_CONNECTION_MS, type SocketLike } from '../src/net/liveSocket';

class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  onmessage: SocketLike['onmessage'] = null;
  close() {}
  snapshot() { this.onmessage?.({ data: JSON.stringify({ type: 'snapshot', version: '1', players: [], worlds: {}, markers: {} }) }); }
}

function connect(onConnect: (ws: FakeSocket) => void = () => {}) {
  const sockets: FakeSocket[] = [], resyncs: boolean[] = [];
  const live = new LiveSocket('ws://x', { snapshot: missed => resyncs.push(missed === true) }, () => {
    const ws = new FakeSocket();
    sockets.push(ws);
    queueMicrotask(() => onConnect(ws));
    return ws;
  });
  live.start();
  return { live, sockets, resyncs };
}

describe('live socket reconnects', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0.5); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('keeps backing off while the server drops every connection right after its snapshot', async () => {
    const { live, sockets, resyncs } = connect(ws => { ws.snapshot(); ws.onclose?.({}); });
    await vi.advanceTimersByTimeAsync(121_000);
    // 0, 1, 3, 7, 15, 31 s, then every 30 s: each attempt also costs a full map resync.
    expect(sockets).toHaveLength(9);
    expect(resyncs).toHaveLength(9);
    live.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(9);
  });

  it('starts over with the short delay once a connection has been stable', async () => {
    let drop = true;
    const { live, sockets } = connect(ws => { ws.snapshot(); if (drop) ws.onclose?.({}); });
    await vi.advanceTimersByTimeAsync(7000);
    expect(sockets).toHaveLength(4);
    drop = false;
    await vi.advanceTimersByTimeAsync(8000);
    expect(sockets).toHaveLength(5);
    expect(live.status).toBe('open');
    await vi.advanceTimersByTimeAsync(STABLE_CONNECTION_MS);
    sockets[4]!.onclose?.({});
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(6);
    // A deliberate stop after a stable connection does not inherit old failures either.
    await vi.advanceTimersByTimeAsync(STABLE_CONNECTION_MS);
    live.stop();
    drop = true;
    live.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(8);
    live.stop();
  });
});
