/** Structure and biome search (docs/http-api-v1.md §5.9): validation, names, search and the map layer. No DOM here. */
import type { MarkerSetSpec } from '../ext/markerSets';
import { finite, record } from '../net/guards';
import { locale, t, type MessageKey } from '../ui/i18n';

export const KINDS = ['structures', 'biomes'] as const;
export type ExplorerKind = typeof KINDS[number];
export type ExplorerSource = 'vanilla' | 'datapack';
export interface ExplorerEntry { kind: ExplorerKind; id: string; name: string; source: ExplorerSource; count: number }
export interface Catalog extends Record<ExplorerKind, ExplorerEntry[]> { complete: boolean }

/** Block bounds of merged biome cells; `x1` / `z1` are exclusive. */
export interface Rect { x0: number; z0: number; x1: number; z1: number; cells: number }
export type Point = readonly [x: number, y: number, z: number];
/** One answer: the nearest positions around `center`; `total` counts all the server knows. */
export interface Positions { center: readonly [x: number, z: number]; radius: number; total: number; truncated: boolean; loaded: number; points: Point[]; rects: Rect[] }

/** Client layer id, its own on purpose: third-party search extensions bring theirs. */
export const EXPLORER_LAYER = 'yuiatlas-explorer';
export const KIND_LABEL: Readonly<Record<ExplorerKind, MessageKey>> = { structures: 'explorerStructures', biomes: 'explorerBiomes' };
export const SOURCE_LABEL: Readonly<Record<ExplorerSource, MessageKey>> = { vanilla: 'explorerVanilla', datapack: 'explorerDatapack' };
/** Positions asked for per entry. */
export const REQUEST_LIMIT: Readonly<Record<ExplorerKind, number>> = { structures: 2000, biomes: 10_000 };
/** Drawn at once over all selected entries, nearest to the view first. */
export const MAX_POINTS = 400, MAX_RECTS = 600;
/** Biomes come without a height: outlines lie at sea level. */
const RECT_Y = 64;
const MAX_LABEL = 128;

// ── Responses ────────────────────────────────────────────────────────────

function parseEntry(raw: unknown, kind: ExplorerKind): ExplorerEntry | null {
  if (!record(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  return {
    kind, id: raw.id, name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : readableId(raw.id),
    source: raw.source === 'vanilla' ? 'vanilla' : 'datapack', count: finite(raw.count) && raw.count > 0 ? raw.count : 0,
  };
}

/** A validated catalogue of `world`, or null. */
export function parseCatalog(raw: unknown, world: string): Catalog | null {
  if (!record(raw) || raw.world !== world || !Array.isArray(raw.structures) || !Array.isArray(raw.biomes)) return null;
  const list = (items: unknown[], kind: ExplorerKind) => [...new Map(items.map(i => parseEntry(i, kind)).filter(e => e !== null).map(e => [e.id, e])).values()];
  return { complete: raw.complete === true, structures: list(raw.structures, 'structures'), biomes: list(raw.biomes, 'biomes') };
}

/** A validated answer for `entry`, or null; single malformed positions are dropped. */
export function parsePositions(raw: unknown, entry: ExplorerEntry, center: readonly [number, number]): Positions | null {
  if (!record(raw) || raw.kind !== entry.kind || raw.id !== entry.id || !finite(raw.total)) return null;
  const points: Point[] = [], cells: [number, number][] = [];
  let grid = 1;
  if (entry.kind === 'structures') {
    if (!Array.isArray(raw.points)) return null;
    for (const p of raw.points) if (Array.isArray(p) && finite(p[0]) && finite(p[1]) && finite(p[2])) points.push([p[0], p[1], p[2]]);
  } else {
    if (!Array.isArray(raw.cells) || !finite(raw.gridBlocks) || raw.gridBlocks < 1) return null;
    grid = raw.gridBlocks;
    for (const c of raw.cells) if (Array.isArray(c) && Number.isInteger(c[0]) && Number.isInteger(c[1])) cells.push([c[0], c[1]]);
  }
  let far = 0;
  for (const [x, , z] of points) far = Math.max(far, (x - center[0]) ** 2 + (z - center[1]) ** 2);
  for (const [x, z] of cells) far = Math.max(far, ((x + .5) * grid - center[0]) ** 2 + ((z + .5) * grid - center[1]) ** 2);
  const loaded = points.length + cells.length, total = Math.max(loaded, raw.total);
  return { center, radius: Math.sqrt(far), total, truncated: loaded < total, loaded, points, rects: mergeCells(cells, grid) };
}

/** Joins neighbouring cells: runs along X first, then runs with the same ends along Z. Areas never overlap or grow. */
export function mergeCells(cells: readonly (readonly [number, number])[], grid: number): Rect[] {
  const rows = new Map<number, Set<number>>();
  for (const [x, z] of cells) {
    let row = rows.get(z);
    if (!row) rows.set(z, row = new Set());
    row.add(x);
  }
  const out: Rect[] = [];
  let above = new Map<string, Rect>();
  for (const z of [...rows.keys()].sort((a, b) => a - b)) {
    const row = [...rows.get(z)!].sort((a, b) => a - b), next = new Map<string, Rect>();
    for (let i = 0; i < row.length;) {
      const start = row[i]!;
      let end = start;
      while (row[i] === end) { end++; i++; }
      const key = `${start}:${end}`;
      let rect = above.get(key);
      if (rect?.z1 === z * grid) { rect.z1 += grid; rect.cells += end - start; }
      else out.push(rect = { x0: start * grid, z0: z * grid, x1: end * grid, z1: (z + 1) * grid, cells: end - start });
      next.set(key, rect);
    }
    above = next;
  }
  return out;
}

// ── Names and search ─────────────────────────────────────────────────────

/** `nova_structures:camp/lone_citadel` → `Lone Citadel`, like the server does for ids without a name. */
export function readableId(id: string): string {
  const path = id.slice(id.indexOf(':') + 1), words = path.slice(path.lastIndexOf('/') + 1).split(/[_.-]+/).filter(Boolean);
  return words.map(w => w[0]!.toUpperCase() + w.slice(1)).join(' ') || id;
}

/**
 * The API knows one name per id, and the built-in ones are Chinese. The English page replaces names in Chinese
 * characters, built-in or the owner's, by the readable id; an owner's name in Latin letters is shown in both languages.
 */
export function displayName(e: Pick<ExplorerEntry, 'id' | 'name'>): string {
  return locale() === 'en' && /\p{Script=Han}/u.test(e.name) ? readableId(e.id) : e.name;
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/** Entries with every word of `query` in their name or id: exact matches, then prefixes, then the rest. */
export function searchEntries(entries: readonly ExplorerEntry[], query: string, source: ExplorerSource | null): ExplorerEntry[] {
  const text = fold(query).trim(), words = text.split(/\s+/);
  const ranks: ExplorerEntry[][] = [[], [], []];
  for (const e of entries) {
    if (source && e.source !== source) continue;
    const names = [fold(displayName(e)), fold(e.name), e.id, e.id.slice(e.id.indexOf(':') + 1)];
    if (!words.every(w => names.some(n => n.includes(w)))) continue;
    ranks[names.includes(text) ? 0 : names.some(n => n.startsWith(text)) ? 1 : 2]!.push(e);
  }
  return ranks.flat();
}

// ── Map layer ────────────────────────────────────────────────────────────

/** The `limit` items with the smallest distance, nearest first. Sorts at most `2 × limit` items at a time. */
export function nearest<T>(items: Iterable<T>, limit: number, distance: (item: T) => number): T[] {
  let near: { item: T; d: number }[] = [], worst = Infinity;
  const trim = () => { near.sort((a, b) => a.d - b.d); near = near.slice(0, limit); };
  for (const item of items) {
    const d = distance(item);
    if (d >= worst) continue;
    near.push({ item, d });
    if (near.length >= 2 * limit) { trim(); worst = near[limit - 1]!.d; }
  }
  trim();
  return near.map(n => n.item);
}

export const pointDistance = (p: Point, x: number, z: number) => (p[0] - x) ** 2 + (p[2] - z) ** 2;
export const rectDistance = (r: Rect, x: number, z: number) => Math.max(r.x0 - x, 0, x - r.x1) ** 2 + Math.max(r.z0 - z, 0, z - r.z1) ** 2;
export const rectCenter = (r: Rect): [x: number, z: number] => [Math.floor((r.x0 + r.x1) / 2), Math.floor((r.z0 + r.z1) / 2)];
/** Camera distance that shows a whole biome patch without leaving it far below. */
export const rectView = (width: number, depth: number) => Math.min(3000, Math.max(160, Math.max(width, depth) * 1.5));

/** A selected entry with loaded positions. `seq` tells entries apart in marker ids, which cannot hold every registry id. */
export interface Loaded { seq: number; entry: ExplorerEntry; data: Positions }
export interface Plan {
  points: { of: Loaded; at: Point }[];
  rects: { of: Loaded; at: Rect }[];
  /** Drawn and existing positions per kind: structures, or biome cells. */
  amount: Record<ExplorerKind, { shown: number; total: number }>;
}

/** What to draw around (x, z): the nearest structures and biome patches of everything selected. */
export function planLayer(loaded: readonly Loaded[], x: number, z: number): Plan {
  // Per entry first: most positions are ruled out without allocating anything for them.
  const pick = <T>(list: (data: Positions) => T[], limit: number, distance: (at: T, x: number, z: number) => number) => nearest(
    loaded.flatMap(of => nearest(list(of.data), limit, at => distance(at, x, z)).map(at => ({ of, at }))), limit, p => distance(p.at, x, z));
  const points = pick(d => d.points, MAX_POINTS, pointDistance), rects = pick(d => d.rects, MAX_RECTS, rectDistance);
  const total = (kind: ExplorerKind) => loaded.reduce((n, l) => n + (l.entry.kind === kind ? l.data.total : 0), 0);
  return { points, rects, amount: {
    structures: { shown: points.length, total: total('structures') },
    biomes: { shown: rects.reduce((n, r) => n + r.at.cells, 0), total: total('biomes') },
  } };
}

/** A stable, saturated colour per id, readable on terrain in both themes. */
export function entryColor(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  const hue = (h >>> 0) % 360, s = .62, l = .52, a = s * Math.min(l, 1 - l);
  const part = (n: number) => {
    const k = (n + hue / 30) % 12;
    return Math.round((l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255).toString(16).padStart(2, '0');
  };
  return `#${part(0)}${part(8)}${part(4)}`;
}

const ICON = 28;
function icon(color: string): string {
  return `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="${ICON}" height="${ICON}" viewBox="0 0 24 24">`
    + `<path d="M12 2.5 21.5 12 12 21.5 2.5 12Z" fill="${color}" stroke="#15181c" stroke-width="3.4"/><path d="M12 2.5 21.5 12 12 21.5 2.5 12Z" fill="${color}" stroke="#fff" stroke-width="1.8"/></svg>`)}`;
}

/** Marker labels must be short single lines; names are plain text all the way to the DOM. */
const label = (e: ExplorerEntry) => displayName(e).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, MAX_LABEL).trim() || '?';

export function buildLayer(plan: Plan, world: string): MarkerSetSpec | null {
  if (!plan.points.length && !plan.rects.length) return null;
  const looks = new Map<Loaded, { label: string; detail: string; color: string; iconUrl: string }>();
  const look = (of: Loaded) => {
    let l = looks.get(of);
    if (!l) {
      const { entry } = of, color = entryColor(entry.id);
      looks.set(of, l = { label: label(entry), color, iconUrl: icon(color), detail: `${t(KIND_LABEL[entry.kind])} · ${t(SOURCE_LABEL[entry.source])}\n${entry.id}` });
    }
    return l;
  };
  // Patches of different biomes may overlap: the smallest is drawn last, so a click finds it first.
  const rects = [...plan.rects].sort((a, b) => b.at.cells - a.at.cells);
  return {
    label: t('explorerTitle'), toggleable: false, sorting: 50, world,
    markers: [...rects.map(({ of, at: r }) => {
      const { color, label, detail } = look(of);
      return {
        type: 'shape', id: `b${of.seq}:${r.x0}:${r.z0}:${r.x1}:${r.z1}`, label, listed: false,
        detail: `${detail}\nX ${r.x0} ~ ${r.x1 - 1} · Z ${r.z0} ~ ${r.z1 - 1}`,
        polygon: [[r.x0, r.z0], [r.x1, r.z0], [r.x1, r.z1], [r.x0, r.z1]], minY: RECT_Y, lineColor: color, fillColor: color, fillAlpha: .28, lineWidth: 1.5,
      };
    }), ...plan.points.map(({ of, at: [x, y, z] }) => {
      const { iconUrl, label, detail } = look(of);
      return { type: 'poi', id: `s${of.seq}:${x}:${y}:${z}`, label, detail, x, y, z, iconUrl, iconAnchorX: ICON / 2, iconAnchorY: ICON / 2, listed: false };
    })],
  };
}
