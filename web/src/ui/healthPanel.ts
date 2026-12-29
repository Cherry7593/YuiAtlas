import type { MarkerSetSpec } from '../ext/markerSets';
import type { Vec3 } from '../render/math';
import { headline, healthLevel, msptLevel, parseHealth, percent, REGION_Y, regionLayer, regionRows, tpsLevel, type RegionHealth, type ServerHealth } from './health';
import { t, type MessageKey } from './i18n';
import { localStore, readStored, writeStored } from './settings';

export interface HealthHost {
  /** Shows (or with null removes) the region outlines. */
  layer(spec: MarkerSetSpec | null): void;
  /** `GET /api/v1/health`, used only when the panel is opened before the socket delivered a report. */
  fetch(): Promise<unknown>;
  go(world: string, point: Vec3): void;
}
interface Options { enabled: boolean; showRegions: boolean; players: boolean }
type Row = { el: HTMLButtonElement; name: HTMLElement; at: HTMLElement; load: HTMLElement };

const REGIONS_KEY = 'yuiatlas.healthRegions';
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = className; return node;
}
function setText(node: Element, text: string): void { if (node.textContent !== text) node.textContent = text; }

/** The 监控 pane, the pill in the tool bar and the region layer, all fed from one report. */
export class HealthPanel {
  private report: ServerHealth | null = null;
  private world: string | null = null;
  private options: Options = { enabled: false, showRegions: true, players: true };
  private requested = false;
  private layerShown = false;
  private readonly pill = byId<HTMLButtonElement>('health-pill');
  private readonly pillTps = byId('health-pill-tps');
  private readonly pillMspt = byId('health-pill-mspt');
  private readonly title = byId('health-title');
  private readonly note = byId('health-note');
  private readonly figures = byId('health-figures');
  private readonly regions = byId('health-regions');
  private readonly toggle = byId<HTMLInputElement>('health-show-regions');
  private readonly list = byId('health-list');
  private readonly empty = byId('health-empty');
  private readonly cells = new Map<MessageKey, { name: HTMLElement; value: HTMLElement }>();
  private cellKeys = '';
  private readonly rows = new Map<string, Row>();

  constructor(private readonly host: HealthHost | undefined, private readonly signal: AbortSignal) {
    this.toggle.checked = readStored(localStore(), REGIONS_KEY) === '1';
    this.toggle.addEventListener('change', () => {
      writeStored(localStore(), REGIONS_KEY, this.toggle.checked ? '1' : '0');
      this.syncLayer();
    }, { signal });
  }

  configure(options: Options): void {
    const { enabled, showRegions, players } = this.options;
    if (enabled === options.enabled && showRegions === options.showRegions && players === options.players) return;
    this.options = options;
    if (!options.enabled) { this.report = null; this.requested = false; }
    this.render();
  }

  update(raw: unknown): void {
    const report = parseHealth(raw);
    if (!report || !this.options.enabled) return;
    this.report = report; this.render();
  }

  setWorld(world: string | null): void {
    if (world === this.world) return;
    this.world = world; this.render();
  }

  /** The pane came into view: ask once over HTTP when the socket has not delivered anything yet. */
  async opened(): Promise<void> {
    if (!this.options.enabled || this.report || this.requested || !this.host) return;
    this.requested = true;
    try {
      const raw = await this.host.fetch();
      // A socket report that arrived meanwhile is newer.
      if (!this.report && !this.signal.aborted) this.update(raw);
    } catch (err) {
      // Not asked again: the socket delivers the next sample anyway.
      if (!this.signal.aborted) console.warn('YuiAtlas', err);
    }
  }

  render(): void {
    const { enabled, showRegions } = this.options, h = this.report, head = headline(h);
    this.pill.hidden = !enabled;
    if (enabled) {
      this.pill.dataset.level = head?.level ?? 'waiting';
      setText(this.pillTps, head ? head.tps.toFixed(1) : '—');
      setText(this.pillMspt, head ? head.mspt.toFixed(1) : '—');
      const label = head ? t('healthPillLabel', { tps: head.tps.toFixed(1), mspt: head.mspt.toFixed(1) }) : t('healthWaiting');
      this.pill.title = label; this.pill.setAttribute('aria-label', label);
      const folia = !!head && h!.folia;
      setText(this.title, t(folia ? 'healthFoliaTitle' : 'healthTitle'));
      this.note.hidden = folia;
      setText(this.note, folia ? '' : t(head ? 'healthNonFolia' : 'healthWaiting'));
      this.renderFigures(head ? h! : null);
      this.regions.hidden = !folia || !showRegions;
      if (!this.regions.hidden) this.renderRegions(regionRows(h!, this.world));
    }
    this.syncLayer();
  }

  private renderFigures(h: ServerHealth | null): void {
    const tps = (v: number) => ({ text: v.toFixed(1), level: tpsLevel(v) });
    const mspt = (v: number) => ({ text: v.toFixed(1), level: msptLevel(v) });
    const plain = (text: string) => ({ text, level: '' });
    const list: [MessageKey, { text: string; level: string }][] = !h ? [] : h.folia ? [
      ['healthMinTps', tps(h.minTps)], ['healthMedianMspt', mspt(h.medianMspt)],
      ['healthMedianTps', tps(h.medianTps)], ['healthMaxMspt', mspt(h.maxMspt)],
      ['healthRegionCount', plain(String(h.regionCount))], ['healthThreads', plain(percent(h.overallPercent))],
    ] : [['healthGlobalTps', tps(h.globalTps)], ['healthGlobalMspt', mspt(h.globalMspt)]];
    this.figures.hidden = !list.length;
    const keys = list.map(([key]) => key).join();
    if (keys !== this.cellKeys) {
      this.cellKeys = keys; this.cells.clear();
      this.figures.replaceChildren(...list.map(([key]) => {
        const cell = el('div', 'figure'), name = el('dt'), value = el('dd');
        cell.append(name, value); this.cells.set(key, { name, value });
        return cell;
      }));
    }
    for (const [key, { text, level }] of list) {
      const cell = this.cells.get(key)!;
      setText(cell.name, t(key)); setText(cell.value, text);
      cell.value.dataset.level = level;
    }
  }

  /** One row per region, kept across samples: a focused row stays on its region when the order changes. */
  private renderRegions(regions: RegionHealth[]): void {
    const keyOf = (r: RegionHealth) => `${r.world}/${r.centerX}/${r.centerZ}`;
    const keys = new Set(regions.map(keyOf)), focused = document.activeElement;
    for (const [key, row] of this.rows) if (!keys.has(key)) { row.el.remove(); this.rows.delete(key); }
    regions.forEach((region, i) => {
      const key = keyOf(region);
      let row = this.rows.get(key);
      if (!row) this.rows.set(key, row = this.row(region));
      row.el.dataset.level = healthLevel(region.tps, region.mspt);
      setText(row.name, region.worldName);
      setText(row.at, `${region.centerX} / ${region.centerZ} · ${percent(region.utilisation * 100)}`);
      setText(row.load, `${region.tps.toFixed(1)} TPS · ${region.mspt.toFixed(1)} ms`);
      if (this.list.children[i] !== row.el) this.list.insertBefore(row.el, this.list.children[i] ?? null);
    });
    // Moving a node drops its focus.
    for (const { el: button } of this.rows.values()) if (button === focused && document.activeElement !== button) button.focus({ preventScroll: true });
    this.empty.hidden = regions.length > 0;
  }

  /** World and centre identify a region, so the target of a row never changes. */
  private row({ world, centerX, centerZ }: RegionHealth): Row {
    const button = el('button', 'region-row'), text = el('span', 'name'), name = el('span', 'label'), at = el('small'), load = el('span', 'load');
    button.type = 'button';
    text.append(name, at); button.append(el('i', 'level'), text, load);
    button.addEventListener('click', () => this.host?.go(world, [centerX, REGION_Y, centerZ]), { signal: this.signal });
    return { el: button, name, at, load };
  }

  private syncLayer(): void {
    const h = this.report, { enabled, showRegions, players } = this.options;
    const wanted = enabled && showRegions && this.toggle.checked && !!h?.folia && h.sampledAtMs > 0 && this.world !== null;
    if (!wanted && !this.layerShown) return;
    this.layerShown = wanted;
    this.host?.layer(wanted ? regionLayer(h!, this.world!, players) : null);
  }
}
