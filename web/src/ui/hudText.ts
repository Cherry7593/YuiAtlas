import { MESSAGES, t } from './i18n';

/** Open-source default title of the static page; `resolveTitle` uses the current language. */
export const DEFAULT_TITLE = MESSAGES['zh-CN'].defaultTitle;

/** Minimal DOM surface touched by [applyTitle] (lets tests run without a browser). */
export interface TitleTarget {
  title: string;
  querySelector(selector: string): { textContent: string | null; setAttribute?(name: string, value: string): void } | null;
}

/** Resolves the configured title: trimmed server value, or the localized default when blank/missing. */
export function resolveTitle(title: string | null | undefined): string {
  return (title ?? '').replace(/\s+/g, ' ').trim() || t('defaultTitle');
}

/** Writes the title into the tab, the brand heading, the splash card and the main landmark label. */
export function applyTitle(doc: TitleTarget, title: string | null | undefined): string {
  const text = resolveTitle(title);
  if (doc.title !== text) doc.title = text;
  for (const sel of ['.brand h1', '.splash-title']) {
    const node = doc.querySelector(sel);
    if (node && node.textContent !== text) node.textContent = text;
  }
  // An ellipsized long title stays readable as a tooltip.
  doc.querySelector('.brand h1')?.setAttribute?.('title', text);
  doc.querySelector('main')?.setAttribute?.('aria-label', text);
  return text;
}

/** Minecraft day ticks → wall clock (tick 0 = 06:00). */
export function clock(ticks: number): string {
  const minutes = Math.round(((ticks / 1000 + 6) % 24) * 60) % 1440;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

interface StatsMeta {
  detailWanted?: number;
  detailLod?: number | null;
  macroLod?: number | null;
  distance?: number | null;
  /** 2D overview tiles on screen. */
  overview?: number;
}

const HUD_OVERVIEW = '2D';

/** Status line: FPS, current render mode (coarse / detail + finest LOD), counts, and orbit view distance. */
export function statsText(fps: number, macro: number, detail: number, meta?: StatsMeta): string {
  const lod = (n: number | null | undefined) => (n !== null && n !== undefined ? ` LOD${n}` : '');
  const overview = meta?.overview ?? 0;
  const mode = detail > 0
    ? `${t('statDetail')}${lod(meta?.detailLod)}`
    : (meta?.detailWanted ?? 0) > 0
      ? `${t('statCoarse')}${lod(meta?.macroLod)} ${t('statLoading')}`
      : `${t('statCoarse')}${lod(meta?.macroLod)}`;
  const counts = detail > 0 ? `${detail} ${t('statDetail')} / ${macro} ${t('statCoarse')}` : `${macro} ${t('statCoarse')}`;
  const fpsText = `${Math.round(fps)} FPS`;
  const parts = !detail && !macro && overview > 0 ? [fpsText, HUD_OVERVIEW, `${overview} ${t('statTiles')}`] : [fpsText, mode, counts];
  if (meta?.distance !== null && meta?.distance !== undefined) parts.push(`${t('statDistance')} ${Math.round(meta.distance)}`);
  return parts.join(' · ');
}
