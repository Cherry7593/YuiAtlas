import type { WorldMeta, Player, Marker, WebFeatures } from '../net/api';
import type { LiveStatus } from '../net/liveSocket';
import { focusHeight, isViewMode, type Camera, type ViewMode } from '../render/camera';
import type { Quality } from '../render/renderer';
import type { Vec3 } from '../render/math';
import { copyText } from './clipboard';
import { formatCoords, GlobalSearch, type Coords } from './globalSearch';
import { ExplorerPanel, type ExplorerHost } from './explorerPanel';
import { HealthPanel, type HealthHost } from './healthPanel';
import { localized, onLocale, t } from './i18n';
import { MapInput, type MapPress, type observeViewport } from './input';
import type { Place } from './placeIndex';
import { Places } from './places';
import { PanelTabs, PANES, type Pane } from './panelTabs';
import { DEFAULT_FEATURES, localStore, readStored, writeStored } from './settings';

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
  /** Opens the popup of an extension marker (`<layer key>/<marker id>`). */
  openMarker?(key: string): void;
  toggleTheme?(): void;
  toggleLocale?(): void;
  health?: HealthHost;
  explorer?: ExplorerHost;
  /** Hardware-detected fallback quality used on first visit (when no saved preference exists). */
  defaultQuality?: Quality;
}

const HINT_KEY = 'yuiatlas.hint.dismissed';
const QUALITY_KEY = 'yuiatlas.quality';
const POWER_SAVE_KEY = 'yuiatlas.powerSave';
/** Listed extension markers appear in the place index under this key prefix. */
const EXT_PLACE = 'marker:ext:';
/** First-visit onboarding: the shortcut card folds itself away after this long. */
const HINT_AUTO_MS = 12_000;
const compact = () => window.matchMedia('(max-width: 760px)').matches;

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(t('errorMissingElement', { id }));
  return node as T;
}
/** Typing targets keep `?` and `/` for themselves (search boxes, extension fields, also inside a shadow root). */
function editable(e: KeyboardEvent): boolean {
  const target = e.composedPath()[0] ?? e.target;
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}
function parseQuality(v: string | null | undefined): Quality | null {
  return v === 'ultra' || v === 'fancy' || v === 'fast' ? v : null;
}
export function savedQuality(): Quality | null {
  return parseQuality(readStored(localStore(), QUALITY_KEY));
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
  private features: WebFeatures = DEFAULT_FEATURES;
  private readonly search: GlobalSearch;
  private readonly health: HealthPanel;
  private readonly explorer: ExplorerPanel | null;
  private title = '';
  private link: LiveStatus = 'connecting';
  /** The socket was open or failed before: a new attempt is a reconnect. */
  private linked = false;
  private showTime: () => void = () => {};

  constructor(private camera: Camera, callbacks: Callbacks,
    viewport: ReturnType<typeof observeViewport> = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }) {
    const { signal } = this.events;
    this.input = new MapInput(this.canvas, camera, m => this.setMode(m), signal, viewport, callbacks.press);
    const go = (place: Place) => {
      if (compact()) this.setPanel(false);
      camera.flyTo([...place.point]); this.canvas.focus({ preventScroll: true });
      if (place.key.startsWith(EXT_PLACE)) callbacks.openMarker?.(place.key.slice(EXT_PLACE.length));
    };
    this.places = new Places(go, signal);
    this.search = new GlobalSearch({
      find: query => this.places.find(query),
      place: go,
      coords: c => this.jump(c),
      leave: () => this.canvas.focus({ preventScroll: true }),
    }, signal);
    this.health = new HealthPanel(callbacks.health && {
      ...callbacks.health,
      go: (world, point) => { if (compact()) this.setPanel(false); callbacks.health!.go(world, point); this.canvas.focus({ preventScroll: true }); },
    }, signal);
    this.explorer = callbacks.explorer ? new ExplorerPanel(callbacks.explorer, {
      view: () => {
        const [x, , z] = camera.mode === 'fly' ? camera.flyPos : camera.target;
        return { x, z, distance: camera.distance };
      },
      go: (x, y, z, distance) => this.visit(x, y, z, distance),
      toast: text => this.toast(text),
      opened: () => { if (this.open) this.setPanel(false); },
    }, signal) : null;
    for (const button of this.modes) {
      const mode = button.dataset.mode;
      if (isViewMode(mode)) button.addEventListener('click', () => this.setMode(mode), { signal });
    }

    // Category tabs: 查找 (default) / 图层 / 监控 (when enabled) / 显示. Each pane scrolls on its own.
    this.tabs = new PanelTabs(
      Array.from(document.querySelectorAll<HTMLButtonElement>('#panel [role=tab][data-pane]')),
      Object.fromEntries(PANES.map(p => [p, byId(`pane-${p}`)])) as Record<Pane, HTMLElement>,
      () => this.paneShown(),
    );

    // Keep the world visible on first paint, even on wide screens.
    this.toggle.addEventListener('click', () => this.setPanel(!this.open), { signal });
    this.setPanel(false);
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !this.open || !this.panelEl.contains(document.activeElement)) return;
      if (e.target instanceof HTMLInputElement && e.target.type === 'search' && e.target.value) return;
      this.setPanel(false); this.toggle.focus();
    }, { signal });
    this.canvas.addEventListener('pointerdown', () => {
      if (!compact()) return;
      if (this.open) this.setPanel(false);
      this.explorer?.setOpen(false);
    }, { signal });

    this.world.addEventListener('change', () => { this.places.live([], [], this.world.value); callbacks.world(this.world.value); }, { signal });
    byId('spawn').addEventListener('click', () => { if (compact()) this.setPanel(false); callbacks.spawn(); this.canvas.focus({ preventScroll: true }); }, { signal });
    byId('health-pill').addEventListener('click', () => { this.tabs.select('health'); this.setPanel(true); }, { signal });
    byId('theme-toggle').addEventListener('click', () => { callbacks.toggleTheme?.(); this.syncTheme(); }, { signal });
    byId('lang-toggle').addEventListener('click', () => callbacks.toggleLocale?.(), { signal });
    byId('compass').addEventListener('click', () => { camera.resetNorth(); this.canvas.focus({ preventScroll: true }); }, { signal });
    byId('zoom-in').addEventListener('click', () => camera.zoom(1 / 1.35, null), { signal });
    byId('zoom-out').addEventListener('click', () => camera.zoom(1.35, null), { signal });

    let copying = false;
    this.copy.addEventListener('click', async () => {
      if (copying) return;
      copying = true;
      try { await callbacks.copy(); if (signal.aborted) return; this.setCopied(true); this.toast(t('copiedLink')); }
      catch { if (!signal.aborted) this.toast(t('copyFailed')); }
      finally { copying = false; }
    }, { signal });

    let copyingCoords = false;
    byId('copy-coords').addEventListener('click', async () => {
      this.canvas.focus({ preventScroll: true });
      // Use the last displayed integers, not a camera pose between HUD updates.
      const xyz = this.coordValues.slice(0, 3);
      if (!this.features.coordsCopy || copyingCoords || !xyz.every(Number.isInteger)) return;
      const text = xyz.join(' ');
      copyingCoords = true;
      try { await copyText(text); this.toast(`${t('copiedCoords')} ${text}`); }
      catch { this.toast(t('copyFailed')); }
      finally { copyingCoords = false; }
    }, { signal });

    this.initTime();
    const shadows = byId<HTMLInputElement>('shadows');
    shadows.addEventListener('change', () => { this.shadows = shadows.checked; }, { signal });
    this.shadows = shadows.checked;
    const powerSave = byId<HTMLInputElement>('power-save');
    this.powerSave = readStored(localStore(), POWER_SAVE_KEY) === '1';
    powerSave.checked = this.powerSave;
    powerSave.addEventListener('change', () => {
      this.powerSave = powerSave.checked;
      writeStored(localStore(), POWER_SAVE_KEY, this.powerSave ? '1' : '0');
    }, { signal });
    this.initQuality(callbacks);

    // Shortcut card: folded by default; `?` (panel button or key) unfolds it above the mode dock.
    this.hintToggle.addEventListener('click', () => {
      const open = this.hint.hidden !== false;
      if (open && compact()) this.setPanel(false); // the sheet would cover the card
      this.setHint(open);
    }, { signal });
    byId('hint-close').addEventListener('click', () => { this.setHint(false); this.canvas.focus({ preventScroll: true }); }, { signal });
    document.addEventListener('keydown', e => {
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (e.key === '?' && plain && !editable(e)) { e.preventDefault(); this.setHint(this.hint.hidden !== false); return; }
      if (e.key === '/' && plain && this.features.globalSearch && !editable(e)) { e.preventDefault(); this.search.focus(); return; }
      if (e.key === 'Escape' && !this.hint.hidden && this.hint.contains(document.activeElement)) {
        this.setHint(false); (this.open ? this.hintToggle : this.canvas).focus({ preventScroll: true });
      }
    }, { signal });
    if (readStored(localStore(), HINT_KEY) === '1') this.setHint(false, false);
    else {
      this.setHint(true, false);
      this.hintTimer = window.setTimeout(() => this.setHint(false), HINT_AUTO_MS);
    }

    this.syncMode();
    this.syncTheme();
    onLocale(() => this.refreshText(), signal);
    for (const type of ['online', 'offline']) window.addEventListener(type, () => this.status(this.link), { signal });
  }

  /** Applies the server's module switches (on every `/meta` refresh). */
  configure(features: WebFeatures): void {
    this.features = features;
    this.search.enabled = features.globalSearch;
    byId('theme-toggle').hidden = !features.themeToggle;
    byId('lang-toggle').hidden = !features.localeToggle;
    byId('coord-badge').dataset.altitude = String(features.altitude);
    this.stats.hidden = !features.stats;
    byId<HTMLButtonElement>('copy-coords').disabled = !features.coordsCopy;
    this.places.configure({ player: features.players, marker: features.markers });
    this.search.refresh();
    byId('show-players-row').hidden = !features.players;
    byId('show-markers-row').hidden = !features.markers;
    this.health.configure({ enabled: features.healthMonitor, showRegions: features.healthShowRegions, players: features.players });
    this.tabs.setHidden('health', !features.healthMonitor);
    this.tabs.setHidden('find', !features.players && !features.markers);
    this.explorer?.setEnabled(features.explorer);
    this.syncHint();
  }

  /** Flies to a structure or a spot in a biome patch; an unknown height keeps the current one. */
  visit(x: number, y: number | null, z: number, distance: number): void {
    if (compact()) this.explorer?.setOpen(false);
    this.camera.flyTo([x, focusHeight(y ?? this.camera.focus()[1]), z], distance);
    this.canvas.focus({ preventScroll: true });
  }

  /** Every tick: search results follow the view. */
  followView(now: number): void { this.explorer?.session.follow(now); }

  /** The live connection was (re)established: the server may have been reloaded with other rules. */
  reconnected(): void { this.explorer?.session.revalidate(); }

  /** Latest report from the live socket (raw; ignored while monitoring is off). */
  healthReport(raw: unknown): void { this.health.update(raw); }

  private refreshText(): void {
    this.setTitle(this.title);
    this.status(this.link);
    this.setPanelTitle();
    this.setCopied(this.copy.dataset.done === 'true');
    this.syncTheme(); this.syncHint(); this.showTime();
    this.places.refreshText(); this.search.refresh(); this.health.render(); this.explorer?.refreshText();
    this.statsAt = -Infinity;
  }

  /** The theme button names the theme it switches to. */
  syncTheme(): void {
    const dark = document.documentElement.dataset.theme === 'dark', button = byId('theme-toggle');
    button.title = t(dark ? 'themeToLight' : 'themeToDark');
    button.querySelector('use')?.setAttribute('href', dark ? '#sun' : '#moon');
    const label = button.querySelector('.label');
    if (label) label.textContent = t(dark ? 'themeLight' : 'themeDark');
  }

  private jump(c: Coords): void {
    if (compact()) this.setPanel(false);
    const y = c.y ?? this.camera.focus()[1];
    this.camera.flyTo([c.x, focusHeight(y), c.z]);
    this.toast(`${t('jumpedCoords')} ${formatCoords(c)}`);
  }

  private paneShown(): void {
    if (!this.open) return;
    if (this.tabs.current === 'find') this.places.renderList();
    else if (this.tabs.current === 'health') void this.health.opened();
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
    if (!options.length) { const o = document.createElement('option'); o.value = ''; localized(o, 'worldEmpty'); options.push(o); }
    const next = options.find(o => o.value === selected)?.value ?? options[0]!.value;
    if (next !== this.world.value) { this.places.live([], [], next); this.input.endPress(); }
    this.world.replaceChildren(...options); this.world.value = next; this.world.disabled = !list.length;
    byId<HTMLButtonElement>('spawn').disabled = !list.length;
    this.health.setWorld(next || null);
    this.explorer?.session.setWorld(next || null);
  }

  status(s: LiveStatus): void {
    this.link = s;
    const el = byId('sync'), offline = s !== 'open' && (navigator.onLine === false || this.events.signal.aborted);
    if (s !== 'connecting') this.linked = true;
    el.dataset.state = offline ? 'closed' : s;
    const text = t(s === 'open' ? 'syncLive' : offline ? 'syncOffline' : this.linked ? 'syncReconnecting' : 'syncConnecting');
    if (el.textContent !== text) el.textContent = text;
  }

  setAvatarUrl(template: string): void { this.places.avatarUrl = template; }

  /** Applies the server-configured `web.title`; blank keeps the localized default. */
  setTitle(title: string): void { this.title = title; applyTitle(document, title); }

  live(players: readonly Player[], markers: readonly Marker[], world: string, listed?: readonly Marker[]): void { this.places.live(players, markers, world, listed); this.search.refresh(); }

  notice(kind: string, text: string): void {
    const el = byId('notice'); el.dataset.kind = kind; el.textContent = text; el.hidden = !text;
  }

  private initTime(): void {
    const chips = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-time]'));
    const slider = byId<HTMLInputElement>('time'), out = byId<HTMLOutputElement>('time-out');
    const wrap = slider.closest<HTMLElement>('.slider');
    const set = (time: number | null) => {
      this.time = time;
      if (time !== null) slider.value = String(time);
      const key = time === null ? '' : String(time);
      for (const c of chips) c.setAttribute('aria-pressed', String(c.dataset.time === key));
      this.showTime();
      if (wrap) wrap.dataset.following = String(time === null);
    };
    this.showTime = () => {
      const text = this.time === null ? t('timeFollow') : clock(this.time);
      out.textContent = text; slider.setAttribute('aria-valuetext', text);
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
        writeStored(localStore(), QUALITY_KEY, quality);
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
    const button = this.copy;
    button.title = t(done ? 'copiedLink' : 'copyLinkTitle');
    button.querySelector('use')?.setAttribute('href', done ? '#check' : '#link');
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
    if (!open && remember) writeStored(localStore(), HINT_KEY, '1');
  }

  private setPanel(open: boolean): void {
    this.open = open;
    if (open) this.explorer?.setOpen(false);
    this.statsAt = -Infinity;
    this.panelEl.dataset.open = String(open);
    this.panelEl.inert = !open;
    // The visible label stays the short 「面板」; state lives in aria-expanded and the tooltip.
    this.toggle.setAttribute('aria-expanded', String(open));
    this.setPanelTitle();
    this.paneShown();
  }

  private setPanelTitle(): void { this.toggle.title = t(this.open ? 'panelToggleOpen' : 'panelToggleClosed'); }

  private setMode(mode: ViewMode): void {
    const changed = this.camera.mode !== mode;
    this.camera.setMode(mode); this.syncMode(); this.canvas.focus({ preventScroll: true });
    if (changed && mode === 'fly') this.toast(window.matchMedia('(pointer: coarse)').matches
      ? t('flyToastTouch') : t('flyToast'));
  }

  private syncMode(): void {
    const m = this.camera.mode;
    if (m === this.mode) return;
    this.mode = m; this.canvas.dataset.mode = m; this.input.reset();
    for (const button of this.modes) button.setAttribute('aria-pressed', String(button.dataset.mode === m));
    byId('flight').hidden = m !== 'fly';
    this.syncHint();
    if (m !== 'fly' && document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  private syncHint(): void {
    const touch = window.matchMedia('(hover: none) and (pointer: coarse)').matches, fly = this.mode === 'fly';
    byId('hint-text').textContent = t(fly ? touch ? 'hintFlyTouch' : 'hintFly' : touch ? 'hintTouch' : 'hintText');
    // No `/` shortcut without the search box.
    byId('hint-keys').textContent = t('hintKeys').split(' · ').filter(k => this.features.globalSearch || !k.startsWith('/ ')).join(' · ');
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
