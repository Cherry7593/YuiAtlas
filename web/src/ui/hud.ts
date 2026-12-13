import type { WorldMeta, Player, Marker } from '../net/api';
import type { LiveStatus } from '../net/liveSocket';
import type { Camera, ViewMode } from '../render/camera';
import type { Quality } from '../render/renderer';
import type { Vec3 } from '../render/math';
import { MapInput } from './input';
import { Places } from './places';

interface Callbacks {
  world(id: string): void;
  spawn(): void;
  copy(): Promise<void>;
  /** Fired whenever quality changes; `manual` is true when triggered by a user click. */
  quality?(q: Quality, manual: boolean): void;
  /** Hardware-detected fallback quality used on first visit (when no saved preference exists). */
  defaultQuality?: Quality;
}

const STATUS: Record<LiveStatus, string> = { connecting: '连接中…', open: '实时已连接', closed: '连接已断开，正在重连' };
const PANEL_LABEL = { open: '隐藏面板', closed: '展开面板' } as const;
const COPY_LABEL = '复制坐标链接', COPIED_LABEL = '已复制链接';
const FOLLOW_LABEL = '跟随服务器';
const HINT_KEY = 'yuiatlas.hint.dismissed';
const QUALITY_KEY = 'yuiatlas.quality';
const POWER_SAVE_KEY = 'yuiatlas.powerSave';
const HINTS = { map: '左键平移 · 右键旋转 · 滚轮拉近 · 双击聚焦', fly: '左键转向 · WASD 飞行 · 空格上升 · Shift 下降' } as const;
const compact = () => window.matchMedia('(max-width: 760px)').matches;

/** Open-source default title, used when the server leaves `web.title` empty. */
export const DEFAULT_TITLE = 'YuiAtlas 3D 地图';

/** Minimal DOM surface touched by [applyTitle] (lets tests run without a browser). */
export interface TitleTarget {
  title: string;
  querySelector(selector: string): { textContent: string | null; setAttribute?(name: string, value: string): void } | null;
}

/** Resolves the configured title: trimmed server value, or [DEFAULT_TITLE] when blank/missing. */
export function resolveTitle(title: string | null | undefined): string {
  const t = (title ?? '').replace(/\s+/g, ' ').trim();
  return t || DEFAULT_TITLE;
}

/** Writes the title into the tab, the brand heading, the splash card and the main landmark label. */
export function applyTitle(doc: TitleTarget, title: string | null | undefined): string {
  const text = resolveTitle(title);
  if (doc.title !== text) doc.title = text;
  for (const sel of ['.brand h1', '.splash-title']) {
    const node = doc.querySelector(sel);
    if (node && node.textContent !== text) node.textContent = text;
  }
  doc.querySelector('main')?.setAttribute?.('aria-label', text);
  return text;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`地图页面缺少元素：${id}`);
  return node as T;
}
/** Minecraft day ticks → wall clock (tick 0 = 06:00). */
function clock(ticks: number): string {
  const minutes = Math.round(((ticks / 1000 + 6) % 24) * 60) % 1440;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}
function hintDismissed(): boolean {
  try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; }
}
function rememberHint(): void {
  try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode: dismiss for this visit only */ }
}
function parseQuality(v: string | null | undefined, fallback: Quality = 'fancy'): Quality {
  return v === 'ultra' || v === 'fancy' || v === 'fast' ? v : fallback;
}
export function savedQuality(): Quality | null {
  try {
    const q = localStorage.getItem(QUALITY_KEY);
    return q === 'fast' || q === 'fancy' || q === 'ultra' ? q : null;
  } catch { return null; }
}

export class Hud {
  /** Manual light time in Minecraft ticks, or null to follow the server clock. */
  time: number | null = null;
  shadows = true;
  powerSave = false;
  /** 光影 (shadows, sharper) or 流畅 (no shadows, DPR 1) */
  quality: Quality = 'fancy';
  private canvas = byId<HTMLCanvasElement>('map');
  private world = byId<HTMLSelectElement>('world');
  private modes = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-mode]'));
  private panelEl = byId('panel');
  private toggle = byId<HTMLButtonElement>('panel-toggle');
  private input: MapInput;
  private places: Places;
  private coords = byId('coords');
  private stats = byId('stats');
  private needle = byId('needle');
  private qualityChips: HTMLButtonElement[] = [];
  private onQualityChange?: (q: Quality, manual: boolean) => void;
  private open = true;
  private mode: ViewMode | null = null;
  private statsAt = -Infinity;
  private toastTimer: number | undefined;
  private copiedTimer: number | undefined;

  constructor(private camera: Camera, callbacks: Callbacks) {
    this.input = new MapInput(this.canvas, camera, m => this.setMode(m));
    this.places = new Places(p => {
      if (compact()) this.setPanel(false);
      camera.flyTo([...p]); this.canvas.focus({ preventScroll: true });
    });
    for (const button of this.modes) button.onclick = () => this.setMode(button.dataset.mode as ViewMode);

    // Keep the world visible on first paint, even on wide screens.
    this.toggle.onclick = () => this.setPanel(!this.open);
    this.setPanel(false);
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !this.open || !this.panelEl.contains(document.activeElement)) return;
      if (e.target instanceof HTMLInputElement && e.target.type === 'search' && e.target.value) return;
      this.setPanel(false); this.toggle.focus();
    });
    this.canvas.addEventListener('pointerdown', () => { if (compact() && this.open) this.setPanel(false); });

    this.world.onchange = () => { this.places.live([], [], this.world.value); callbacks.world(this.world.value); };
    byId('spawn').onclick = () => { if (compact()) this.setPanel(false); callbacks.spawn(); this.canvas.focus({ preventScroll: true }); };
    byId('zoom-in').onclick = () => camera.zoom(1 / 1.35, null);
    byId('zoom-out').onclick = () => camera.zoom(1.35, null);

    const copy = byId<HTMLButtonElement>('copy');
    let copying = false;
    copy.onclick = async () => {
      if (copying) return;
      copying = true;
      try { await callbacks.copy(); this.copied(copy); this.toast(COPIED_LABEL); }
      catch { this.toast('复制失败，请检查浏览器剪贴板权限'); }
      finally { copying = false; }
    };

    this.initTime();
    const shadows = byId<HTMLInputElement>('shadows');
    shadows.onchange = () => { this.shadows = shadows.checked; };
    this.shadows = shadows.checked;
    const powerSave = byId<HTMLInputElement>('power-save');
    try { this.powerSave = localStorage.getItem(POWER_SAVE_KEY) === '1'; } catch { /* storage unavailable */ }
    powerSave.checked = this.powerSave;
    powerSave.onchange = () => {
      this.powerSave = powerSave.checked;
      try { localStorage.setItem(POWER_SAVE_KEY, this.powerSave ? '1' : '0'); } catch { /* this visit only */ }
    };
    this.initQuality(callbacks.quality, callbacks.defaultQuality ?? 'fancy');

    const hint = byId('hint');
    if (hintDismissed()) hint.hidden = true;
    byId('hint-close').onclick = () => { hint.hidden = true; rememberHint(); this.canvas.focus({ preventScroll: true }); };

    this.syncMode();
  }

  worlds(list: WorldMeta[], selected: string): void {
    const options = list.map(w => {
      const o = document.createElement('option'); o.value = w.id; o.textContent = w.displayName || w.id; return o;
    });
    if (!options.length) { const o = document.createElement('option'); o.value = ''; o.textContent = '暂无世界'; options.push(o); }
    const next = options.find(o => o.value === selected)?.value ?? options[0]!.value;
    if (next !== this.world.value) this.places.live([], [], next);
    this.world.replaceChildren(...options); this.world.value = next; this.world.disabled = !list.length;
    byId<HTMLButtonElement>('spawn').disabled = !list.length;
  }

  status(s: LiveStatus): void {
    const el = byId('sync'); el.dataset.state = s;
    const text = STATUS[s];
    if (el.textContent !== text) el.textContent = text;
  }

  setAvatarUrl(template: string): void { this.places.avatarUrl = template; }

  /** Applies the server-configured `web.title`; blank keeps [DEFAULT_TITLE]. */
  setTitle(title: string): void { applyTitle(document, title); }

  live(players: readonly Player[], markers: readonly Marker[], world: string, listed?: readonly Marker[]): void { this.places.live(players, markers, world, listed); }

  notice(kind: string, text: string): void {
    const el = byId('notice'); el.dataset.kind = kind; el.textContent = text; el.hidden = !text;
  }

  private initTime(): void {
    const chips = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-time]'));
    const slider = byId<HTMLInputElement>('time'), out = byId<HTMLOutputElement>('time-out');
    const wrap = slider.closest<HTMLElement>('.slider');
    const set = (t: number | null) => {
      this.time = t;
      if (t !== null) slider.value = String(t);
      const key = t === null ? '' : String(t);
      for (const c of chips) c.setAttribute('aria-pressed', String(c.dataset.time === key));
      const text = t === null ? FOLLOW_LABEL : clock(t);
      out.textContent = text; slider.setAttribute('aria-valuetext', text);
      if (wrap) wrap.dataset.following = String(t === null);
    };
    for (const c of chips) c.onclick = () => set(c.dataset.time ? Number(c.dataset.time) : null);
    slider.addEventListener('input', () => set(Number(slider.value)));
    set(null);
  }

  private initQuality(onChange?: (q: Quality, manual: boolean) => void, fallback: Quality = 'fancy'): void {
    this.onQualityChange = onChange;
    this.qualityChips = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-quality]'));
    for (const c of this.qualityChips) c.onclick = () => this.setQuality(parseQuality(c.dataset.quality), true, true);
    this.setQuality(savedQuality() ?? fallback, false, false);
  }

  /** Switches active quality preset, updates HUD chips & root `data-quality` (toggling CSS blur). */
  setQuality(q: Quality, persist = false, manual = false): void {
    this.quality = q;
    document.documentElement.dataset.quality = q;
    for (const c of this.qualityChips) c.setAttribute('aria-pressed', String(c.dataset.quality === q));
    if (persist) {
      try { localStorage.setItem(QUALITY_KEY, q); } catch { /* private mode: this visit only */ }
    }
    if (persist || manual) this.onQualityChange?.(q, manual);
  }

  private copied(button: HTMLButtonElement): void {
    const label = button.querySelector('.label'), icon = button.querySelector('use');
    const apply = (done: boolean) => {
      const text = done ? COPIED_LABEL : COPY_LABEL;
      button.title = text; if (label) label.textContent = text;
      icon?.setAttribute('href', done ? '#check' : '#link'); button.dataset.done = String(done);
    };
    clearTimeout(this.copiedTimer); apply(true);
    this.copiedTimer = window.setTimeout(() => apply(false), 2000);
  }

  toast(text: string): void {
    const el = byId('toast'); clearTimeout(this.toastTimer); el.textContent = text; el.hidden = false;
    this.toastTimer = window.setTimeout(() => { el.hidden = true; }, 3200);
  }

  private setPanel(open: boolean): void {
    this.open = open;
    this.statsAt = -Infinity;
    this.panelEl.dataset.open = String(open);
    this.panelEl.inert = !open;
    const text = open ? PANEL_LABEL.open : PANEL_LABEL.closed;
    this.toggle.setAttribute('aria-expanded', String(open));
    this.toggle.title = text;
    const label = this.toggle.querySelector('.label');
    if (label) label.textContent = text;
    if (open) this.places.renderList();
  }

  private setMode(mode: ViewMode): void {
    const changed = this.camera.mode !== mode;
    this.camera.setMode(mode); this.syncMode(); this.canvas.focus({ preventScroll: true });
    if (changed && mode === 'fly') this.toast(window.matchMedia('(pointer: coarse)').matches
      ? '拖动环顾四周，按住方向键与上升下降按钮飞行'
      : '点击地图锁定鼠标，WASD 飞行，Space 上升，Shift 下降，Ctrl 加速，Esc 释放');
  }

  private syncMode(): void {
    const m = this.camera.mode;
    if (m === this.mode) return;
    this.mode = m; this.canvas.dataset.mode = m; this.input.reset();
    for (const button of this.modes) button.setAttribute('aria-pressed', String(button.dataset.mode === m));
    byId('flight').hidden = m !== 'fly';
    byId('hint-text').textContent = m === 'fly' ? HINTS.fly : HINTS.map;
    if (m !== 'fly' && document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  get needsUpdate(): boolean { return this.places.needsProjection || this.statsAt === -Infinity; }

  /** Held keys and the flight pad must keep integrating even on skipped draws. */
  updateInput(dt: number): void {
    this.syncMode(); this.input.update(dt);
  }

  update(
    fps: number,
    readStats: () => { macro: number; detail: number; detailWanted?: number; detailLod?: number | null; macroLod?: number | null; overview?: number },
    project: (p: Vec3) => [number, number] | null,
  ): void {
    const focus = this.camera.focus();
    this.places.project(focus, project, this.camera.yaw);
    const now = performance.now();
    if (now - this.statsAt >= 140) {
      this.statsAt = now;
      const eye = this.camera.eye();
      const refY = this.camera.mode === 'fly' ? Math.min(eye[1], 64) : this.camera.target[1];
      const height = Math.max(0, Math.round(eye[1] - refY));
      const distance = this.camera.mode === 'fly' ? null : this.camera.distance;
      const [x, y, z] = (this.camera.mode === 'fly' ? this.camera.flyPos : focus).map(Math.floor);
      const coords = `X ${x}  Y ${y}  Z ${z} · 镜头高 ${height}`;
      const loaded = readStats();
      const stats = statsText(fps, loaded.macro, loaded.detail, {
        detailWanted: loaded.detailWanted, detailLod: loaded.detailLod, macroLod: loaded.macroLod, distance, overview: loaded.overview,
      });
      if (this.coords.textContent !== coords) this.coords.textContent = coords;
      if (this.stats.textContent !== stats) this.stats.textContent = stats;
      this.needle.style.transform = `rotate(${-this.camera.yaw}rad)`;
    }
  }
}

export interface StatsMeta {
  detailWanted?: number;
  detailLod?: number | null;
  macroLod?: number | null;
  distance?: number | null;
  /** 2D overview tiles on screen. */
  overview?: number;
}

/** Placeholder HUD wording for the 2D overview (pending the maintainer's final copy). */
export const HUD_OVERVIEW = '2D';
export const HUD_OVERVIEW_TILES = '图块';

/** Status line: FPS, current render mode (大块 / 精细 + finest LOD), counts, and orbit view distance. */
export function statsText(fps: number, macro: number, detail: number, meta?: StatsMeta): string {
  const lod = (n: number | null | undefined) => (n !== null && n !== undefined ? ` LOD${n}` : '');
  const mode = detail > 0
    ? `精细${lod(meta?.detailLod)}`
    : (meta?.detailWanted ?? 0) > 0
      ? `大块${lod(meta?.macroLod)} 加载精细中`
      : `大块${lod(meta?.macroLod)}`;
  if (detail === 0 && macro === 0 && (meta?.overview ?? 0) > 0) {
    const parts = [`${Math.round(fps)} FPS`, HUD_OVERVIEW, `${meta!.overview} ${HUD_OVERVIEW_TILES}`];
    if (meta?.distance !== null && meta?.distance !== undefined) parts.push(`视距 ${Math.round(meta.distance)}`);
    return parts.join(' · ');
  }
  const counts = detail > 0 ? `${detail} 精细 / ${macro} 大块` : `${macro} 大块`;
  const parts = [`${Math.round(fps)} FPS`, mode, counts];
  if (meta?.distance !== null && meta?.distance !== undefined) parts.push(`视距 ${Math.round(meta.distance)}`);
  return parts.join(' · ');
}
