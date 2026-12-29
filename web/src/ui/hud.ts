import type { WorldMeta, Player, Marker } from '../net/api';
import type { LiveStatus } from '../net/liveSocket';
import type { Camera, ViewMode } from '../render/camera';
import type { Quality } from '../render/renderer';
import type { Vec3 } from '../render/math';
import { copyText } from './clipboard';
import { MapInput, type MapPress, type observeViewport } from './input';
import { Places } from './places';
import { PanelTabs, PANES, type Pane } from './panelTabs';

import { applyTitle, clock, statsText } from './hudText';
export { applyTitle, DEFAULT_TITLE, resolveTitle, statsText, type TitleTarget } from './hudText';

interface Callbacks {
  world(id: string): void;
  spawn(): void;
  copy(): Promise<void>;
  /** Click, tap or long press on the map that was not a drag. */
  press?: MapPress;
  /** Only a player choice persists the preset and pins the guard. */
  quality?(q: Quality): void;
  /** Hardware-detected fallback quality used on first visit (when no saved preference exists). */
  defaultQuality?: Quality;
}

const STATUS: Record<LiveStatus, string> = { connecting: '连接中…', open: '实时已连接', closed: '连接已断开，正在重连' };
const PANEL_LABEL = { open: '隐藏面板', closed: '展开面板' } as const;
const COPY_LABEL = '复制坐标链接', COPIED_LABEL = '已复制链接';
const COPY_FAILED = '复制失败，请检查浏览器剪贴板权限';
const FOLLOW_LABEL = '跟随服务器';
const HINT_KEY = 'yuiatlas.hint.dismissed';
const QUALITY_KEY = 'yuiatlas.quality';
const POWER_SAVE_KEY = 'yuiatlas.powerSave';
const HINTS = { map: '左键平移 · 右键旋转 · 滚轮拉近 · 双击聚焦', fly: '左键转向 · WASD 飞行 · 空格上升 · Shift 下降' } as const;
const TOUCH_HINTS = { map: '单指平移 · 双指缩放与旋转 · 双指上下滑动俯仰 · 双击聚焦', fly: '拖动环顾四周 · 方向键与上升下降按钮飞行' } as const;
const HINT_LABEL = { open: '收起操作说明（?）', closed: '操作说明（?）' } as const;
/** First-visit onboarding: the shortcut card folds itself away after this long. */
const HINT_AUTO_MS = 12_000;
const compact = () => window.matchMedia('(max-width: 760px)').matches;

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`地图页面缺少元素：${id}`);
  return node as T;
}
/** Typing targets keep `?` for themselves (own search box, YuiRoad search, selects …). */
function editable(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}
function hintDismissed(): boolean {
  try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; }
}
function rememberHint(): void {
  try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode: dismiss for this visit only */ }
}
function parseQuality(v: string | null | undefined): Quality | null {
  return v === 'ultra' || v === 'fancy' || v === 'fast' ? v : null;
}
export function savedQuality(): Quality | null {
  try {
    return parseQuality(localStorage.getItem(QUALITY_KEY));
  } catch { return null; }
}

export class Hud {
  /** Manual light time in Minecraft ticks, or null to follow the server clock. */
  time: number | null = null;
  shadows = true;
  powerSave = false;
  /** 光影 (shadows, sharper) or 流畅 (no shadows, DPR 1) */
  quality: Quality = 'fancy';
  private readonly events = new AbortController();
  private readonly focus: Vec3 = [0, 0, 0];
  private readonly eye: Vec3 = [0, 0, 0];
  private canvas = byId<HTMLCanvasElement>('map');
  private world = byId<HTMLSelectElement>('world');
  private modes = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-mode]'));
  private panelEl = byId('panel');
  private toggle = byId<HTMLButtonElement>('panel-toggle');
  private input: MapInput;
  private places: Places;
  private readonly coordValues = [NaN, NaN, NaN, NaN];
  private coords = (['coord-x', 'coord-y', 'coord-z', 'coord-h'] as const).map(id => byId(id));
  private stats = byId('stats');
  private tabs: PanelTabs;
  private hint = byId('hint');
  private hintToggle = byId<HTMLButtonElement>('hint-toggle');
  private hintTimer: number | undefined;
  private heading = NaN;
  private needle = byId('needle');
  private qualityChips: HTMLButtonElement[] = [];
  private open = true;
  private mode: ViewMode | null = null;
  private statsAt = -Infinity;
  private toastTimer: number | undefined;
  private copiedTimer: number | undefined;
  private readonly copy = byId<HTMLButtonElement>('copy');
  private readonly toastEl = byId('toast');

  constructor(private camera: Camera, callbacks: Callbacks,
    viewport: ReturnType<typeof observeViewport> = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }) {
    const { signal } = this.events;
    this.input = new MapInput(this.canvas, camera, m => this.setMode(m), signal, viewport, callbacks.press);
    this.places = new Places(p => {
      if (compact()) this.setPanel(false);
      camera.flyTo([...p]); this.canvas.focus({ preventScroll: true });
    }, signal);
    for (const button of this.modes) {
      const mode = button.dataset.mode;
      if (mode === 'orbit' || mode === 'top' || mode === 'fly') button.addEventListener('click', () => this.setMode(mode), { signal });
    }

    // Category tabs: 查找 (default) / 图层 / 显示. Each pane scrolls on its own.
    this.tabs = new PanelTabs(
      Array.from(document.querySelectorAll<HTMLButtonElement>('#panel [role=tab][data-pane]')),
      Object.fromEntries(PANES.map(p => [p, byId(`pane-${p}`)])) as Record<Pane, HTMLElement>,
      pane => { if (pane === 'find' && this.open) this.places.renderList(); },
    );

    // Keep the world visible on first paint, even on wide screens.
    this.toggle.addEventListener('click', () => this.setPanel(!this.open), { signal });
    this.setPanel(false);
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !this.open || !this.panelEl.contains(document.activeElement)) return;
      if (e.target instanceof HTMLInputElement && e.target.type === 'search' && e.target.value) return;
      this.setPanel(false); this.toggle.focus();
    }, { signal });
    this.canvas.addEventListener('pointerdown', () => { if (compact() && this.open) this.setPanel(false); }, { signal });

    this.world.addEventListener('change', () => { this.places.live([], [], this.world.value); callbacks.world(this.world.value); }, { signal });
    byId('spawn').addEventListener('click', () => { if (compact()) this.setPanel(false); callbacks.spawn(); this.canvas.focus({ preventScroll: true }); }, { signal });
    byId('compass').addEventListener('click', () => { camera.resetNorth(); this.canvas.focus({ preventScroll: true }); }, { signal });
    byId('zoom-in').addEventListener('click', () => camera.zoom(1 / 1.35, null), { signal });
    byId('zoom-out').addEventListener('click', () => camera.zoom(1.35, null), { signal });

    let copying = false;
    this.copy.addEventListener('click', async () => {
      if (copying) return;
      copying = true;
      try { await callbacks.copy(); if (signal.aborted) return; this.setCopied(true); this.toast(COPIED_LABEL); }
      catch { if (!signal.aborted) this.toast(COPY_FAILED); }
      finally { copying = false; }
    }, { signal });

    let copyingCoords = false;
    byId('copy-coords').addEventListener('click', async () => {
      this.canvas.focus({ preventScroll: true });
      // Use the last displayed integers, not a camera pose between HUD updates.
      const xyz = this.coordValues.slice(0, 3);
      if (copyingCoords || !xyz.every(Number.isInteger)) return;
      const text = xyz.join(' ');
      copyingCoords = true;
      try { await copyText(text); this.toast(`已复制坐标 ${text}`); }
      catch { this.toast(COPY_FAILED); }
      finally { copyingCoords = false; }
    }, { signal });

    this.initTime();
    const shadows = byId<HTMLInputElement>('shadows');
    shadows.addEventListener('change', () => { this.shadows = shadows.checked; }, { signal });
    this.shadows = shadows.checked;
    const powerSave = byId<HTMLInputElement>('power-save');
    try { this.powerSave = localStorage.getItem(POWER_SAVE_KEY) === '1'; } catch { /* storage unavailable */ }
    powerSave.checked = this.powerSave;
    powerSave.addEventListener('change', () => {
      this.powerSave = powerSave.checked;
      try { localStorage.setItem(POWER_SAVE_KEY, this.powerSave ? '1' : '0'); } catch { /* this visit only */ }
    }, { signal });
    this.initQuality(callbacks);

    // Shortcut card: folded by default; `?` (dock button or key) unfolds it above the mode dock.
    this.hintToggle.addEventListener('click', () => this.setHint(this.hint.hidden !== false), { signal });
    byId('hint-close').addEventListener('click', () => { this.setHint(false); this.canvas.focus({ preventScroll: true }); }, { signal });
    document.addEventListener('keydown', e => {
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !editable(e.target)) { e.preventDefault(); this.setHint(this.hint.hidden !== false); return; }
      if (e.key === 'Escape' && !this.hint.hidden && this.hint.contains(document.activeElement)) { this.setHint(false); this.hintToggle.focus(); }
    }, { signal });
    if (hintDismissed()) this.setHint(false, false);
    else {
      this.setHint(true, false);
      this.hintTimer = window.setTimeout(() => this.setHint(false), HINT_AUTO_MS);
    }

    this.syncMode();
  }

  dispose(): void {
    this.events.abort();
    clearTimeout(this.hintTimer);
    this.setCopied(false);
    clearTimeout(this.toastTimer);
    this.toastEl.hidden = true;
    this.tabs.dispose();
    this.places.dispose();
    this.input.reset();
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  worlds(list: WorldMeta[], selected: string): void {
    const options = list.map(w => {
      const o = document.createElement('option'); o.value = w.id; o.textContent = w.displayName || w.id; return o;
    });
    if (!options.length) { const o = document.createElement('option'); o.value = ''; o.textContent = '暂无世界'; options.push(o); }
    const next = options.find(o => o.value === selected)?.value ?? options[0]!.value;
    if (next !== this.world.value) { this.places.live([], [], next); this.input.endPress(); }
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
    for (const c of chips) c.addEventListener('click', () => set(c.dataset.time ? Number(c.dataset.time) : null), { signal: this.events.signal });
    slider.addEventListener('input', () => set(Number(slider.value)), { signal: this.events.signal });
    set(null);
  }

  private initQuality(callbacks: Callbacks): void {
    this.qualityChips = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-quality]'));
    for (const c of this.qualityChips) {
      const quality = parseQuality(c.dataset.quality);
      if (quality) c.addEventListener('click', () => {
        this.setQuality(quality);
        try { localStorage.setItem(QUALITY_KEY, quality); } catch { /* private mode: this visit only */ }
        callbacks.quality?.(quality);
      }, { signal: this.events.signal });
    }
    this.setQuality(callbacks.defaultQuality ?? savedQuality() ?? 'fast');
  }

  /** Switches active quality preset, updates HUD chips & root `data-quality`. */
  setQuality(q: Quality): void {
    this.quality = q;
    document.documentElement.dataset.quality = q;
    for (const c of this.qualityChips) c.setAttribute('aria-pressed', String(c.dataset.quality === q));
  }

  private setCopied(done: boolean): void {
    clearTimeout(this.copiedTimer);
    const button = this.copy, label = button.querySelector('.label'), icon = button.querySelector('use');
    const text = done ? COPIED_LABEL : COPY_LABEL;
    button.title = text;
    if (label) label.textContent = text;
    icon?.setAttribute('href', done ? '#check' : '#link');
    button.dataset.done = String(done);
    if (done) this.copiedTimer = window.setTimeout(() => this.setCopied(false), 2000);
  }

  toast(text: string): void {
    if (this.events.signal.aborted) return;
    clearTimeout(this.toastTimer);
    this.toastEl.textContent = text;
    this.toastEl.hidden = false;
    this.toastTimer = window.setTimeout(() => { this.toastEl.hidden = true; }, 3200);
  }

  /** Folds or unfolds the shortcut card; any explicit fold is remembered so it stays out of the way. */
  private setHint(open: boolean, remember = true): void {
    clearTimeout(this.hintTimer);
    this.hint.hidden = !open;
    this.hintToggle.setAttribute('aria-expanded', String(open));
    this.hintToggle.title = open ? HINT_LABEL.open : HINT_LABEL.closed;
    if (!open && remember) rememberHint();
  }

  private setPanel(open: boolean): void {
    this.open = open;
    this.statsAt = -Infinity;
    this.panelEl.dataset.open = String(open);
    this.panelEl.inert = !open;
    // The visible label stays the short 「面板」; state lives in aria-expanded and the tooltip.
    this.toggle.setAttribute('aria-expanded', String(open));
    this.toggle.title = open ? PANEL_LABEL.open : PANEL_LABEL.closed;
    if (open && this.tabs.current === 'find') this.places.renderList();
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
    const hints = window.matchMedia('(hover: none) and (pointer: coarse)').matches ? TOUCH_HINTS : HINTS;
    byId('hint-text').textContent = m === 'fly' ? hints.fly : hints.map;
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
    projectionChanged: boolean,
  ): void {
    const focus = this.camera.focus(this.focus);
    if (projectionChanged || this.places.needsProjection) this.places.project(focus, project, this.camera.yaw);
    const now = performance.now();
    if (now - this.statsAt >= 140) {
      this.statsAt = now;
      const eye = this.camera.eye(this.eye);
      const refY = this.camera.referenceY(eye[1]);
      const height = Math.max(0, Math.round(eye[1] - refY));
      const distance = this.camera.mode === 'fly' ? null : this.camera.distance;
      const position = this.camera.mode === 'fly' ? this.camera.flyPos : focus;
      const loaded = readStats();
      const stats = statsText(fps, loaded.macro, loaded.detail, {
        detailWanted: loaded.detailWanted, detailLod: loaded.detailLod, macroLod: loaded.macroLod, distance, overview: loaded.overview,
      });
      for (let i = 0; i < this.coords.length; i++) {
        const value = i === 3 ? height : Math.floor(position[i]!);
        if (this.coordValues[i] === value) continue;
        this.coordValues[i] = value;
        this.coords[i]!.textContent = String(value);
      }
      if (this.stats.textContent !== stats) this.stats.textContent = stats;
    }
    if (projectionChanged && this.heading !== this.camera.yaw) {
      this.heading = this.camera.yaw;
      this.needle.style.transform = `rotate(${-this.heading}rad)`;
    }
  }
}
