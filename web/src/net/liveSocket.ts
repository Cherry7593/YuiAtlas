/** `/ws/v1/live`: accept a complete snapshot before applying deltas from each connection. */
import type { LiveMessage, Marker, Player, ShardMeta, WorldState } from './api';
import { finite, record } from './guards';
import { strongTag, validMeta } from './shards';

export type LiveStatus = 'connecting' | 'open' | 'closed';

/** A connection must last this long before the next loss starts the back-off over. */
export const STABLE_CONNECTION_MS = 30_000;

interface LiveHandlers {
  status?: (s: LiveStatus) => void;
  players?: (p: Player[]) => void;
  worldState?: (world: string, s: WorldState) => void;
  markers?: (world: string, m: Marker[]) => void;
  /** Extension marker sets of this world changed: refetch `/marker-sets`. */
  markerSets?: (world: string) => void;
  /** Raw server health report, only while monitoring is on; the receiver validates it. */
  health?: (report: unknown) => void;
  /** `shards`/`paletteEtag` are present only for sharded servers; legacy events omit them. */
  mapUpdated?: (world: string, etag: string, generation: number, superChunks: [number, number][], shards?: ShardMeta[], paletteEtag?: string) => void;
  /** After a gap, omitted map_updated events cannot be replayed: reopen active maps with 'reset'. */
  snapshot?: (resync?: boolean) => void;
}

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

type SocketFactory = (url: string) => SocketLike | WebSocket;

const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const int32 = (x: unknown) => typeof x === 'number' && (x | 0) === x;
const coords = (v: Record<string, unknown>) => finite(v.x) && finite(v.y) && finite(v.z);
const players = (v: unknown) => Array.isArray(v) && v.every((p: unknown) => record(p) && text(p.uuid) && text(p.name) &&
  text(p.world) && coords(p) && finite(p.yaw) && finite(p.pitch));
const markers = (v: unknown) => Array.isArray(v) && v.length <= 10_000 && v.every((m: unknown) => record(m) && text(m.id) &&
  text(m.label) && m.label.trim().length > 0 && m.label.length <= 64 && !/[\r\n]/.test(m.label) && coords(m));
const worldState = (v: unknown) => record(v) && Number.isSafeInteger(v.time) && typeof v.raining === 'boolean' && typeof v.thundering === 'boolean';
const worldTable = (v: unknown, valid: (entry: unknown) => boolean) => record(v) && Object.entries(v).every(([k, x]) => text(k) && valid(x));

function valid(msg: unknown): msg is LiveMessage {
  if (!record(msg)) return false;
  switch (msg.type) {
    case 'snapshot': return text(msg.version) && players(msg.players) && worldTable(msg.worlds, worldState) && worldTable(msg.markers, markers);
    case 'players': return players(msg.players);
    case 'world_state': return text(msg.world) && worldState(msg);
    case 'markers_updated': return text(msg.world) && markers(msg.markers);
    case 'marker_sets_updated': return text(msg.world);
    // Display only: a malformed report is ignored by its receiver and never costs the connection.
    case 'server_health': return true;
    case 'map_updated': return text(msg.world) && strongTag(msg.etag) &&
      typeof msg.generation === 'number' && Number.isSafeInteger(msg.generation) && msg.generation >= 0 &&
      Array.isArray(msg.superChunks) && msg.superChunks.every((p: unknown) => Array.isArray(p) && p.length === 2 && p.every(int32)) &&
      (msg.shards === undefined || (Array.isArray(msg.shards) && msg.shards.every(validMeta))) && (msg.paletteEtag === undefined || strongTag(msg.paletteEtag));
    default: return false;
  }
}

const known = new Set(['snapshot', 'players', 'world_state', 'markers_updated', 'map_updated', 'marker_sets_updated', 'server_health']);

export class LiveSocket {
  status: LiveStatus = 'closed';
  players: Player[] = [];
  readonly worlds = new Map<string, WorldState>();
  readonly markers = new Map<string, Marker[]>();
  private socket: ReturnType<SocketFactory> | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private gap = false;
  /** When the current connection delivered its first snapshot; Infinity before that. */
  private openedAt = Infinity;

  constructor(
    private readonly url: string,
    private readonly handlers: LiveHandlers,
    private readonly factory: SocketFactory = (u) => new WebSocket(u),
  ) {}

  start(): void {
    if (this.socket || this.timer !== null || this.status === 'connecting') return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.status !== 'closed') this.gap = true;
    this.ended();
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      ws.onmessage = ws.onclose = ws.onerror = null;
      ws.close();
    }
    this.setStatus('closed');
  }

  /** Back-off delay in ms for the given attempt (1s → 30s, ±20 % jitter). */
  static backoff(attempt: number, rnd = Math.random()): number {
    const base = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
    return Math.round(base * (0.8 + 0.4 * rnd));
  }

  /**
   * The back-off starts over only after a stable connection, not on its snapshot: a server dropping us right after
   * that would otherwise be asked, and the whole map resynced, every second.
   */
  private ended(): void {
    if (performance.now() - this.openedAt >= STABLE_CONNECTION_MS) this.attempt = 0;
    this.openedAt = Infinity;
  }

  private setStatus(s: LiveStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.handlers.status?.(s);
  }

  private connect(): void {
    if (this.stopped) return;
    this.setStatus('connecting');
    if (this.stopped) return;
    let ws: ReturnType<SocketFactory>;
    try {
      ws = this.factory(this.url);
    } catch {
      this.gap = true;
      this.schedule();
      return;
    }
    this.socket = ws;
    const lost = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      ws.onmessage = ws.onclose = ws.onerror = null;
      this.gap = true;
      this.ended();
      this.setStatus('closed');
      this.schedule();
    };
    const reconnect = () => {
      if (this.socket !== ws) return;
      lost();
      ws.close();
    };
    ws.onmessage = (ev: { data: unknown }) => {
      if (this.socket !== ws) return;
      let msg: unknown;
      try {
        msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : null;
      } catch {
        reconnect();
        return;
      }
      if (record(msg) && typeof msg.type === 'string' && !known.has(msg.type)) return;
      if (!valid(msg) || (this.status === 'open') === (msg.type === 'snapshot')) {
        // Dropping a malformed delta silently would leave our cached map indefinitely stale.
        reconnect();
        return;
      }
      this.apply(msg);
    };
    ws.onerror = reconnect;
    ws.onclose = lost;
  }

  private schedule(): void {
    if (this.stopped || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, LiveSocket.backoff(this.attempt++));
  }

  /** Applies one server message (public for tests). */
  dispatch(msg: LiveMessage): void {
    if (this.stopped || !valid(msg) || (msg.type !== 'snapshot' && this.status !== 'open')) return;
    this.apply(msg);
  }

  private apply(msg: LiveMessage): void {
    switch (msg.type) {
      case 'snapshot': {
        const resync = this.gap || this.status === 'open';
        this.gap = false;
        if (this.status !== 'open') this.openedAt = performance.now();
        this.players = msg.players;
        this.worlds.clear();
        for (const [k, v] of Object.entries(msg.worlds)) this.worlds.set(k, v);
        this.markers.clear();
        for (const [k, v] of Object.entries(msg.markers)) this.markers.set(k, v);
        this.setStatus('open');
        this.handlers.snapshot?.(resync);
        this.handlers.players?.(this.players);
        for (const [k, v] of this.worlds) this.handlers.worldState?.(k, v);
        for (const [k, v] of this.markers) this.handlers.markers?.(k, v);
        if (msg.health !== undefined) this.handlers.health?.(msg.health);
        break;
      }
      case 'players':
        this.players = msg.players;
        this.handlers.players?.(this.players);
        break;
      case 'world_state': {
        const s = { time: msg.time, raining: msg.raining, thundering: msg.thundering };
        this.worlds.set(msg.world, s);
        this.handlers.worldState?.(msg.world, s);
        break;
      }
      case 'markers_updated':
        this.markers.set(msg.world, msg.markers);
        this.handlers.markers?.(msg.world, msg.markers);
        break;
      case 'marker_sets_updated':
        this.handlers.markerSets?.(msg.world);
        break;
      case 'server_health':
        this.handlers.health?.(msg.health);
        break;
      case 'map_updated':
        this.handlers.mapUpdated?.(msg.world, msg.etag, msg.generation, msg.superChunks, msg.shards, msg.paletteEtag);
        break;
    }
  }
}
