import { describe, expect, it, vi } from 'vitest';
import { LayerStore } from '../src/ext/layers';
import { ExtOverlay } from '../src/ext/overlay';
import { Camera } from '../src/render/camera';
import { Hud } from '../src/ui/hud';
import { setLocale } from '../src/ui/i18n';
import { DEFAULT_FEATURES } from '../src/ui/settings';
import { markerSync } from '../src/ext/markerSync';
import { MapUpdates } from '../src/net/mapUpdates';
import { initRenderer } from '../src/render/renderer';
import { fakeGl } from './fakeGl';

function stubHudPage() {
  class Element extends EventTarget {
    dataset: Record<string, string> = {};
    hidden = true;
    style: Record<string, string> = {};
    textContent = '';
    focus = vi.fn();
    after() {}
    setAttribute() {}
    replaceChildren() {}
    remove = vi.fn();
    closest() { return null; }
    append(..._nodes: unknown[]) {}
    removeAttribute() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getContext() { return null; }
  }
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  vi.stubGlobal('document', Object.assign(new Element(), {
    documentElement: new Element(), getElementById: get, createElement: () => new Element(),
  }));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, matchMedia: () => ({ matches: false }) }));
  return get;
}

it('ignores unloaded coordinates, then copies the displayed XYZ without camera height and returns focus to the map', async () => {
  vi.useFakeTimers();
  try {
    const get = stubHudPage();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const camera = new Camera();
    const hud = new Hud(camera, { copy: vi.fn(), world: vi.fn(), spawn: vi.fn() });
    const click = () => get('copy-coords').dispatchEvent(new Event('click'));
    click();
    expect(writeText).not.toHaveBeenCalled();
    expect(get('toast').hidden).toBe(true);

    camera.target = [12790.9, 272.5, -63254.1];
    hud.update(120, () => ({ macro: 0, detail: 0 }), () => null, false);
    camera.target = [0, 64, 0]; // The next HUD refresh has not happened yet.
    get('map').focus.mockClear();
    click();
    expect(get('map').focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('12790 272 -63255');
    await vi.advanceTimersByTimeAsync(0);
    expect(get('toast').textContent).toBe('已复制坐标 12790 272 -63255');
    hud.dispose();
    click();
    expect(writeText).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('stops HUD callbacks and clears transient feedback without unmounting page extensions on GL loss', async () => {
  vi.useFakeTimers();
  try {
    const get = stubHudPage();
    const copy = vi.fn(async () => {});
    const hud = new Hud(new Camera(), { copy, world: vi.fn(), spawn: vi.fn() });
    const overlay = new ExtOverlay(new LayerStore('https://example.org/'), vi.fn());
    get('copy').dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(get('copy').dataset.done).toBe('true');
    expect(get('toast').hidden).toBe(false);
    hud.dispose();
    overlay.dispose();
    expect(get('copy').dataset.done).toBe('false');
    expect(get('toast').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(overlay.root.remove).not.toHaveBeenCalled();
    get('copy').dispatchEvent(new Event('click'));
    expect(copy).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('applies module switches, asks for health once and follows language and connection changes', async () => {
  const get = stubHudPage();
  try {
    let online = true;
    vi.stubGlobal('navigator', { get onLine() { return online; } });
    const report = { folia: true, sampledAtMs: 1, globalTps: 20, globalMspt: 1, minTps: 16, medianMspt: 30, regions: [] };
    const fetch = vi.fn(async () => report), layer = vi.fn(), copyFn = vi.fn();
    const hud = new Hud(new Camera(), { copy: copyFn, world: vi.fn(), spawn: vi.fn(), health: { fetch, layer, go: vi.fn() } });
    hud.configure({ ...DEFAULT_FEATURES, globalSearch: false, themeToggle: false, players: false, stats: false, coordsCopy: false });
    expect(['global-search', 'theme-toggle', 'lang-toggle', 'show-players-row', 'show-markers-row', 'stats', 'players-tab', 'markers-tab', 'health-pill'].map(id => get(id).hidden))
      .toEqual([true, true, false, true, false, true, true, false, true]);
    expect((get('copy-coords') as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(get('coord-badge').dataset.altitude).toBe('false');
    get('health-pill').dispatchEvent(new Event('click'));
    expect(fetch).not.toHaveBeenCalled(); // monitoring is off

    hud.configure({ ...DEFAULT_FEATURES, healthMonitor: true, altitude: true });
    expect(get('global-search').hidden).toBe(false);
    expect(get('health-pill').hidden).toBe(false);
    expect(get('health-pill').dataset.level).toBe('waiting');
    expect(get('health-note').textContent).toBe('等待性能数据…');
    const open = () => get('health-pill').dispatchEvent(new Event('click'));
    open(); open();
    await new Promise(r => setTimeout(r, 0));
    open();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(get('health-pill').dataset.level).toBe('warn');
    expect(get('health-title').textContent).toBe('Folia 性能');
    expect(get('health-regions').hidden).toBe(false);
    hud.healthReport({ ...report, folia: false });
    expect(get('health-regions').hidden).toBe(true);
    expect(get('health-note').textContent).toBe('非 Folia 模式，仅显示全局性能');
    expect(layer).not.toHaveBeenCalled();

    hud.status('connecting'); expect(get('sync').textContent).toBe('连接中…');
    hud.status('open'); hud.status('closed'); expect(get('sync').textContent).toBe('重连中…');
    setLocale('en', null);
    expect(get('sync').textContent).toBe('Reconnecting…');
    expect(get('health-note').textContent).toBe('Non-Folia server: showing global metrics only');
    expect(document.title).toBe('YuiAtlas 3D Map');
    online = false;
    window.dispatchEvent(new Event('offline'));
    expect(get('sync').textContent).toBe('Offline');
    hud.dispose();
  } finally {
    setLocale('zh-CN', null);
    vi.unstubAllGlobals();
  }
});

it('does not repeat a failed health request until monitoring is switched on again', async () => {
  const get = stubHudPage(), warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const fetch = vi.fn(async () => { throw new Error('down'); });
    const hud = new Hud(new Camera(), { copy: vi.fn(), world: vi.fn(), spawn: vi.fn(), health: { fetch, layer: vi.fn(), go: vi.fn() } });
    const open = async () => { get('health-pill').dispatchEvent(new Event('click')); await new Promise(r => setTimeout(r, 0)); };
    hud.configure({ ...DEFAULT_FEATURES, healthMonitor: true });
    await open(); await open();
    expect(fetch).toHaveBeenCalledTimes(1);
    hud.configure(DEFAULT_FEATURES);
    hud.configure({ ...DEFAULT_FEATURES, healthMonitor: true });
    await open();
    expect(fetch).toHaveBeenCalledTimes(2);
    hud.dispose();
  } finally { warn.mockRestore(); vi.unstubAllGlobals(); }
});

it('opens listed extension markers of any type by id, links included, and forgets removed ones', () => {
  stubHudPage();
  try {
    const store = new LayerStore('https://example.org/'), listed = vi.fn();
    store.setWorld('world');
    const poi = { type: 'poi', id: 'p', label: 'Station', x: 1.5, y: 64, z: -2.5, detail: 'See https://wiki.example/p.' };
    const zone = { type: 'shape', id: 'z', label: 'Zone', polygon: [[0, 0], [10, 0], [10, 10]], minY: 60, lineColor: '#fff', fillColor: '#fff', link: 'javascript:alert(1)' };
    store.addClient('ext', { label: 'Ext', toggleable: false, markers: [poi, zone] });
    const overlay = new ExtOverlay(store, listed);
    expect(overlay.openById('client:ext/p')).toBe(true);
    expect(overlay.openById('client:ext/z')).toBe(true);
    expect(overlay.listed().map(m => m.id)).toEqual(['ext:client:ext/p', 'ext:client:ext/z']);
    const before = overlay.listed();
    store.addClient('other', { label: 'Other', toggleable: false, markers: [{ ...poi, listed: false }] });
    expect(overlay.openById('client:other/p')).toBe(true);
    expect(overlay.listed()).toBe(before); // unchanged places keep the index
    expect(listed).toHaveBeenCalledTimes(1);
    // A marker visible from close by only still shows its details when it was asked for.
    store.addClient('near', { label: 'Near', toggleable: false, markers: [{ ...poi, id: 'n', listed: false, maxDistance: 5 }] });
    const popup = (overlay as unknown as { popup: { hidden: boolean } }).popup;
    expect(overlay.openById('client:near/n')).toBe(true);
    overlay.update(new Camera(), () => null, () => [10, 10], 100, 100);
    expect(popup.hidden).toBe(false);
    store.removeClient('ext');
    expect(overlay.openById('client:ext/p')).toBe(false);
    overlay.dispose();
  } finally { vi.unstubAllGlobals(); }
});

describe('per-world publications', () => {
  it('postpones single-file reloads after a full change and cancels the timer on disposal', async () => {
    vi.useFakeTimers();
    try {
      const mapUpdated = vi.fn(async () => {});
      const client = { state: 'ready' as const, sharded: false, etag: '"0"', open: vi.fn(), mapUpdated, updateShards: vi.fn() };
      const queue = new MapUpdates('world', client, vi.fn(), vi.fn());
      queue.changed(false);
      queue.queue('"1"', []);
      await vi.advanceTimersByTimeAsync(20_000);
      queue.changed(false);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(mapUpdated).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mapUpdated).toHaveBeenCalledTimes(1);
      queue.queue('"2"', []);
      queue.dispose();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mapUpdated).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('waits for the first view, then serializes bursts and discards obsolete follow-ups on disposal', async () => {
    const runs: (() => void)[] = [];
    const updateShards = vi.fn(() => new Promise<void>(resolve => runs.push(resolve)));
    const client = { state: 'ready' as const, sharded: true, etag: '"0"', open: vi.fn(), mapUpdated: vi.fn(), updateShards };
    const queue = new MapUpdates('world', client, vi.fn(), vi.fn());
    const a = { x: 1, z: 1, count: 1, etag: '"a"' };
    const b = { ...a, etag: '"b"' };
    queue.queue('"1"', [], [a]);
    queue.queue('"2"', [], [b]);
    expect(updateShards).not.toHaveBeenCalled();
    queue.settle();
    expect(updateShards).toHaveBeenCalledWith('"2"', [b], undefined);
    queue.queue('"3"', [], [a]);
    queue.changed(false);
    expect(updateShards).toHaveBeenCalledTimes(1);
    runs.shift()!();
    await Promise.resolve(); await Promise.resolve();
    expect(updateShards).toHaveBeenLastCalledWith('"3"', [a], undefined);
    queue.queue('"4"', [], [b]);
    queue.dispose();
    runs.shift()!();
    await Promise.resolve(); await Promise.resolve();
    expect(updateShards).toHaveBeenCalledTimes(2);
  });

  it('drops late marker results and cancels a queued refresh when leaving a world', async () => {
    const abort = new AbortController();
    const api = { markerSets: vi.fn(async () => ({})) };
    const layers = { setServer: vi.fn(() => true) };
    const refresh = markerSync(api, layers, 'one', abort.signal);
    const first = refresh();
    void refresh();
    abort.abort();
    await first;
    expect(layers.setServer).not.toHaveBeenCalled();
    expect(api.markerSets).toHaveBeenCalledTimes(1);
  });
});

describe('WebGL ownership', () => {
  const canvas = {} as HTMLCanvasElement;
  it('releases previously linked programs and partial shaders if a later shader fails', () => {
    const fake = fakeGl();
    let count = 0;
    const gl = new Proxy(fake.gl, { get(target, key) {
      return key === 'getShaderParameter' ? () => ++count < 4 : Reflect.get(target, key);
    } });
    expect(() => initRenderer(canvas, gl)).toThrow();
    expect(fake.count('createProgram')).toBe(2);
    expect(fake.count('deleteProgram')).toBe(2);
    expect(fake.count('deleteShader')).toBe(4);
  });

  it('releases a failed upload immediately and all remaining resources exactly once', () => {
    const fake = fakeGl();
    let fail = false;
    const gl = new Proxy(fake.gl, { get(target, key) {
      if (fail && key === 'texImage2D') return () => { throw new Error('upload'); };
      return Reflect.get(target, key);
    } });
    const renderer = initRenderer(canvas, gl);
    const before = fake.count('deleteTexture');
    fail = true;
    expect(() => renderer.putOverview('tile', {} as TexImageSource, 0, 0, 1)).toThrow('upload');
    expect(fake.count('deleteTexture')).toBe(before + 1);
    renderer.dispose();
    renderer.dispose();
    for (const kind of ['Texture', 'Framebuffer', 'Program', 'Buffer', 'VertexArray']) {
      expect(fake.count('delete' + kind), kind).toBe(fake.count('create' + kind));
    }
  });
});
