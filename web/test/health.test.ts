import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerStore } from '../src/ext/layers';
import { safeLink } from '../src/ext/markerSets';
import { Api } from '../src/net/api';
import { LiveSocket, type SocketLike } from '../src/net/liveSocket';
import { HEALTH_LAYER, headline, healthLevel, LEVEL_COLOR, MAX_REGION_ROWS, parseHealth, regionLayer, regionRows, type ServerHealth } from '../src/ui/health';
import { setLocale } from '../src/ui/i18n';

const region = (extra: Record<string, unknown> = {}) => ({
  world: 'world', worldName: '主世界', centerX: 0, centerZ: 0, minX: -512, maxX: 511, minZ: -512, maxZ: 511,
  tps: 20, mspt: 12.4, utilisation: 0.25, chunks: 400, players: 2, entities: 320, ...extra,
});
const report = (extra: Record<string, unknown> = {}) => ({
  folia: true, regionCount: 12, onlinePlayers: 10, totalChunks: 3400, totalEntities: 5200, maxThreads: 16, totalUtil: 0.42, overallPercent: 2.63,
  globalTps: 20, globalMspt: 1.2, minTps: 19.9, medianTps: 20, maxTps: 20, minMspt: 0.1, medianMspt: 1.8, maxMspt: 12.4,
  sampledAtMs: 1_700_000_000_000, regions: [region()], ...extra,
});
const parsed = (extra?: Record<string, unknown>): ServerHealth => parseHealth(report(extra))!;
afterEach(() => setLocale('zh-CN', null));

describe('health report', () => {
  it('uses the three agreed levels at their exact limits', () => {
    const cases: [number, number, string][] = [[19, 25, 'ok'], [20, 25.1, 'warn'], [18.9, 1, 'warn'], [15, 80, 'warn'], [10, 50, 'warn'], [14.9, 50.1, 'err']];
    for (const [tps, mspt, level] of cases) expect(healthLevel(tps, mspt), `${tps}/${mspt}`).toBe(level);
  });

  it('shows the slowest region on Folia and the global tick elsewhere', () => {
    expect(headline(parsed())).toEqual({ tps: 19.9, mspt: 1.8, level: 'ok' });
    expect(headline(parsed({ folia: false, globalTps: 14, globalMspt: 70, regions: [] }))).toEqual({ tps: 14, mspt: 70, level: 'err' });
  });

  it('treats sampledAtMs 0 as waiting instead of showing placeholder figures', () => {
    expect(headline(parsed({ sampledAtMs: 0 }))).toBeNull();
    expect(headline(null)).toBeNull();
  });

  it('drops malformed regions, regions of a non-Folia report and malformed reports', () => {
    expect(parsed({ regions: [region(), region({ minX: 'a' }), region({ maxZ: -9999 }), null, region({ world: '' })] }).regions).toHaveLength(1);
    expect(parsed({ folia: false }).regions).toEqual([]);
    for (const bad of [null, [], 'x', {}, { ...report(), folia: 1 }, { ...report(), globalTps: null }]) expect(parseHealth(bad)).toBeNull();
  });

  it('lists the current world first, then by thread load, 24 at most', () => {
    const h = parsed({ regions: [region({ world: 'nether', utilisation: 0.9 }), region({ utilisation: 0.1 }), region({ utilisation: 0.5 })] });
    expect(regionRows(h, 'world').map(r => [r.world, r.utilisation])).toEqual([['world', 0.5], ['world', 0.1], ['nether', 0.9]]);
    expect(regionRows(parsed({ regions: Array.from({ length: 40 }, (_, i) => region({ centerX: i })) }), 'world')).toHaveLength(MAX_REGION_ROWS);
  });
});

describe('region layer', () => {
  const store = (h: ServerHealth, players = true) => {
    const layers = new LayerStore('https://map.example/');
    layers.setWorld('world');
    layers.addClient(HEALTH_LAYER, regionLayer(h, 'world', players));
    return layers.layers()[0]!;
  };

  it('outlines the block bounds of the current world in the level colour, accepted by the marker validation', () => {
    const h = parsed({ regions: [region(), region({ centerX: 2000, tps: 16 }), region({ centerX: -3000, tps: 5, mspt: 200 }), region({ world: 'nether' })] });
    const { set, visible } = store(h);
    expect(visible).toBe(true);
    expect(set).toMatchObject({ toggleable: false, world: 'world', label: '活跃区域' });
    expect(set.markers).toHaveLength(3);
    expect(set.markers.map(m => m.type === 'shape' && m.lineColor)).toEqual([LEVEL_COLOR.ok, LEVEL_COLOR.warn, LEVEL_COLOR.err]);
    expect(LEVEL_COLOR).toEqual({ ok: '#10b981', warn: '#f59e0b', err: '#ef4444' });
    const m = set.markers[0]!;
    expect(m).toMatchObject({ polygon: [[-512, -512], [512, -512], [512, 512], [-512, 512]], fillAlpha: 0.2, listed: false });
    expect(m.detail).toBe('TPS 20.0 · MSPT 12.4\n线程占用 25.0%\n玩家 2 · 区块 400 · 实体 320\nX -512 ~ 511 · Z -512 ~ 511');
  });

  it('does not mention players while they are switched off, and follows the language', () => {
    setLocale('en', null);
    const { set } = store(parsed(), false);
    expect(set.label).toBe('Active regions');
    expect(set.markers[0]!.detail).toContain('\nChunks 400 · Entities 320\n');
  });
});

describe('transport', () => {
  it('delivers snapshot.health and server_health, and never drops the connection over a bad report', () => {
    const seen: unknown[] = [], close = vi.fn();
    const socket = { onopen: null, onclose: null, onerror: null, onmessage: null, close } as SocketLike;
    const live = new LiveSocket('ws://x', { health: h => seen.push(h) }, () => socket);
    live.start();
    const send = (msg: unknown) => socket.onmessage!({ data: JSON.stringify(msg) });
    send({ type: 'snapshot', version: '1', players: [], worlds: {}, markers: {}, health: { a: 1 } });
    send({ type: 'server_health', health: { a: 2 } });
    send({ type: 'server_health' });
    expect(seen).toEqual([{ a: 1 }, { a: 2 }, undefined]);
    expect(live.status).toBe('open');
    expect(close).not.toHaveBeenCalled();
    live.stop();
  });

  it('requests /health without any cache', async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(report()));
    await new Api('https://map.example/atlas/', fetchFn).health();
    expect(fetchFn.mock.calls[0]![0]).toBe('https://map.example/atlas/api/v1/health');
    expect(fetchFn.mock.calls[0]![1]).toMatchObject({ cache: 'no-store' });
  });
});

it('accepts only plain http(s) popup links', () => {
  expect(safeLink('https://wiki.example/a?b=1#c')).toBe('https://wiki.example/a?b=1#c');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', '/local', 'https://', 'http:\\\\evil', 'https://user:pw@evil.example/', 'https://a b', null])
    expect(safeLink(bad), String(bad)).toBeNull();
});
