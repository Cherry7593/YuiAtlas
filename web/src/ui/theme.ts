/** Light and dark theme, accent colour and custom logo. Everything from the server is validated again here. */
export type Theme = 'light' | 'dark';

export function parseTheme(value: unknown): Theme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/** An explicit choice wins, then the server default; `system` follows the device. */
export function resolveTheme(explicit: Theme | null, server: unknown, prefersDark: boolean): Theme {
  return explicit ?? parseTheme(server) ?? (server === 'system' && prefersDark ? 'dark' : 'light');
}

/** Browser chrome colour and the opaque colours text is checked against (see hudBase.css). */
export const PALETTE: Readonly<Record<Theme, { chrome: string; surface: string; block: string }>> = {
  light: { chrome: '#f6f7f9', surface: '#f6f7f9', block: '#15181c' },
  dark: { chrome: '#16191d', surface: '#1b1f24', block: '#343b44' },
};

export function applyTheme(doc: Document, theme: Theme): void {
  const root = doc.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle('dark', theme === 'dark');
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', PALETTE[theme].chrome);
  doc.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
}

type Rgb = [number, number, number];

/** `#RRGGBB` in lower case, or null. */
export function safeAccent(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}
function rgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16, n >> 8 & 255, n & 255];
}
const hex = (c: Rgb) => `#${c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
function luminance(color: string): number {
  const [r, g, b] = rgb(color).map(v => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG contrast ratio of two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** `color` moved toward black or white until it reads as text (4.5:1) on `background`. */
function readable(color: string, background: string): string {
  const to = luminance(background) > 0.18 ? 0 : 255, from = rgb(color);
  for (let step = 0; step <= 20; step++) {
    const mixed = hex(from.map(v => v + (to - v) * step / 20) as Rgb);
    if (contrast(mixed, background) >= 4.5) return mixed;
  }
  return to ? '#ffffff' : '#000000';
}

const ACCENT_VARS = ['--accent', '--accent-soft', '--accent-ring', '--accent-ink', '--accent-on-block', '--on-accent'] as const;

/** Custom properties of a configured accent: the ones used as text always stay readable. */
export function accentVars(accent: string, theme: Theme): Record<typeof ACCENT_VARS[number], string> {
  const { surface, block } = PALETTE[theme], [r, g, b] = rgb(accent);
  return {
    '--accent': accent,
    '--accent-soft': `rgb(${r} ${g} ${b} / 0.16)`,
    '--accent-ring': `rgb(${r} ${g} ${b} / 0.55)`,
    '--accent-ink': readable(accent, surface),
    '--accent-on-block': readable(accent, block),
    '--on-accent': contrast(accent, '#15181c') >= contrast(accent, '#ffffff') ? '#15181c' : '#ffffff',
  };
}

/** Applies a configured accent; an empty or invalid one restores the theme's own colours. */
export function applyAccent(style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>, value: unknown, theme: Theme): void {
  const accent = safeAccent(value), vars = accent && accentVars(accent, theme);
  for (const name of ACCENT_VARS) if (vars) style.setProperty(name, vars[name]); else style.removeProperty(name);
}

/** Absolute logo URL, or null: only `http(s):` addresses and same-origin paths starting with `./` or `/`. */
export function safeLogoUrl(value: unknown, base: string): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  const absolute = /^https?:\/\/[^/?#]/i.test(value);
  if (!absolute && !/^(?:\.\/|\/(?!\/))/.test(value)) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return absolute || url.origin === new URL(base).origin ? url.href : null;
  } catch { return null; }
}

/** Shows the logo in the brand and splash marks. The built-in cube stays until the image has really loaded. */
export function applyLogo(doc: Document, url: string | null): void {
  for (const mark of doc.querySelectorAll<HTMLElement>('.corner .brand-mark, #splash .splash-mark')) {
    const shown = mark.querySelector('img');
    if ((shown?.getAttribute('src') ?? null) === url) continue;
    shown?.remove();
    delete mark.dataset.logo;
    if (!url) continue;
    const img = doc.createElement('img');
    img.alt = ''; img.decoding = 'async'; img.draggable = false; img.referrerPolicy = 'no-referrer';
    img.onload = () => { if (img.parentElement === mark) mark.dataset.logo = 'custom'; };
    // The broken image stays in place, hidden, so the periodic /meta refresh does not request it again.
    img.onerror = () => { delete mark.dataset.logo; };
    img.src = url;
    mark.append(img);
  }
}
