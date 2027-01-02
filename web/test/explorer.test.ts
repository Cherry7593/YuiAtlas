import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LayerStore } from '../src/ext/layers';
import { buildLayer, displayName, EXPLORER_LAYER, mergeCells, nearest, parseCatalog, parsePositions, planLayer, readableId, searchEntries, type ExplorerEntry, type ExplorerKind, type Loaded } from '../src/explorer/data';
import { ExplorerSession, MAX_SELECTED, type SessionHost } from '../src/explorer/session';
import { Api, HttpError } from '../src/net/api';
import { ExplorerPanel } from '../src/ui/explorerPanel';
import { setLocale } from '../src/ui/i18n';
import { resolveFeatures } from '../src/ui/settings';

const entry = (id: string, name = readableId(id), kind: ExplorerKind = 'structures', count = 3): ExplorerEntry =>
  ({ kind, id, name, source: id.startsWith('minecraft:') ? 'vanilla' : 'datapack', count });
const wire = ({ id, name, source, count }: ExplorerEntry) => ({ id, name, source, count });
const catalog = (structures: ExplorerEntry[], biomes: ExplorerEntry[] = [], extra = {}) =>
  ({ world: 'world', complete: true, gridBlocks: 64, structures: structures.map(wire), biomes: biomes.map(wire), ...extra });
const answer = (e: ExplorerEntry, items: number[][], total = items.length) => ({
  world: 'world', kind: e.kind, id: e.id, name: e.name, source: e.source, total, truncated: total > items.length,
  ...(e.kind === 'biomes' ? { gridBlocks: 64, cells: items } : { points: items }),
});
const village = entry('minecraft:village_plains', '平原村庄'), tower = entry('mypack:camp/sky_tower', 'Sky Tower');
const plains = entry('minecraft:plains', '平原', 'biomes');

afterEach(() => { setLocale('zh-CN', null); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('explorer data', () => {
  it('is off unless the server says so', () => {
    expect(resolveFeatures({ features: {} }).explorer).toBe(false);
    expect(resolveFeatures({}).explorer).toBe(false);
    expect(resolveFeatures({ features: { explorer: true } }).explorer).toBe(true);
  });

  it('encodes ids with slashes and world names', async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}));
    const api = new Api('https://map.example/atlas/', fetchFn);
    await api.explorerCatalog('my world');
    await api.explorerPositions('world', 'structures', tower.id, { x: -5, z: 7, limit: 9 });
    expect(fetchFn.mock.calls.map(c => c[0])).toEqual(['https://map.example/atlas/api/v1/worlds/my%20world/explorer',
      'https://map.example/atlas/api/v1/worlds/world/explorer/structures?id=mypack%3Acamp%2Fsky_tower&x=-5&z=7&limit=9']);
  });

  it('accepts only the catalogue of the asked world and answers of the asked entry', () => {
    const parsed = parseCatalog({ ...catalog([village, village]), biomes: [null, { id: 3 }, { id: 'a:b_c' }] }, 'world')!;
    expect(parsed.structures).toEqual([village]);
    expect(parsed.biomes).toEqual([{ kind: 'biomes', id: 'a:b_c', name: 'B C', source: 'datapack', count: 0 }]);
    for (const bad of [null, [], {}, catalog([], [], { world: 'other' }), { ...catalog([]), structures: {} }]) expect(parseCatalog(bad, 'world')).toBeNull();
    expect(parsePositions(answer(tower, [[1, 2, 3]]), village, [0, 0])).toBeNull();
    expect(parsePositions(answer(plains, [[0, 0]]), { ...village, id: plains.id }, [0, 0])).toBeNull();
    const data = parsePositions(answer(village, [[3, 70, 4], [1, Number.NaN, 2], ['x', 1, 2] as unknown as number[]], 9), village, [0, 0])!;
    expect(data).toMatchObject({ points: [[3, 70, 4]], loaded: 1, total: 9, truncated: true, radius: 5 });
  });

  it('merges cells into rectangles that cover exactly the same area', () => {
    const cells = [[0, 0], [1, 0], [0, 1], [1, 1], [-1, 5], [3, 0], [0, 0], [0, 2]] as [number, number][];
    const rects = mergeCells(cells, 64);
    expect(rects).toContainEqual({ x0: 0, z0: 0, x1: 128, z1: 128, cells: 4 });
    expect(rects).toContainEqual({ x0: -64, z0: 320, x1: 0, z1: 384, cells: 1 });
    expect(rects.reduce((n, r) => n + r.cells, 0)).toBe(7);
    for (const r of rects) expect((r.x1 - r.x0) * (r.z1 - r.z0)).toBe(r.cells * 64 * 64);
  });

  it('shows no Chinese name on the English page, but an owner name in Latin letters on both', () => {
    const own = entry('minecraft:igloo', 'Frost Hut'), bundled = entry('nullscape:crashed_ship', '坠毁的末地船');
    expect([village, own, bundled, tower].map(displayName)).toEqual(['平原村庄', 'Frost Hut', '坠毁的末地船', 'Sky Tower']);
    setLocale('en', null);
    expect([village, own, bundled, tower].map(displayName)).toEqual(['Village Plains', 'Frost Hut', 'Crashed Ship', 'Sky Tower']);
    expect(readableId('a:')).toBe('a:');
  });

  it('searches names and ids in both languages, best match first, within one source', () => {
    const all = [entry('minecraft:ruined_portal_desert'), entry('mypack:desert'), entry('minecraft:desert_pyramid', '沙漠神殿'), village];
    const ids = (q: string, s: 'vanilla' | 'datapack' | null = null) => searchEntries(all, q, s).map(e => e.id);
    expect(ids('desert')).toEqual(['mypack:desert', 'minecraft:desert_pyramid', 'minecraft:ruined_portal_desert']);
    expect(ids('ＤＥＳＥＲＴ portal')).toEqual(['minecraft:ruined_portal_desert']);
    expect(ids('神殿')).toEqual(['minecraft:desert_pyramid']);
    expect(ids(' ', 'datapack')).toEqual(['mypack:desert']);
    expect(ids('desert', 'vanilla')).toHaveLength(2);
    setLocale('en', null);
    expect(ids('village pl')).toEqual([village.id]);
    expect(ids('平原')).toEqual([village.id]);
  });

  it('keeps the nearest of many without losing any', () => {
    const list = Array.from({ length: 5000 }, (_, i) => (i * 7919) % 5000);
    expect(nearest(list, 10, v => v)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(nearest([3, 1], 10, v => v)).toEqual([1, 3]);
  });
});

describe('explorer layer', () => {
  const load = (seq: number, e: ExplorerEntry, items: number[][], total?: number): Loaded => ({ seq, entry: e, data: parsePositions(answer(e, items, total), e, [0, 0])! });

  it('passes the marker validation for any id and name, as plain text', () => {
    const odd = entry('my.pack:a/b/' + 'x'.repeat(300), '<img src=x onerror=alert(1)>\n'.repeat(9));
    const layers = new LayerStore('https://map.example/');
    layers.setWorld('world');
    layers.addClient(EXPLORER_LAYER, buildLayer(planLayer([load(1, village, [[120, 71, -340]]), load(2, odd, [[120, 71, -340]]), load(3, plains, [[-1, 0]])], 0, 0), 'world')!);
    const { markers } = layers.layers()[0]!.set;
    expect(markers).toHaveLength(3);
    expect(markers[0]).toMatchObject({ type: 'shape', label: '平原', detail: '生物群系 · 原版\nminecraft:plains\nX -64 ~ -1 · Z 0 ~ 63', depthTest: false, listed: false });
    expect(markers[1]).toMatchObject({ type: 'poi', label: '平原村庄', detail: '结构 · 原版\nminecraft:village_plains', x: 120, y: 71, z: -340 });
    expect(markers[2]!.label.startsWith('<img src=x')).toBe(true);
  });

  it('lives beside the layer of an external search extension without touching it', () => {
    const layers = new LayerStore('https://map.example/');
    layers.setWorld('world');
    layers.addClient('tsld-explorer', { label: 'old', markers: [{ type: 'poi', id: 'tsldx-s-1', label: 'old', x: 1, y: 2, z: 3 }] });
    layers.addClient(EXPLORER_LAYER, buildLayer(planLayer([load(1, village, [[1, 2, 3]])], 0, 0), 'world')!);
    expect(layers.layers().map(l => l.key).sort()).toEqual(['client:tsld-explorer', `client:${EXPLORER_LAYER}`].sort());
    layers.removeClient(EXPLORER_LAYER);
    expect(layers.layers().map(l => l.set.label)).toEqual(['old']);
  });

  it('draws the nearest and counts what it left out, biomes in cells', () => {
    const plan = planLayer([load(1, village, Array.from({ length: 900 }, (_, i) => [i * 10, 64, 0]), 1500), load(2, plains, [[0, 0], [1, 0]], 2)], 4500, 0);
    expect(plan.amount).toEqual({ structures: { shown: 400, total: 1500 }, biomes: { shown: 2, total: 2 } });
    expect(Math.max(...plan.points.map(p => Math.abs(p.at[0] - 4500)))).toBeLessThanOrEqual(2000);
  });
});

describe('explorer session', () => {
  const tick = () => vi.advanceTimersByTimeAsync(0);
  let view: { x: number; z: number; distance: number }, layer: ReturnType<typeof vi.fn<SessionHost['layer']>>;
  let getCatalog: ReturnType<typeof vi.fn<SessionHost['catalog']>>, getPositions: ReturnType<typeof vi.fn<SessionHost['positions']>>, session: ExplorerSession;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    view = { x: 0, z: 0, distance: 100 };
    layer = vi.fn(); getCatalog = vi.fn(async () => catalog([village, tower], [plains]));
    getPositions = vi.fn(async (_w, kind, id) => answer([village, tower, plains].find(e => e.id === id)!, kind === 'biomes' ? [[0, 0]] : [[1, 64, 1]]));
    session = new ExplorerSession({ view: () => view, layer, changed: () => {}, catalog: (...a) => getCatalog(...a), positions: (...a) => getPositions(...a) });
  });
  const begin = async () => { session.setEnabled(true); session.setWorld('world'); session.setActive(true); await tick(); };

  it('asks for nothing while switched off or never opened', async () => {
    session.setWorld('world'); session.setActive(true); session.revalidate();
    await vi.advanceTimersByTimeAsync(120_000);
    session.setActive(false); session.setEnabled(true); session.revalidate(); session.follow(1e6);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getCatalog).not.toHaveBeenCalled();
    expect(getPositions).not.toHaveBeenCalled();
  });

  it('selects several entries, draws them and removes the layer when cleared or switched off', async () => {
    await begin();
    expect(session.select([village, plains])).toBe(true);
    await tick();
    expect(session.selected.map(s => s.status)).toEqual(['ready', 'ready']);
    expect(layer.mock.lastCall![0]!.markers).toHaveLength(2);
    session.deselect(village);
    expect(layer.mock.lastCall![0]!.markers).toHaveLength(1);
    session.clear();
    expect(layer.mock.lastCall![0]).toBeNull();
    session.select([village]); await tick();
    session.setEnabled(false);
    expect([session.count, session.catalog, layer.mock.lastCall![0]]).toEqual([0, null, null]);
  });

  it('never lets a late answer reach the next world', async () => {
    await begin();
    let late!: (v: unknown) => void, signal!: AbortSignal;
    getPositions.mockImplementationOnce((_w, _k, _i, _q, s) => { signal = s; return new Promise(r => { late = r; }); });
    session.select([village]); await tick();
    getCatalog.mockImplementation(async world => catalog([tower], [], { world }));
    session.setWorld('nether');
    expect(signal.aborted).toBe(true);
    late(answer(village, [[1, 2, 3]])); await tick();
    expect([session.count, session.plan.points.length]).toEqual([0, 0]);
    expect(layer).not.toHaveBeenCalled();
    expect(session.catalog!.structures.map(e => e.id)).toEqual([tower.id]);
  });

  it('asks at most two at a time and retries while the server is busy', async () => {
    const many = Array.from({ length: 50 }, (_, i) => entry(`p:s${i}`));
    let open = 0, most = 0;
    getPositions.mockImplementation(async (_w, _k, id) => {
      most = Math.max(most, ++open);
      await new Promise(r => setTimeout(r, 10));
      open--;
      if (id === 'p:s0' && getPositions.mock.calls.filter(c => c[2] === id).length === 1) throw new HttpError(503, 'busy');
      return answer(entry(id), [[1, 2, 3]]);
    });
    await begin();
    expect(session.select(many)).toBe(false);
    expect(session.count).toBe(MAX_SELECTED);
    await vi.advanceTimersByTimeAsync(5000);
    expect(most).toBe(2);
    expect(session.selected.every(s => s.status === 'ready')).toBe(true);
  });

  it('reports a failure per entry and recovers on retry', async () => {
    await begin();
    getPositions.mockRejectedValueOnce(new HttpError(400, 'bad'));
    session.select([village]); await tick();
    expect(session.get(village)!.status).toBe('error');
    session.retry(village); await tick();
    expect(session.get(village)!.status).toBe('ready');
  });

  it('asks again around the view once it left what was loaded, keeping the old positions meanwhile', async () => {
    getPositions.mockImplementation(async (_w, _k, _i, { x }) => answer(village, [[x, 64, 0], [x + 400, 64, 0]], 5000));
    await begin(); session.select([village]); await tick();
    expect(session.plan.amount.structures).toEqual({ shown: 2, total: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    view.x = 90; session.follow(1000); await tick();
    expect(getPositions).toHaveBeenCalledTimes(1);
    view.x = 9000; session.follow(2000);
    expect(session.get(village)!.status).toBe('ready');
    await tick();
    expect(getPositions.mock.lastCall![3]).toEqual({ x: 9000, z: 0, limit: 2000 });
    expect(session.plan.points[0]!.at[0]).toBe(9000);
    view.x = 20_000; session.follow(2100); await tick(); // throttled
    expect(getPositions).toHaveBeenCalledTimes(2);
  });

  it('follows a growing index while open, and drops entries the server stops listing', async () => {
    getCatalog.mockImplementationOnce(async () => catalog([], [], { complete: false }));
    await begin();
    expect(session.catalog!.complete).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.catalog!.structures).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    session.select([village, tower]); await tick();
    getCatalog.mockImplementation(async () => catalog([tower], [plains])); // now hidden by the owner
    session.revalidate(); await tick();
    expect(session.selected.map(s => s.entry.id)).toEqual([tower.id]);
    expect(layer.mock.lastCall![0]!.markers).toHaveLength(1);
    getCatalog.mockRejectedValue(new HttpError(404, 'gone'));
    session.revalidate(); await tick();
    expect([session.status, session.count, layer.mock.lastCall![0]]).toEqual(['missing', 0, null]);
  });

  it('does not trust a catalogue asked for before the server was reloaded', async () => {
    await begin(); session.select([village]); await tick();
    let old!: (v: unknown) => void;
    getCatalog.mockImplementationOnce(() => new Promise(r => { old = r; }));
    session.setActive(false); await vi.advanceTimersByTimeAsync(31_000); session.setActive(true);
    getCatalog.mockImplementation(async () => catalog([tower])); // village is hidden now
    session.revalidate(); await tick();
    old(catalog([village, tower])); await tick();
    expect([session.count, session.catalog!.structures.map(e => e.id)]).toEqual([0, [tower.id]]);
  });

  it('keeps old positions when following the view fails, says so and does not hammer the server', async () => {
    getPositions.mockImplementation(async () => answer(village, [[0, 64, 0]], 5000));
    await begin(); session.select([village]); await tick();
    const wait = async (ms: number) => { for (let t = 0; t < ms; t += 500) { await vi.advanceTimersByTimeAsync(500); session.follow(Date.now()); } };
    getPositions.mockRejectedValue(new HttpError(400, 'bad'));
    await wait(2000); view.x = 9000;
    await wait(300_000);
    expect(getPositions).toHaveBeenCalledTimes(2);
    expect(session.get(village)).toMatchObject({ status: 'ready', stale: true });
    getPositions.mockRejectedValue(new HttpError(503, 'busy'));
    session.retry(village);
    await wait(300_000);
    expect(getPositions.mock.calls.length).toBeLessThan(2 + 4 * 12);
    getPositions.mockImplementation(async () => answer(village, [[9000, 64, 0]], 5000));
    await wait(70_000);
    expect(session.get(village)!.stale).toBe(false);
  });

  it('forgets a catalogue from before a reload even while nothing is on display', async () => {
    let old!: (v: unknown) => void;
    getCatalog.mockImplementationOnce(() => new Promise(r => { old = r; }));
    await begin(); session.setActive(false); session.revalidate();
    old(catalog([village, tower])); await tick();
    expect([session.catalog, getCatalog.mock.calls.length]).toEqual([null, 1]);
    session.setActive(true); await tick(); session.setActive(false); // a complete one, loaded just now
    session.revalidate();
    expect(session.catalog).toBeNull();
    getCatalog.mockImplementation(async () => catalog([tower]));
    session.setActive(true); await tick();
    expect(session.catalog!.structures.map(e => e.id)).toEqual([tower.id]);
  });

  it('goes on checking what is on the map after a failed check, with the panel closed too', async () => {
    await begin(); session.select([village]); await tick();
    getCatalog.mockRejectedValue(new HttpError(503, 'busy'));
    session.revalidate(); await vi.advanceTimersByTimeAsync(20_000);
    expect(session.count).toBe(1);
    session.setActive(false);
    getCatalog.mockImplementation(async () => catalog([tower]));
    await vi.advanceTimersByTimeAsync(31_000);
    expect([session.count, layer.mock.lastCall![0]]).toEqual([0, null]);
    const calls = getCatalog.mock.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(getCatalog).toHaveBeenCalledTimes(calls);
  });

  it('leaves a lasting failure to the visitor even while the index grows', async () => {
    let count = 3;
    getCatalog.mockImplementation(async () => catalog([{ ...village, count: count++ }], [], { complete: false }));
    getPositions.mockRejectedValue(new HttpError(400, 'bad'));
    await begin(); session.select([village]);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(getCatalog.mock.calls.length).toBeGreaterThan(5);
    expect(getPositions).toHaveBeenCalledTimes(1);
    getPositions.mockImplementation(async () => answer(village, [[1, 2, 3]]));
    session.retry(village); await tick();
    expect(session.get(village)!.status).toBe('ready');
  });

  it('drops waiting requests together with their selection', async () => {
    getPositions.mockImplementation(() => new Promise(() => {}));
    await begin(); session.select([village, tower]);
    for (let i = 0; i < 100; i++) { session.select([plains]); session.deselect(plains); }
    expect((session as unknown as { queue: unknown[] }).queue).toHaveLength(0);
    expect(getPositions).toHaveBeenCalledTimes(2);
  });
});

describe('explorer panel', () => {
  class El extends EventTarget {
    children: El[] = []; dataset: Record<string, string> = {}; style: Record<string, string> = {}; attrs: Record<string, string> = {};
    parentElement: El | null = null; text = ''; hidden = false; disabled = false; checked = false; value = ''; title = ''; inert = true; scrollTop = 0;
    onclick: (() => unknown) | null = null; onchange: (() => unknown) | null = null; className = ''; type = '';
    focus = vi.fn();
    contains(n: unknown): boolean { return n === this || this.children.some(c => c.contains(n)); }
    constructor(readonly tag: string) { super(); }
    get textContent(): string { return this.text + this.children.map(c => c.textContent).join(''); }
    set textContent(v: string) { this.children = []; this.text = v; }
    get childElementCount() { return this.children.length; }
    private put(n: El | string, at: number) { const e = n instanceof El ? n : Object.assign(new El('#text'), { text: n }); e.remove(); e.parentElement = this; this.children.splice(at, 0, e); }
    append(...n: (El | string)[]) { for (const c of n) this.put(c, this.children.length); }
    insertBefore(n: El, ref: El | null) { this.put(n, ref ? this.children.indexOf(ref) : this.children.length); }
    after(n: El) { this.parentElement!.put(n, this.parentElement!.children.indexOf(this) + 1); }
    remove() { const p = this.parentElement; if (p) p.children = p.children.filter(c => c !== this); this.parentElement = null; }
    replaceChildren(...n: (El | string)[]) { this.children = []; this.append(...n); }
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    all(tag: string): El[] { return this.children.flatMap(c => [...(c.tag === tag ? [c] : []), ...c.all(tag)]); }
    click() { this.onclick?.(); this.dispatchEvent(new Event('click')); }
  }
  let ids: Map<string, El>, toast: ReturnType<typeof vi.fn<(t: string) => void>>, go: ReturnType<typeof vi.fn<(x: number, y: number | null, z: number, distance: number) => void>>, writeText: ReturnType<typeof vi.fn>, panel: ExplorerPanel, abort: AbortController;
  let served: () => unknown, positions: number[][], total: number | undefined, requests: string[];
  const get = (id: string) => {
    if (!ids.has(id)) { const e = new El(id); new El('div').append(e); ids.set(id, e); }
    return ids.get(id)!;
  };
  const tick = () => new Promise<void>(r => setTimeout(r, 0));
  const names = () => get('explorer-list').children.map(row => row.all('span').find(s => s.className === 'label')!.textContent);
  const pick = async (i: number) => { const box = get('explorer-list').children[i]!.all('input')[0]!; box.checked = !box.checked; box.onchange!(); await tick(); };
  beforeEach(() => {
    ids = new Map(); toast = vi.fn(); go = vi.fn(); writeText = vi.fn(async () => {}); abort = new AbortController(); requests = [];
    served = () => catalog([village, tower], [plains]); positions = [[500, 64, 0], [10, 70, -20]]; total = undefined;
    vi.stubGlobal('document', { getElementById: get, createElement: (t: string) => new El(t), createElementNS: (_: string, t: string) => new El(t), body: new El('body'), execCommand: () => false });
    vi.stubGlobal('HTMLElement', El);
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    panel = new ExplorerPanel({
      layer: () => {},
      catalog: async () => { requests.push('catalog'); return served(); },
      positions: async (_w, kind, id) => { requests.push(id); return answer([village, tower, plains].find(e => e.id === id && e.kind === kind)!, positions, total); },
    }, { view: () => ({ x: 0, z: 0, distance: 100 }), go, toast, opened: () => {} }, abort.signal);
    panel.session.setWorld('world');
  });
  afterEach(() => abort.abort());

  it('has no entry and sends nothing while the server has it off', async () => {
    panel.setEnabled(false); panel.session.revalidate(); await tick();
    expect(get('explorer-toggle').hidden).toBe(true);
    expect(requests).toEqual([]);
    panel.setEnabled(true); await tick();
    expect(get('explorer-toggle').hidden).toBe(false);
    expect(requests).toEqual([]); // not opened yet
    get('explorer-toggle').click(); await tick();
    expect(requests).toEqual(['catalog']);
    panel.setEnabled(false);
    expect([get('explorer').dataset.open, get('explorer').inert, get('explorer-toggle').hidden]).toEqual(['false', true, true]);
  });

  it('filters, selects all matches and clears', async () => {
    panel.setEnabled(true); panel.setOpen(true); await tick();
    expect(names()).toEqual(['平原村庄', 'Sky Tower']);
    get('explorer-datapack').click();
    expect(names()).toEqual(['Sky Tower']);
    get('explorer-search').value = 'nothing'; get('explorer-search').dispatchEvent(new Event('input'));
    expect(get('explorer-empty').textContent).toBe('没有匹配结果');
    expect(get('explorer-select-all').disabled).toBe(true);
    get('explorer-search').value = ''; get('explorer-all').click();
    get('explorer-select-all').click(); await tick();
    expect(get('explorer-picked').textContent).toBe('已选 2 项');
    expect(get('explorer-badge').textContent).toBe('2');
    get('explorer-clear').click();
    expect(get('explorer-picked').textContent).toBe('未选择');
    expect(get('explorer-badge').hidden).toBe(true);
    get('explorer-biomes').click();
    expect(names()).toEqual(['平原']);
  });

  it('lists positions nearest first, flies to one and copies it', async () => {
    panel.setEnabled(true); panel.setOpen(true); await tick(); await pick(0);
    const coords = get('explorer-list').children[0]!.all('button')[1]!;
    expect(coords.hidden).toBe(false);
    coords.click();
    expect([get('explorer-main').hidden, get('explorer-detail').hidden, get('explorer-id').textContent]).toEqual([true, false, village.id]);
    const [first] = get('explorer-places').children, [fly, copy] = first!.all('button');
    expect(first!.textContent).toBe('10 70 -20');
    fly!.click(); expect(go).toHaveBeenCalledExactlyOnceWith(10, 70, -20, 140);
    copy!.click(); await tick();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('10 70 -20');
    expect(toast).toHaveBeenLastCalledWith('已复制坐标 10 70 -20');
    writeText.mockRejectedValue(new Error('denied')); copy!.click(); await tick();
    expect(toast).toHaveBeenLastCalledWith('复制失败，请手动记下坐标 10 70 -20');
    get('explorer-back').click();
    expect(get('explorer-main').hidden).toBe(false);
  });

  it('says when results are capped, the index is unfinished or not there, and when loading failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    served = () => catalog([village], [], { complete: false }); total = 1234;
    panel.setEnabled(true); panel.setOpen(true); await tick(); await pick(0);
    expect(get('explorer-notes').children.map(p => p.textContent)).toEqual(['索引还没建完，目前只能搜到一部分', '结构 结果太多，只显示离视角最近的 2 个（共 1,234 个）']);
    const reopen = async (next: () => unknown) => { served = next; panel.setEnabled(false); panel.setEnabled(true); panel.setOpen(true); await tick(); return get('explorer-empty').hidden ? '' : get('explorer-empty').textContent; };
    expect(await reopen(() => catalog([], [], { complete: false }))).toBe('索引还没建好，请稍后再试');
    expect(get('explorer-reload').hidden).toBe(true);
    expect(await reopen(() => { throw new HttpError(404, 'x'); })).toContain('索引还没建好，请稍后再试');
    expect(await reopen(() => 'garbage')).toContain('加载失败，请稍后重试');
    expect(get('explorer-reload').hidden).toBe(false);
    expect(await reopen(() => catalog([village]))).toBe('');
    expect(get('explorer-reload').hidden).toBe(true);
  });

  it('hands the focus to a control that stays when the entry on display is hidden', async () => {
    panel.setEnabled(true); panel.setOpen(true); await tick(); await pick(0);
    const coords = get('explorer-list').children[0]!.all('button')[1]!;
    coords.click();
    get('explorer-detail').append(get('explorer-back'));
    (document as unknown as { activeElement: El }).activeElement = get('explorer-back');
    served = () => catalog([tower], [plains]);
    panel.session.revalidate(); await tick();
    expect([get('explorer-detail').hidden, names()]).toEqual([true, ['Sky Tower']]);
    expect(coords.focus).not.toHaveBeenCalled();
    expect(get('explorer-structures').focus).toHaveBeenCalledTimes(1);
  });

  it('closes when the page loses its graphics session, so the notice about it can be read', async () => {
    panel.setEnabled(true); panel.setOpen(true); await tick();
    abort.abort();
    expect([get('explorer').dataset.open, get('explorer').inert, panel.session.count]).toEqual(['false', true, 0]);
  });

  it('follows the language', async () => {
    panel.setEnabled(true); panel.setOpen(true); await tick();
    setLocale('en', null); panel.refreshText();
    expect(names()).toEqual(['Village Plains', 'Sky Tower']);
    expect(get('explorer-picked').textContent).toBe('Nothing selected');
  });
});
