import { HttpError, type Api } from '../net/api';
import type { LayerStore } from './layers';

/** World-scoped single flight: a burst during a fetch schedules just one follow-up, never a restart. */
export function markerSync(api: Pick<Api, 'markerSets'>, layers: Pick<LayerStore, 'setServer'>, id: string, signal: AbortSignal) {
  let busy = false, again = false, retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });

  return async function refresh(): Promise<void> {
    if (signal.aborted) return;
    if (busy) { again = true; return; }
    clearTimeout(timer);
    busy = true; again = false;
    let retry = false;
    try {
      const json = await api.markerSets(id, signal);
      if (!signal.aborted) { layers.setServer(id, json); retries = 0; }
    } catch (err) {
      // Older servers and static hosting have no such route.
      if (!signal.aborted && !(err instanceof HttpError && err.status === 404)) {
        console.warn('YuiAtlas', err);
        retry = true;
      }
    } finally {
      busy = false;
      if (!signal.aborted) {
        if (again) void refresh();
        else if (retry) timer = setTimeout(refresh, Math.min(30_000, 2000 * 2 ** retries++));
      }
    }
  };
}
