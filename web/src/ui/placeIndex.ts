/**
 * Data side of the 查找 panel and the HUD pins: the players and markers of the current world as searchable
 * entries. No DOM here.
 *
 * Markers are static between marker updates, players move several times a second. The marker half (one object
 * and one lower-cased search string per marker, up to tens of thousands with extension layers) is therefore
 * built once per world and source version — the identity of the `markers` and `listed` arrays, which their owners
 * replace only when the content changes — and reused across every player update. Players are updated in place:
 * an entry is created when a player appears and its name is lower-cased again only when it changes.
 */
import type { Marker, Player } from '../net/api';
import type { Vec3 } from '../render/math';

export type PlaceKind = 'player' | 'marker';
/** `yaw` is the Minecraft body yaw in degrees (0 = south/+Z, 90 = west/−X); null for markers. */
/** `pinned`: false for extension markers, which the extension layer draws itself (they are only indexed here). */
export interface Place {
  key: string; kind: PlaceKind; name: string; search: string; point: Vec3; yaw: number | null; color: string; pinned: boolean;
}

/** Stable per-player colour so the avatar block, pin and list row agree across reconnects. */
export function avatarColor(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `hsl(${(h >>> 0) % 360} 46% 40%)`;
}

const finite = (x: number, y: number, z: number) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);
/** Default `listed`: one shared array, so leaving it out does not look like new markers on every call. */
export const NO_LISTED: readonly Marker[] = Object.freeze([]);

export class PlaceIndex {
  readonly groups: Record<PlaceKind, Place[]> = { player: [], marker: [] };
  /** Markers the HUD pins itself (server markers), without the extension ones. */
  pinnedMarkers: Place[] = [];
  /** Bumped whenever the marker half was rebuilt. */
  markerVersion = 0;
  /** How often each half was rebuilt / how many player entries were created (diagnostics, tests). */
  readonly stats = { markerBuilds: 0, playerUpdates: 0, playersCreated: 0 };

  private players = new Map<string, Place>();
  private markers = new Map<string, Place>();
  private world: string | null = null;
  private markerSource: readonly Marker[] | null = null;
  private listedSource: readonly Marker[] | null = null;
  private filter: { query: string; version: number; list: Place[] } | null = null;

  get size(): number {
    return this.players.size + this.markers.size;
  }

  /** Entry by its key (`player:<uuid>` / `marker:<id>`). */
  get(key: string): Place | undefined {
    return key.startsWith('player:') ? this.players.get(key.slice(7)) : this.markers.get(key);
  }

  /**
   * Applies a live update. Returns whether the marker half was rebuilt (a new world, or another `markers` /
   * `listed` array than last time); otherwise only the players were touched.
   */
  update(players: readonly Player[], markers: readonly Marker[], world: string, listed: readonly Marker[] = NO_LISTED): boolean {
    const rebuilt = world !== this.world || markers !== this.markerSource || listed !== this.listedSource;
    if (rebuilt) {
      this.world = world; this.markerSource = markers; this.listedSource = listed;
      const map = new Map<string, Place>(), all: Place[] = [], pinned: Place[] = [];
      const add = (m: Marker, pin: boolean) => {
        const key = `marker:${m.id}`;
        if (map.has(key) || !finite(m.x, m.y, m.z)) return;
        const entry: Place = { key, kind: 'marker', name: m.label, search: m.label.toLocaleLowerCase(), point: [m.x, m.y, m.z], yaw: null, color: avatarColor(m.id), pinned: pin };
        map.set(key, entry); all.push(entry);
        if (pin) pinned.push(entry);
      };
      for (const m of markers) add(m, true);
      for (const m of listed) add(m, false);
      this.markers = map; this.groups.marker = all; this.pinnedMarkers = pinned;
      this.markerVersion++; this.stats.markerBuilds++; this.filter = null;
    }
    const before = this.players, next = new Map<string, Place>(), list: Place[] = [];
    for (const p of players) {
      if (p.world !== world || next.has(p.uuid) || !finite(p.x, p.y, p.z)) continue;
      const yaw = Number.isFinite(p.yaw) ? p.yaw : null;
      let entry = before.get(p.uuid);
      if (entry) {
        if (entry.name !== p.name) { entry.name = p.name; entry.search = p.name.toLocaleLowerCase(); }
        entry.point[0] = p.x; entry.point[1] = p.y; entry.point[2] = p.z; entry.yaw = yaw;
      } else {
        entry = { key: `player:${p.uuid}`, kind: 'player', name: p.name, search: p.name.toLocaleLowerCase(), point: [p.x, p.y, p.z], yaw, color: avatarColor(p.uuid), pinned: true };
        this.stats.playersCreated++;
      }
      next.set(p.uuid, entry); list.push(entry);
    }
    this.players = next; this.groups.player = list;
    this.stats.playerUpdates++;
    return rebuilt;
  }

  /** Entries of `kind` whose name contains `query` (already trimmed and lower-cased; empty = all). */
  filtered(kind: PlaceKind, query: string): Place[] {
    const all = this.groups[kind];
    if (!query) return all;
    if (kind === 'player') return all.filter(p => p.search.includes(query));
    // A search over the markers is reused until the query or the markers change: player updates arrive several
    // times a second while the panel is open.
    const f = this.filter;
    if (f && f.query === query && f.version === this.markerVersion) return f.list;
    const list = all.filter(p => p.search.includes(query));
    this.filter = { query, version: this.markerVersion, list };
    return list;
  }
}

/**
 * Wraps `run` so that any number of calls within one task run it once, on a microtask: a socket snapshot
 * notifies players, then markers of every world, one after the other.
 */
export function coalesced(run: () => void, schedule: (cb: () => void) => void = queueMicrotask): () => void {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    schedule(() => { queued = false; run(); });
  };
}
