import { describe, expect, it, vi } from 'vitest';
import { createBridge, loadExtensions, type ExtensionDocument } from '../src/ext/bridge';
import { LayerStore } from '../src/ext/layers';
import { inRange, markerDistance, parseMarker, parseMarkerSets, safeIconUrl, type LineMarker, type ShapeMarker } from '../src/ext/markerSets';
import { drawVectors, projectPolygon, projectPolyline, shapeFillAlpha, SHAPE_FILL_FADE_END, SHAPE_FILL_FADE_START, SHAPE_FILL_MAX_ALPHA, type Clip, type VectorContext } from '../src/ext/vectorLayer';
import type { WorldMeta } from '../src/net/api';
import { LiveSocket, type SocketLike } from '../src/net/liveSocket';
import { Camera } from '../src/render/camera';
import { mat4, perspective, transformPoint } from '../src/render/math';

const BASE = 'https://map.example/atlas/';
const poi = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'poi', id, label: `P ${id}`, x: 0, y: 64, z: 0, ...extra });
const line = (extra: Record<string, unknown> = {}) => ({ type: 'line', id: 'l', label: 'Road', points: [[0, 64, 0], [100, 64, 0]], color: '#ff0000', ...extra });
const shape = (extra: Record<string, unknown> = {}) => ({
  type: 'shape', id: 's', label: 'Zone', polygon: [[0, 0], [10, 0], [10, 10]], minY: 60, maxY: 80, lineColor: '#fff', fillColor: 'rgba(0, 128, 255, 0.5)', ...extra,
});

describe('extension marker sets', () => {
  it('parses server sets, drops unsafe markers and resolves extension icons under a sub-path base', () => {
    const sets = parseMarkerSets([
      { id: 'roads', label: '道路', owner: 'road', sorting: 2, markers: [
        poi('ok', { iconUrl: '/api/v1/ext/road/icons/a.svg', detail: '<img src=x onerror=alert(1)>\nline 2' }),
        poi('js', { iconUrl: 'javascript:alert(1)' }),
        poi('http', { iconUrl: 'https://evil.example/a.png' }),
        poi('html', { iconUrl: 'data:text/html;base64,PHNjcmlwdD4=' }),
        poi('dots', { iconUrl: '/api/v1/ext/road/../secret.png' }),
        poi('bad id!'),
        poi('nan', { x: Number.NaN }),
        line({ color: 'red' }),
        shape({ maxY: 10 }),
        line({ id: 'l2', color: 'rgba(1, 2, 3, .5)', maxDistance: null }),
      ] },
      { id: '../evil', label: 'x', markers: [] },
      { id: 'roads', label: 'duplicate', markers: [] },
      'garbage',
    ], BASE);
    expect(sets.map(s => s.id)).toEqual(['roads']);
    const [set] = sets;
    expect(set!.markers.map(m => m.id)).toEqual(['ok', 'l2']);
    const ok = set!.markers[0]!;
    expect(ok.type === 'poi' && ok.iconUrl).toBe('https://map.example/atlas/api/v1/ext/road/icons/a.svg');
    expect(ok.detail).toBe('<img src=x onerror=alert(1)>\nline 2');
    expect(set!.markers[1]!.maxDistance).toBe(Infinity);
    expect(parseMarkerSets({ not: 'an array' }, BASE)).toEqual([]);
    expect(parseMarkerSets([{ id: 'blank', label: '   ', markers: [] }], BASE)).toEqual([]);
    const [keyed] = parseMarkerSets([{ id: 'k', label: 'K', markers: { a: poi('a'), wrong: poi('b') } }], BASE);
    expect(keyed!.markers.map(m => m.id)).toEqual(['a']);
  });

  it('accepts only image data URLs and same-origin extension paths as icons', () => {
    expect(safeIconUrl('data:image/png;base64,iVBORw0KGgo=', BASE)).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(safeIconUrl('data:image/svg+xml;base64,PHN2Zy8+', BASE)).not.toBeNull();
    for (const bad of ['data:image/svg+xml,<svg onload=alert(1)>', '//evil.example/a.png', '/assets/app.js', '/api/v1/ext/a//b.png', '/api/v1/ext/.x/a.png', 'api/v1/ext/a/b.png', 42])
      expect(safeIconUrl(bad, BASE)).toBeNull();
  });

  it('culls by camera distance: POI point, line and shape bounding boxes', () => {
    const p = parseMarker(poi('p', { minDistance: 10, maxDistance: 100 }), BASE)!;
    expect(inRange(p, [0, 64, 5])).toBe(false);
    expect(inRange(p, [0, 64, 50])).toBe(true);
    expect(inRange(p, [0, 64, 101])).toBe(false);
    const l = parseMarker(line({ maxDistance: 20 }), BASE) as LineMarker;
    expect(markerDistance(l, [50, 74, 0])).toBe(10);
    expect(inRange(l, [50, 74, 0])).toBe(true);
    expect(inRange(l, [50, 64, 30])).toBe(false);
    const s = parseMarker(shape(), BASE) as ShapeMarker;
    expect(markerDistance(s, [5, 70, 5])).toBe(0);
    expect(markerDistance(s, [5, 90, 5])).toBe(10);
  });
});

describe('vector layer projection', () => {
  // A toy perspective: depth d = p.z, w = d, z = d - 1, so the near plane (z = -w) sits at d = 0.5.
  const clip: Clip = p => [p[0], p[1], p[2] - 1, p[2]];
  it('projects polylines to CSS pixels and clips segments at the near plane', () => {
    expect(projectPolyline([[0, 0, 1], [1, 1, 1]], clip, 200, 100)).toEqual([[[100, 50], [200, 0]]]);
    const runs = projectPolyline([[0, 0, 1], [0, 0, -1], [-1, 0, -1], [-1, 0, 1]], clip, 200, 100);
    expect(runs).toHaveLength(2);
    expect(runs[0]![0]).toEqual([100, 50]);
    expect(runs[1]![1]).toEqual([0, 50]);
    expect(projectPolyline([[0, 0, -1], [1, 0, -2]], clip, 200, 100)).toEqual([]);
    expect(projectPolyline([[0, 0, 1], [1, 0, 1]], () => null, 200, 100)).toEqual([]);
  });

  it('clips polygons that cross the near plane and drops ones fully behind', () => {
    expect(projectPolygon([[0, 0, 1], [1, 0, 1], [1, 1, 1]], clip, 200, 100)).toHaveLength(3);
    expect(projectPolygon([[0, 0, 1], [1, 0, 1], [1, 1, -1]], clip, 200, 100)).toHaveLength(4);
    expect(projectPolygon([[0, 0, -1], [1, 0, -1], [1, 1, -1]], clip, 200, 100)).toBeNull();
  });

  it('cuts exactly at the renderer near plane of a real perspective matrix', () => {
    const proj = perspective(mat4(), Math.PI / 3, 2, 1, 100);
    const real: Clip = p => transformPoint(proj, p);
    const screenOf = (p: [number, number, number]) => { const c = transformPoint(proj, p); return [(c[0] / c[3] + 1) * 100, (1 - c[1] / c[3]) * 50]; };
    // Between the eye and the near plane: the terrain renderer draws nothing there, neither do we.
    expect(projectPolyline([[0, 0, -0.2], [0, 0, -0.8]], real, 200, 100)).toEqual([]);
    const [run] = projectPolyline([[1, 0, -0.5], [1, 0, -10]], real, 200, 100);
    expect(run![0]![0]).toBeCloseTo(screenOf([1, 0, -1])[0]!, 3);
    expect(run![1]![0]).toBeCloseTo(screenOf([1, 0, -10])[0]!, 3);
    expect(projectPolygon([[0, 0, -0.5], [1, 0, -5], [-1, 0, -5]], real, 200, 100)).toHaveLength(4);
  });

  it('draws lines and boxed shapes with their own styles on a DPR-scaled context', () => {
    const calls: string[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, k: string) => t[k] ?? ((...a: unknown[]) => { calls.push(`${k}(${a.join(',')})`); }),
      set: (t, k: string, v) => { t[k] = v; calls.push(`${k}=${v}`); return true; },
    }) as unknown as VectorContext;
    const l = parseMarker(line({ points: [[0, 0, 1], [0.5, 0.5, 1]], alpha: 0.5, lineWidth: 3 }), BASE) as LineMarker;
    const s = parseMarker(shape({ polygon: [[0, 1], [0.5, 1], [0.5, 2]], minY: 0, maxY: 0.5 }), BASE) as ShapeMarker;
    const hidden = parseMarker(line({ id: 'behind', points: [[0, 0, -1], [1, 0, -1]] }), BASE) as LineMarker;
    expect(drawVectors(ctx, [l, s, hidden], clip, 200, 100, 2)).toBe(2);
    expect(calls[0]).toBe('setTransform(2,0,0,2,0,0)');
    expect(calls).toContain('strokeStyle=#ff0000');
    expect(calls).toContain('globalAlpha=0.5');
    expect(calls).toContain('lineWidth=3');
    expect(calls).toContain('fillStyle=rgba(0, 128, 255, 0.5)');
    expect(calls.filter(c => c === 'fill()')).toHaveLength(2); // bottom and top faces
    expect(calls.filter(c => c === 'stroke()')).toHaveLength(4); // line, bottom, top, vertical edges
  });

  it('caps polygon fill opacity and fades it out completely when zoomed in close', () => {
    expect([SHAPE_FILL_MAX_ALPHA, SHAPE_FILL_FADE_START, SHAPE_FILL_FADE_END]).toEqual([0.06, 800, 2000]);
    expect(shapeFillAlpha(1, 1100)).toBeCloseTo(0.06 * 0.15625, 8);
    expect(shapeFillAlpha(1, 1700)).toBeCloseTo(0.06 * 0.84375, 8);
    expect(shapeFillAlpha(0, 3000)).toBe(0);
    expect(shapeFillAlpha(0.35, null)).toBe(SHAPE_FILL_MAX_ALPHA);
    expect(shapeFillAlpha(0.03, null)).toBe(0.03);
    expect(shapeFillAlpha(0.35, 200)).toBe(0);
    expect(shapeFillAlpha(0.35, SHAPE_FILL_FADE_START)).toBe(0);
    const mid = shapeFillAlpha(0.35, (SHAPE_FILL_FADE_START + SHAPE_FILL_FADE_END) / 2);
    expect(mid).toBeCloseTo(SHAPE_FILL_MAX_ALPHA * 0.5, 5);
    expect(shapeFillAlpha(0.35, SHAPE_FILL_FADE_END)).toBe(SHAPE_FILL_MAX_ALPHA);
    expect(shapeFillAlpha(0.35, 5000)).toBe(SHAPE_FILL_MAX_ALPHA);

    const runAt = (eyeY: number) => {
      const calls: string[] = [];
      const ctx = new Proxy({} as Record<string, unknown>, {
        get: (t, k: string) => t[k] ?? ((...a: unknown[]) => { calls.push(`${k}(${a.join(',')})`); }),
        set: (t, k: string, v) => { t[k] = v; calls.push(`${k}=${v}`); return true; },
      }) as unknown as VectorContext;
      const s = parseMarker(shape({ polygon: [[0, 1], [0.5, 1], [0.5, 2]], minY: 0, maxY: null, fillAlpha: 0.35 }), BASE) as ShapeMarker;
      drawVectors(ctx, [s], clip, 200, 100, 1, [0, eyeY, 0]);
      return calls;
    };
    const closeCalls = runAt(400);
    expect(closeCalls.filter(c => c === 'fill()')).toHaveLength(0);
    expect(closeCalls.filter(c => c === 'stroke()')).toHaveLength(1);
    const highCalls = runAt(2500);
    expect(highCalls.filter(c => c === 'fill()')).toHaveLength(1);
    expect(highCalls).toContain(`globalAlpha=${SHAPE_FILL_MAX_ALPHA}`);
  });
});

describe('layer store', () => {
  const server = [{ id: 'roads', label: '道路', markers: [poi('a')] }, { id: 'rails', label: '铁路', defaultHidden: true, sorting: -1, markers: [] }];

  it('keeps client layers apart from server refreshes and remembers toggles', () => {
    const store = new LayerStore(BASE);
    store.setWorld('world');
    expect(store.setServer('nether', server)).toBe(false);
    expect(store.setServer('world', server)).toBe(true);
    store.addClient('biomes', { label: '群系', markers: { b: poi('b') }, sorting: 5 });
    store.addClient('nether-only', { label: '下界', world: 'nether', markers: [] });
    expect(store.layers().map(l => [l.key, l.visible])).toEqual([['server:rails', false], ['server:roads', true], ['client:biomes', true]]);

    store.setVisible('server:roads', false);
    const v = store.version;
    store.setServer('world', [server[0]]); // marker_sets_updated refresh
    expect(store.version).toBeGreaterThan(v);
    expect(store.layers().map(l => [l.key, l.visible])).toEqual([['server:roads', false], ['client:biomes', true]]);

    store.setWorld('nether');
    expect(store.layers().map(l => l.key)).toEqual(['client:nether-only', 'client:biomes']);
    store.removeClient('biomes');
    expect(store.layers().map(l => l.key)).toEqual(['client:nether-only']);
    expect(() => store.addClient('bad id', { label: 'x', markers: [] })).toThrow(TypeError);
    expect(() => store.addClient('x', null as never)).toThrow(TypeError);
  });
});

describe('window.yuiAtlas bridge', () => {
  const worlds = [{ id: 'world' }, { id: 'nether' }] as WorldMeta[];
  const setup = () => {
    const camera = new Camera();
    const layers = new LayerStore(BASE);
    let current = 'world';
    const selected: string[] = [];
    const root = {} as HTMLElement;
    const ext = createBridge({
      camera, layers, world: () => current, worlds: () => worlds,
      select: id => { selected.push(id); current = id; },
      project: p => [p[0], p[2]], overlayRoot: () => root,
    });
    return { camera, layers, ext, selected, root };
  };

  it('exposes a frozen, versioned API over camera, worlds and client layers', () => {
    const { camera, layers, ext, selected, root } = setup();
    const b = ext.bridge;
    expect(b.version).toBe(1);
    expect(Object.isFrozen(b)).toBe(true);
    expect(b.getWorld()).toBe('world');
    expect(b.getWorlds().map(w => w.id)).toEqual(['world', 'nether']);
    camera.jumpTo([10, 70, -5], 200);
    expect(b.getCamera()).toMatchObject({ mode: 'orbit', x: 10, y: 70, z: -5, distance: 200 });
    expect(b.getCamera().pitch).toBeCloseTo(camera.pitch * 180 / Math.PI);
    b.flyTo(100, 64, 100, 50);
    expect(camera.goal.target).toEqual([10, 70, -5]);
    camera.update(performance.now() + 5000);
    expect(camera.target).toEqual([100, 64, 100]);
    expect(() => b.flyTo(Number.NaN, 0, 0)).toThrow(TypeError);
    b.selectWorld('missing'); b.selectWorld('world'); b.selectWorld('nether');
    expect(selected).toEqual(['nether']);
    expect(b.project(1, 2, 3)).toEqual([1, 3]);
    expect(b.project(Number.NaN, 2, 3)).toBeNull();
    expect(b.getOverlayRoot()).toBe(root);
    b.addClientLayer('explore', { label: '结构', markers: [poi('x')] });
    expect(layers.layers().map(l => l.key)).toEqual(['client:explore']);
    b.removeClientLayer('explore');
    expect(layers.layers()).toEqual([]);
  });

  it('delivers events, isolates throwing listeners and replays ready to late subscribers', async () => {
    const { ext } = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: unknown[] = [];
    ext.bridge.on('worldChanged', () => { throw new Error('boom'); });
    const off = ext.bridge.on('worldChanged', id => seen.push(id));
    expect(ext.listening('cameraMove')).toBe(false);
    ext.emit('worldChanged', 'nether');
    off();
    ext.emit('worldChanged', 'world');
    expect(seen).toEqual(['nether']);
    expect(err).toHaveBeenCalledTimes(2);
    ext.emit('ready'); ext.emit('ready');
    const ready = vi.fn();
    ext.bridge.on('ready', ready);
    await Promise.resolve();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(ext.bridge);
    expect(() => ext.bridge.on('nope' as never, () => {})).toThrow(TypeError);
    err.mockRestore();
  });

  it('delivers events emitted from inside a listener in order to every listener', () => {
    const { ext } = setup();
    const a: unknown[] = [], b: unknown[] = [];
    ext.bridge.on('worldChanged', id => { a.push(id); if (id === 'B') ext.emit('worldChanged', 'C'); });
    ext.bridge.on('worldChanged', id => b.push(id));
    ext.emit('worldChanged', 'B');
    expect(a).toEqual(['B', 'C']);
    expect(b).toEqual(['B', 'C']);
  });
});

describe('extension loader', () => {
  const fakeDoc = () => {
    const added: Record<string, unknown>[] = [];
    const doc: ExtensionDocument = {
      createElement: tag => ({ tagName: tag, dataset: {} }) as unknown as HTMLScriptElement,
      head: { append: n => { added.push(n as unknown as Record<string, unknown>); } },
    };
    return { doc, added };
  };
  const respond = (body: unknown, status = 200) => vi.fn(async (_url: string) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

  it('loads same-origin extension styles then scripts once, under the page base', async () => {
    const fetchFn = respond({
      scripts: ['/api/v1/ext/road/main.js', '/api/v1/ext/road/main.js', 'https://evil.example/x.js', '//evil.example/x.js',
        '/api/v1/ext/../x.js', '/assets/app.js', 'javascript:alert(1)', 7, '/api/v1/ext/biome/ui/panel.js'],
      styles: ['/api/v1/ext/road/main.css', 'data:text/css,body{}'],
    });
    const { doc, added } = fakeDoc();
    const loaded = new Set<string>();
    expect(await loadExtensions(fetchFn, BASE, doc, loaded)).toBe(3);
    expect(fetchFn.mock.calls[0]![0]).toBe('https://map.example/atlas/api/v1/ext/manifest.json');
    expect(added.map(n => [n.tagName, n.src ?? n.href])).toEqual([
      ['link', 'https://map.example/atlas/api/v1/ext/road/main.css'],
      ['script', 'https://map.example/atlas/api/v1/ext/road/main.js'],
      ['script', 'https://map.example/atlas/api/v1/ext/biome/ui/panel.js'],
    ]);
    expect(added[1]!.async).toBe(false);
    expect(added[0]!.rel).toBe('stylesheet');
    expect(await loadExtensions(fetchFn, BASE, doc, loaded)).toBe(0);
    expect(added).toHaveLength(3);
  });

  it('skips silently when the manifest is missing or not JSON (static hosting)', async () => {
    const { doc, added } = fakeDoc();
    expect(await loadExtensions(respond('', 404), BASE, doc, new Set())).toBe(0);
    expect(await loadExtensions(respond('<!doctype html>'), BASE, doc, new Set())).toBe(0);
    expect(await loadExtensions(vi.fn(async () => { throw new TypeError('offline'); }), BASE, doc, new Set())).toBe(0);
    expect(await loadExtensions(respond('null'), BASE, doc, new Set())).toBe(0);
    expect(added).toEqual([]);
  });
});

describe('live socket marker_sets_updated', () => {
  it('forwards the world to the handler only after the snapshot', () => {
    const seen: string[] = [];
    const socket = { onopen: null, onclose: null, onerror: null, onmessage: null, close() {} } as SocketLike;
    const live = new LiveSocket('ws://x', { markerSets: w => seen.push(w) }, () => socket);
    live.start();
    const send = (msg: unknown) => socket.onmessage!({ data: JSON.stringify(msg) });
    live.dispatch({ type: 'marker_sets_updated', world: 'early' });
    send({ type: 'snapshot', version: '1', players: [], worlds: {}, markers: {} });
    send({ type: 'marker_sets_updated', world: 'world' });
    expect(seen).toEqual(['world']);
    expect(live.status).toBe('open');
  });
});
