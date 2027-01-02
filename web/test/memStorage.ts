/** In-memory CacheStorage double (insertion-ordered keys like the real Cache API). */
export class MemCache {
  readonly entries = new Map<string, ArrayBuffer>();
  failPut = false;
  failMatch = false;
  failDelete = false;
  /** Slow disk: every put / delete waits this many ms. */
  delay = 0;
  async match(key: RequestInfo | URL): Promise<Response | undefined> {
    if (this.failMatch) throw new DOMException('gone', 'InvalidStateError');
    const buf = this.entries.get(String(key));
    return buf ? new Response(buf.slice(0), { status: 200 }) : undefined;
  }
  async put(key: RequestInfo | URL, res: Response): Promise<void> {
    if (this.failPut) throw new DOMException('quota', 'QuotaExceededError');
    if (this.delay) await new Promise(r => setTimeout(r, this.delay));
    const k = String(key);
    this.entries.delete(k);
    this.entries.set(k, await res.arrayBuffer());
  }
  async keys(): Promise<readonly Request[]> {
    return [...this.entries.keys()].map(k => ({ url: k }) as Request);
  }
  async delete(req: RequestInfo | URL): Promise<boolean> {
    if (this.failDelete) throw new DOMException('read only', 'InvalidStateError');
    if (this.delay) await new Promise(r => setTimeout(r, this.delay / 4));
    return this.entries.delete(typeof req === 'object' && 'url' in req ? req.url : String(req));
  }
}
export class MemStorage {
  readonly caches = new Map<string, MemCache>();
  failOpen = false;
  async open(name: string): Promise<Cache> {
    if (this.failOpen) throw new DOMException('private mode', 'SecurityError');
    let c = this.caches.get(name);
    if (!c) this.caches.set(name, c = new MemCache());
    return c as unknown as Cache;
  }
}
