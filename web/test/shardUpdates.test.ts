import { describe, expect, it } from 'vitest';
import { LiveSocket, type SocketLike } from '../src/net/liveSocket';
import { mergeUpdate, planUpdate } from '../src/net/pendingUpdate';
import type { ShardMeta } from '../src/net/api';

class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  onmessage: SocketLike['onmessage'] = null;
  closed = false;
  close() { this.closed = true; }
  send(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
}

const snapshot = { type: 'snapshot', version: '1', players: [], worlds: {}, markers: {} };
const shard = (x: number, z: number, etag = '"s"', count = 1): ShardMeta => ({ x, z, etag, count });

function open() {
  const events: unknown[][] = [];
  const ws = new FakeSocket();
  const live = new LiveSocket('ws://x', { mapUpdated: (...a) => events.push(a) }, () => ws);
  live.start();
  ws.send(snapshot);
  return { ws, events };
}
const update = (extra: Record<string, unknown> = {}) =>
  ({ type: 'map_updated', world: 'w', etag: '"e1"', generation: 1, superChunks: [[0, 0]], ...extra });

describe('map_updated shard fields', () => {
  it('passes shards and paletteEtag through', () => {
    const { ws, events } = open();
    ws.send(update({ shards: [shard(0, 0), shard(-1, 2, '"t"', 5)], paletteEtag: '"p"' }));
    expect(ws.closed).toBe(false);
    expect(events).toEqual([['w', '"e1"', 1, [[0, 0]], [shard(0, 0), shard(-1, 2, '"t"', 5)], '"p"']]);
  });

  it('keeps legacy events working without shard fields', () => {
    const { ws, events } = open();
    ws.send(update());
    expect(ws.closed).toBe(false);
    expect(events).toEqual([['w', '"e1"', 1, [[0, 0]], undefined, undefined]]);
  });

  it.each([
    ['non-array shards', { shards: {} }],
    ['fractional coordinate', { shards: [{ x: 0.5, z: 0, etag: '"s"', count: 1 }] }],
    ['unquoted etag', { shards: [{ x: 0, z: 0, etag: 's', count: 1 }] }],
    ['negative count', { shards: [{ x: 0, z: 0, etag: '"s"', count: -1 }] }],
    ['bad paletteEtag', { shards: [], paletteEtag: 'p' }],
  ])('treats %s as malformed and reconnects', (_name, extra) => {
    const { ws, events } = open();
    ws.send(update(extra));
    expect(ws.closed).toBe(true);
    expect(events).toEqual([]);
  });
});

describe('pending map update coalescing', () => {
  it('unions disjoint deltas, retaining the latest known palette and newest tag per shard', () => {
    let p = mergeUpdate(null, 'w', '"e1"', [[0, 0]], [shard(0, 0)], '"p1"');
    p = mergeUpdate(p, 'w', '"e2"', [[1, 0]], [shard(1, 0)], '"p2"');
    p = mergeUpdate(p, 'w', '"e3"', [], [shard(0, 0, '"s3"')]);
    expect(planUpdate(p, true)).toEqual({ kind: 'shards', etag: '"e3"', shards: [shard(0, 0, '"s3"'), shard(1, 0)], paletteEtag: '"p2"' });
    expect([...p.tags]).toEqual(['"e1"', '"e2"', '"e3"']);
  });

  it('a legacy event after shard events makes the sharded plan a conservative reset', () => {
    let p = mergeUpdate(null, 'w', '"e1"', [[0, 0]], [shard(0, 0)], '"p1"');
    p = mergeUpdate(p, 'w', '"e2"', [[1, 0]]);
    expect(planUpdate(p, true)).toMatchObject({ kind: 'reset', etag: '"e2"' });
  });

  it('a later shard delta cannot fill a legacy gap', () => {
    let p = mergeUpdate(null, 'w', '"e1"', [[0, 0]]);
    p = mergeUpdate(p, 'w', '"e2"', [[1, 0]], [shard(0, 0), shard(1, 0)]);
    expect(planUpdate(p, true)).toMatchObject({ kind: 'reset', etag: '"e2"' });
  });

  it('legacy clients accumulate coordinates and any coordinate-less event resets', () => {
    let p = mergeUpdate(null, 'w', '"e1"', [[0, 0]], [shard(0, 0)]);
    p = mergeUpdate(p, 'w', '"e2"', [[0, 0], [2, -3]]);
    expect(planUpdate(p, false)).toMatchObject({ kind: 'coords', etag: '"e2"', coords: [[0, 0], [2, -3]] });
    p = mergeUpdate(p, 'w', '"e3"', []);
    p = mergeUpdate(p, 'w', '"e4"', [[5, 5]]);
    expect(planUpdate(p, false)).toMatchObject({ kind: 'reset', etag: '"e4"' });
  });

  it('starts fresh for a different world', () => {
    const a = mergeUpdate(null, 'w', '"e1"', [[0, 0]]);
    const b = mergeUpdate(a, 'n', '"e9"', [[1, 1]], [shard(1, 1)]);
    expect(b.worldId).toBe('n');
    expect([...b.tags]).toEqual(['"e9"']);
    expect(planUpdate(b, false)).toMatchObject({ kind: 'coords', coords: [[1, 1]] });
  });
});
