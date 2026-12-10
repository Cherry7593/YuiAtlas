import { KEY, parseMarkerSet, parseMarkerSets, type MarkerSet, type MarkerSetSpec } from './markerSets';

export interface Layer { key: string; set: MarkerSet; client: boolean; visible: boolean }

/**
 * Server marker sets of the current world plus page-local client layers. The two never mix:
 * a server refresh (`marker_sets_updated`) replaces only server sets, client layers live until removed.
 * Visibility toggles are remembered per layer key across refreshes and world switches.
 */
export class LayerStore {
  /** Bumped on every change that affects what is drawn or listed. */
  version = 0;
  private world: string | null = null;
  private server: MarkerSet[] = [];
  private client = new Map<string, MarkerSet>();
  private shown = new Map<string, boolean>();
  private cache: Layer[] | null = null;

  constructor(private readonly base: string) {}

  /** Switch worlds: server sets of the old world are dropped until the new ones arrive. */
  setWorld(world: string | null): boolean {
    if (world === this.world) return false;
    this.world = world; this.server = []; this.changed();
    return true;
  }

  /** Apply a `/marker-sets` response; ignored when it belongs to another world. */
  setServer(world: string, json: unknown): boolean {
    if (world !== this.world) return false;
    this.server = parseMarkerSets(json, this.base); this.changed();
    return true;
  }

  addClient(id: string, spec: MarkerSetSpec): void {
    if (typeof id !== 'string' || !KEY.test(id)) throw new TypeError('yuiAtlas.addClientLayer: invalid layer id');
    const set = parseMarkerSet(spec !== null && typeof spec === 'object' ? { ...spec, id } : null, this.base);
    if (!set) throw new TypeError('yuiAtlas.addClientLayer: invalid layer spec');
    this.client.set(id, set); this.changed();
  }

  removeClient(id: string): void {
    if (this.client.delete(id)) this.changed();
  }

  /** Layers of the current world, server first on equal sorting, then by label. */
  layers(): readonly Layer[] {
    if (this.cache) return this.cache;
    const visible = (key: string, s: MarkerSet) => !s.toggleable || (this.shown.get(key) ?? !s.defaultHidden);
    const all: Layer[] = [
      ...this.server.map(set => ({ key: `server:${set.id}`, set, client: false })),
      ...[...this.client.values()].filter(s => s.world === null || s.world === this.world).map(set => ({ key: `client:${set.id}`, set, client: true })),
    ].map(l => ({ ...l, visible: visible(l.key, l.set) }));
    all.sort((a, b) => a.set.sorting - b.set.sorting || Number(a.client) - Number(b.client) || a.set.label.localeCompare(b.set.label));
    return this.cache = all;
  }

  setVisible(key: string, visible: boolean): void {
    if (this.shown.get(key) === visible) return;
    this.shown.set(key, visible); this.changed();
  }

  private changed(): void { this.cache = null; this.version++; }
}
