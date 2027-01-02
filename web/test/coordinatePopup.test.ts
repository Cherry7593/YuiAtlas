import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LayerStore } from '../src/ext/layers';
import { parseMarker, shapeContains, type ShapeMarker } from '../src/ext/markerSets';
import { ExtOverlay, popupCorner } from '../src/ext/overlay';
import { Camera } from '../src/render/camera';
import type { Vec3 } from '../src/render/math';
import { HEALTH_LAYER, parseHealth, regionLayer } from '../src/ui/health';
import { setLocale } from '../src/ui/i18n';
import { MapInput, type MapPress } from '../src/ui/input';

/** Just enough DOM for the overlay: a node tree with text, attributes and handlers. */
class El extends EventTarget {
  children: (El | string)[] = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  className = ''; hidden = false; text = ''; type = ''; title = '';
  offsetWidth = 200; offsetHeight = 100;
  onclick: ((e: { stopPropagation(): void }) => void) | null = null;
  focus = vi.fn(); parent: El | null = null;
  constructor(readonly tag: string) { super(); }
  get textContent(): string { return this.children.length ? this.children.map(c => typeof c === 'string' ? c : c.textContent).join('') : this.text; }
  set textContent(v: string) { this.children = []; this.text = v; }
  append(...n: (El | string)[]) { for (const c of n) { if (c instanceof El) c.parent = this; this.children.push(c); } }
  insertBefore(n: El, ref: El) { n.parent = this; this.children.splice(this.children.indexOf(ref), 0, n); }
  after() {}
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  replaceChildren() { this.children = []; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getContext() { return null; }
  setPointerCapture() {}
  querySelectorAll() { return []; }
  find(cls: string): El[] { return this.children.flatMap(c => c instanceof El ? [...(c.className.split(' ').includes(cls) ? [c] : []), ...c.find(cls)] : []); }
}

const flat = (id: string, polygon: number[][], extra = {}) =>
  ({ type: 'shape', id, label: id, polygon, minY: 200, lineColor: '#fff', fillColor: '#fff', ...extra });
const square = (x: number, z: number, s: number) => [[x, z], [x + s, z], [x + s, z + s], [x, z + s]];
const down = (x: number, z: number) => ({ o: [x, 500, z] as Vec3, d: [0, -1, 0] as Vec3, near: 0.5 });

let map: El, doc: El, created: El[], store: LayerStore, overlay: ExtOverlay, toast: ReturnType<typeof vi.fn<(t: string) => void>>;
let writeText: ReturnType<typeof vi.fn<(t: string) => Promise<void>>>, select: ReturnType<typeof vi.fn>;
const one = (cls: string) => created.find(e => e.className.split(' ').includes(cls))!;
const popup = () => one('ext-popup');
const click = (el: El) => el.onclick!({ stopPropagation() {} });
const update = (project: (p: Vec3) => [number, number] | null = () => [400, 300]) =>
  overlay.update(new Camera(), () => null, project, 800, 600);
const tick = () => new Promise<void>(r => setTimeout(r, 0));

beforeEach(() => {
  created = [];
  const byId = new Map<string, El>();
  const get = (id: string) => { if (!byId.has(id)) byId.set(id, new El(id)); return byId.get(id)!; };
  doc = Object.assign(new El('document'), {
    getElementById: get, activeElement: null, body: new El('body'), execCommand: () => false,
    createElement: (tag: string) => {
      const e = new El(tag); created.push(e);
      return Object.assign(e, { select() {} });
    },
  });
  writeText = vi.fn(async () => {}); select = vi.fn(); toast = vi.fn();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLElement', El);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 2 }));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('getSelection', () => ({ selectAllChildren: select }));
  map = get('map');
  store = new LayerStore('https://map.example/');
  store.setWorld('world');
  overlay = new ExtOverlay(store, () => {}, toast);
});
afterEach(() => { setLocale('zh-CN', null); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('coordinate popup', () => {
  it('shows the picked block (negatives floored), copies it and hands focus back to the map', async () => {
    await overlay.ground(async () => [-0.2, 63.9, -17.01]);
    expect(popup().hidden).toBe(false);
    expect(one('ext-xyz').textContent).toBe('-1 63 -18');
    expect(one('ext-copy').textContent).toBe('复制坐标');
    click(one('ext-copy'));
    await tick();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('-1 63 -18');
    expect(toast).toHaveBeenCalledExactlyOnceWith('已复制坐标 -1 63 -18');
    expect(map.focus).toHaveBeenCalled();
    click(one('close'));
    expect(popup().hidden).toBe(true);
  });

  it('selects the bare values for manual copying when both clipboard paths fail', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    await overlay.ground(async () => [1, 2, 3]);
    click(one('ext-copy'));
    await tick();
    expect(toast).toHaveBeenCalledExactlyOnceWith('复制失败，请手动复制');
    expect(select).toHaveBeenCalledExactlyOnceWith(one('ext-xyz'));
    expect(popup().hidden).toBe(false);
  });

  it('says so instead of showing a coordinate when nothing was hit or loading failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await overlay.ground(async () => null);
    await overlay.ground(async () => { throw new Error('offline'); });
    expect(toast.mock.calls).toEqual([['未选中地面，请换个位置'], ['未选中地面，请换个位置']]);
    expect(popup().hidden).toBe(true);
    warn.mockRestore();
  });

  it.each([
    ['a new press', () => map.dispatchEvent(new Event('pointerdown'))],
    ['a double click', () => map.dispatchEvent(new Event('dblclick'))],
    ['Escape', () => doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }))],
    ['a world switch', () => overlay.close()],
    ['disposal', () => overlay.dispose()],
  ])('drops a late answer and closes on %s', async (_, act) => {
    let answer!: (p: Vec3) => void, signal!: AbortSignal;
    const run = overlay.ground(s => { signal = s; return new Promise(r => { answer = r; }); });
    act();
    expect(signal.aborted).toBe(true);
    answer([1, 2, 3]);
    await run;
    expect(popup().hidden).toBe(true);
    expect(toast).not.toHaveBeenCalled();
    await overlay.ground(async () => [1, 2, 3]);
    act();
    expect(popup().hidden).toBe(true);
  });

  it('follows its point, hides while off screen and stays reachable at the edges', async () => {
    await overlay.ground(async () => [1, 2, 3]);
    expect(overlay.needsUpdate).toBe(true);
    update();
    expect(popup().style.transform).toBe('translate(300px,186px)');
    update(() => null);
    expect(popup().hidden).toBe(true);
    update(() => [2, 5]);
    expect([popup().hidden, popup().style.transform]).toEqual([false, 'translate(8px,19px)']);
    for (const [x, y] of [[0, 0], [800, 0], [0, 600], [800, 600], [400, 90]] as const) {
      const [left, top] = popupCorner(x, y, 200, 100, 800, 600);
      expect(left).toBeGreaterThanOrEqual(8); expect(left + 200).toBeLessThanOrEqual(792);
      expect(top).toBeGreaterThanOrEqual(8); expect(top + 100).toBeLessThanOrEqual(528);
    }
  });
});

describe('structures and biome regions', () => {
  it('uses the marker position of a clicked structure, with its own label and detail untouched', async () => {
    store.addClient('structures', { label: 'S', markers: [{ type: 'poi', id: 'v', label: '村庄', detail: '区块 -3..2', x: -40.5, y: 71, z: 8 }] });
    update();
    click(one('ext-poi'));
    update();
    expect(popup().hidden).toBe(false);
    expect(popup().textContent).toContain('村庄区块 -3..2');
    expect(one('ext-xyz').textContent).toBe('-41 71 8');
    store.removeClient('structures');
    update();
    expect(popup().hidden).toBe(true);
  });

  it('gives the clicked spot of a region with an unknown height, never the height it is drawn at', async () => {
    store.addClient('biomes', { label: 'B', markers: [flat('big', square(-100, -100, 200)), flat('top', square(-20, -20, 10))] });
    update();
    overlay.area({ o: [0, 500, 0], d: [-0.05, -1, -0.05], near: 0.5 }); // meets y = 200 at (-15, -15)
    expect(popup().textContent).toContain('top');
    expect(one('ext-xyz').textContent).toBe('-15 ~ -15');
    click(one('ext-copy'));
    await tick();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('-15 ~ -15');
    overlay.close();
    overlay.area(down(50.7, 3));
    expect(popup().textContent).toContain('big');
    expect(one('ext-xyz').textContent).toBe('50 ~ 3');
  });

  it('ignores clicks outside, hidden or distance-culled regions, volumes, lines and rays that never reach the plane', () => {
    store.addClient('mix', { label: 'M', markers: [
      flat('volume', square(0, 0, 10), { maxY: 300 }), flat('far', square(0, 0, 10), { maxDistance: 50 }),
      { type: 'line', id: 'l', label: 'l', points: [[0, 200, 0], [10, 200, 10]], color: '#fff' },
      flat('zone', square(100, 0, 10)),
    ] });
    update();
    for (const ray of [down(5, 5), down(99.9, 5), null, { ...down(105, 5), d: [0, 1, 0] as Vec3 }, { ...down(105, 5), d: [1, 0, 0] as Vec3 }]) {
      overlay.area(ray);
      expect(popup().hidden).toBe(true);
    }
    overlay.area(down(105, 5));
    expect(popup().hidden).toBe(false);
    store.setVisible('client:mix', false);
    update();
    expect(popup().hidden).toBe(true);
    overlay.area(down(105, 5));
    expect(popup().hidden).toBe(true);
  });

  it('keeps an open region across a refresh only while it still covers the spot', () => {
    store.setServer('world', [{ id: 'b', label: 'B', markers: [flat('r', square(0, 0, 10))] }]);
    update(); overlay.area(down(5, 5));
    store.setServer('world', [{ id: 'b', label: 'B', markers: [flat('r', square(0, 0, 8), { label: 'renamed' })] }]);
    update();
    expect([popup().hidden, popup().textContent.includes('renamed'), one('ext-xyz').textContent]).toEqual([false, true, '5 ~ 5']);
    store.setServer('world', [{ id: 'b', label: 'B', markers: [flat('r', square(0, 0, 4))] }]);
    update();
    expect(popup().hidden).toBe(true);
  });

  it('offers a link only for markers that carry a safe one, never for a picked block', async () => {
    store.addClient('s', { label: 'S', markers: [
      flat('own', square(0, 0, 10), { link: 'https://wiki.example/own' }),
      flat('text', square(100, 0, 10), { detail: '介绍：https://wiki.example/text。' }),
      flat('bad', square(200, 0, 10), { link: 'javascript:alert(1)' }),
    ] });
    update();
    const link = one('ext-link') as El & { href?: string };
    overlay.area(down(5, 5)); expect([link.hidden, link.href]).toEqual([false, 'https://wiki.example/own']);
    overlay.area(down(105, 5)); expect([link.hidden, link.href]).toEqual([false, 'https://wiki.example/text']);
    overlay.area(down(205, 5)); expect(link.hidden).toBe(true);
    overlay.area(down(5, 5));
    await overlay.ground(async () => [1, 2, 3]);
    expect(link.hidden).toBe(true);
  });

  it('opens the smallest of overlapping server regions and keeps it across samples', () => {
    const region = (centerX: number, half: number, tps: number) => ({ world: 'world', centerX, centerZ: 0, minX: centerX - half, maxX: centerX + half - 1,
      minZ: -half, maxZ: half - 1, tps, mspt: 10, utilisation: 0.1, chunks: 1, players: 0, entities: 0 });
    const sample = (tps: number) => store.addClient(HEALTH_LAYER, regionLayer(parseHealth({
      folia: true, sampledAtMs: 1, globalTps: 20, globalMspt: 1, regions: [region(0, 50, tps), region(10, 500, 5)] })!, 'world', true));
    sample(19.5); update();
    overlay.area(down(3, 4));
    expect(popup().textContent).toContain('TPS 19.5');
    expect(one('ext-xyz').textContent).toBe('3 ~ 4');
    sample(18); update();
    expect([popup().hidden, popup().textContent.includes('TPS 18.0'), one('ext-xyz').textContent]).toEqual([false, true, '3 ~ 4']);
  });

  it('offers flying there and its own wording only for the built-in layer it was told about', async () => {
    overlay.dispose(); created = [];
    const go = vi.fn();
    overlay = new ExtOverlay(store, () => {}, toast, { layer: 'built-in', go });
    store.addClient('built-in', { label: 'B', markers: [flat('patch', square(0, 0, 64), { detail: 'https://x.example/id' })] });
    store.addClient('built-in2', { label: 'O', markers: [flat('other', square(100, 0, 10))] });
    update();
    overlay.area(down(5.5, 6.5));
    expect([one('ext-go').hidden, one('ext-go').textContent, (one('ext-link')).hidden]).toEqual([false, '定位过去', true]);
    click(one('ext-go'));
    expect(go.mock.calls.map(([m, at]) => [m.id, at])).toEqual([['patch', [5.5, 200, 6.5]]]);
    setLocale('en', null);
    click(one('ext-copy')); await tick();
    writeText.mockRejectedValue(new Error('denied'));
    click(one('ext-copy')); await tick();
    expect(toast.mock.calls.flat()).toEqual(['Copied 5 ~ 6', 'Copy failed, please note the coordinates 5 ~ 6']);
    overlay.area(down(105, 5)); expect(one('ext-go').hidden).toBe(true);
    await overlay.ground(async () => [1, 2, 3]); expect(one('ext-go').hidden).toBe(true);

    // Neither side can use up the other's share of the pins.
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'poi', id: `p${i}`, label: 'p', x: i, y: 64, z: 0 }));
    store.addClient('ext', { label: 'E', markers: many(450) });
    store.addClient('built-in', { label: 'B', sorting: 50, markers: many(400) });
    update();
    expect(one('ext-pins').find('ext-poi')).toHaveLength(800);
  });

  it('opens a listed region by id on its anchor and stays there when it is redrawn', () => {
    const zone = (s: number) => store.addClient('z', { label: 'Z', markers: [flat('zone', square(0, 0, s), { maxDistance: 1 })] });
    zone(10); expect(overlay.openById('client:z/zone')).toBe(true);
    update(); expect([popup().hidden, one('ext-xyz').textContent]).toEqual([false, '5 ~ 5']);
    zone(40); update(); expect([popup().hidden, one('ext-xyz').textContent]).toEqual([false, '20 ~ 20']);
  });

  it('speaks the current language', async () => {
    setLocale('en', null);
    await overlay.ground(async () => null);
    writeText.mockRejectedValue(new Error('denied'));
    await overlay.ground(async () => [1, 2, 3]);
    click(one('ext-copy')); await tick();
    expect(toast.mock.calls.flat()).toEqual(['No ground here, try another spot', 'Copy failed, please copy it manually']);
    expect(popup().attrs['aria-label']).toBe('Coords');
  });

  it('tests outlines like the canvas fill: concave notches, both windings, holes cut by a bridge', () => {
    const shape = (polygon: number[][]) => parseMarker(flat('s', polygon), 'https://map.example/') as ShapeMarker;
    const notch = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 4], [4, 4], [4, 10], [0, 10]];
    for (const p of [notch, [...notch].reverse()]) {
      expect(shapeContains(shape(p), 5, 8)).toBe(false);
      expect(shapeContains(shape(p), 2, 8)).toBe(true);
      expect(shapeContains(shape(p), 5, 2)).toBe(true);
    }
    const ring = [...square(0, 0, 10), [0, 0], [3, 3], [3, 7], [7, 7], [7, 3], [3, 3]];
    expect(shapeContains(shape(ring), 5, 5)).toBe(false);
    expect(shapeContains(shape(ring), 1, 5)).toBe(true);
  });

  it('stays bounded with thousands of markers: capped pins, and nothing per frame for regions being clickable', () => {
    store.addClient('p', { label: 'P', markers: Array.from({ length: 5000 }, (_, i) => ({ type: 'poi', id: `p${i}`, label: 'p', x: i, y: 64, z: 0 })) });
    store.addClient('r', { label: 'R', markers: Array.from({ length: 5000 }, (_, i) => flat(`r${i}`, square(i * 20, 0, 10))) });
    update();
    expect(one('ext-pins').find('ext-poi')).toHaveLength(400);
    overlay.area(down(4999 * 20 + 5, 5));
    expect(popup().textContent).toContain('r4999');
  });
});

describe('press recognition', () => {
  type Init = Partial<{ id: number; x: number; y: number; button: number; buttons: number; type: string; ctrlKey: boolean; shiftKey: boolean }>;
  function rig(mode: 'orbit' | 'fly' = 'orbit') {
    vi.useFakeTimers();
    const camera = new Camera(), press = vi.fn<MapPress>(), abort = new AbortController(), lock = vi.fn(async () => {});
    if (mode === 'fly') camera.setMode('fly');
    const canvas = Object.assign(new El('canvas'), { requestPointerLock: lock });
    new MapInput(canvas as unknown as HTMLCanvasElement, camera, () => {}, abort.signal, { left: 10, top: 20, width: 800, height: 600 }, press);
    const fire = (type: string, { id = 1, x = 110, y = 220, type: pointerType = 'mouse', ...init }: Init = {}) =>
      canvas.dispatchEvent(Object.assign(new Event(type), { pointerId: id, pointerType, button: 0, buttons: 1, clientX: x, clientY: y,
        ctrlKey: false, shiftKey: false, deltaY: 10, deltaMode: 0, ...init }));
    return { camera, press, fire, lock };
  }

  it('reports a still right click once, in viewport pixels, tolerating jitter', () => {
    const { press, fire } = rig();
    fire('pointerdown', { button: 2 }); fire('pointermove', { x: 112, button: -1 }); fire('pointerup', { x: 112, button: 2 });
    fire('lostpointercapture');
    expect(press.mock.calls).toEqual([['ground', 100, 200]]);
  });

  it('keeps right-drag rotation and never clicks after it, even back at the start', () => {
    const { camera, press, fire } = rig();
    const yaw = camera.goal.yaw;
    fire('pointerdown', { button: 2 });
    fire('pointermove', { x: 160 });
    expect(camera.goal.yaw).toBeCloseTo(yaw + 0.25, 6);
    fire('pointermove', { x: 110 }); fire('pointerup', { button: 2 });
    expect(press).not.toHaveBeenCalled();
  });

  it('treats Ctrl+click as secondary and a plain click as an area click; middle, Shift and chords are neither', () => {
    const { press, fire } = rig();
    fire('pointerdown', { ctrlKey: true }); fire('pointerup');
    fire('pointerdown'); fire('pointerup');
    expect(press.mock.calls.map(c => c[0])).toEqual(['ground', 'area']);
    press.mockClear();
    fire('pointerdown', { button: 1 }); fire('pointerup', { button: 1 });
    fire('pointerdown', { shiftKey: true }); fire('pointerup');
    fire('pointerdown'); fire('pointermove', { button: 2, buttons: 3 }); fire('pointerup', { button: 2 });
    fire('pointerdown', { button: 2 }); fire('wheel'); fire('pointerup', { button: 2 });
    fire('pointerdown', { button: 2 }); fire('pointercancel'); fire('pointerup', { button: 2 });
    fire('pointerdown', { button: 2 }); fire('pointerup', { button: 2, x: 190 }); // released elsewhere, no move reported
    fire('pointerdown', { button: 2 });
    doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', code: 'Escape' }));
    fire('pointerup', { button: 2 });
    expect(press).not.toHaveBeenCalled();
  });

  it('touch: tap for regions, long press for ground; pans, pinches and double taps stay what they were', () => {
    const { camera, press, fire } = rig();
    const touch = { type: 'touch' };
    fire('pointerdown', touch); fire('pointerup', touch);
    expect(press.mock.calls).toEqual([['area', 100, 200]]);
    fire('pointerdown', touch); fire('pointerup', touch); // double tap
    expect(press).toHaveBeenCalledTimes(1);
    expect(camera.animating).toBe(true);
    press.mockClear();
    fire('pointerdown', touch); vi.advanceTimersByTime(600); fire('pointerup', touch);
    expect(press.mock.calls).toEqual([['ground', 100, 200]]);
    press.mockClear();
    fire('pointerdown', touch); fire('pointermove', { ...touch, x: 140 }); vi.advanceTimersByTime(600); fire('pointerup', touch);
    fire('pointerdown', touch); fire('pointerdown', { ...touch, id: 2, x: 300 }); vi.advanceTimersByTime(600);
    fire('pointerup', touch); fire('pointerup', { ...touch, id: 2, x: 300 });
    expect(press).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flying: the left click still locks the pointer, only a still right click picks', () => {
    const { press, fire, lock } = rig('fly');
    fire('pointerdown'); fire('pointerup');
    expect(lock).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
    fire('pointerdown', { button: 2 }); fire('pointerup', { button: 2 });
    expect(lock).toHaveBeenCalledTimes(1);
    expect(press.mock.calls).toEqual([['ground', 100, 200]]);
  });
});
