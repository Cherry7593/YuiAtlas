import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { contrast, PALETTE } from '../src/ui/theme';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
// Expand in actual cascade order so splitting the stylesheet cannot bypass any guard.
const css = read('../src/ui/hud.css').replace(/@import '\.\/(.+?\.css)';/g, (_, name: string) => read(`../src/ui/${name}`));
const html = read('../index.html');

/** Style-rule selectors (one entry per comma-separated selector), skipping at-rules and keyframe steps. */
function selectors(src: string): string[] {
  const text = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [], stack: string[] = [];
  let buf = '';
  for (const ch of text) {
    if (ch === '{') {
      const prelude = buf.trim(); buf = '';
      const inKeyframes = stack.some(p => p.startsWith('@keyframes'));
      stack.push(prelude);
      if (!prelude.startsWith('@') && !inKeyframes) out.push(...splitTopLevel(prelude));
    } else if (ch === '}') { stack.pop(); buf = ''; }
    else if (ch === ';') buf = '';
    else buf += ch;
  }
  return out;
}
function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0, cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
  }
  parts.push(cur.trim());
  return parts.filter(Boolean);
}
/** Declarations of the first rule whose prelude (starting a line) is exactly `prelude`. */
function block(prelude: string): string {
  const at = css.indexOf(`\n${prelude} {`);
  expect(at, `rule ${prelude}`).toBeGreaterThanOrEqual(0);
  return css.slice(at + 1, css.indexOf('}', at));
}

describe('hud.css guard rails', () => {
  it('never uses live backdrop blur (keeps GPU cost of overlays flat)', () => {
    expect(css).not.toMatch(/backdrop-filter/i);
    expect(css).not.toMatch(/-webkit-backdrop-filter/i);
    expect(html).not.toMatch(/backdrop-filter/i);
  });

  it('starts light and ships a complete dark theme', () => {
    expect(block(':root')).toMatch(/color-scheme:\s*light/);
    expect(block(':root[data-theme=dark]')).toMatch(/color-scheme:\s*dark/);
    expect(html).toContain('data-theme="light"');
    expect(html).toContain('<meta name="theme-color" content="#f6f7f9">');
    // The dark theme only overrides variables that exist, and covers every one the light theme gives a plain colour.
    const names = (rule: string) => [...rule.matchAll(/(--[\w-]+):/g)].map(m => m[1]!);
    const light = names(block(':root')), dark = names(block(':root[data-theme=dark]'));
    for (const name of dark) expect(light, name).toContain(name);
    for (const name of ['--theme-bg', '--theme-bg-light', '--theme-fg', '--theme-fg-light', '--bg', '--surface', '--solid', '--well', '--well-strong', '--block', '--ink',
      '--muted', '--faint', '--line', '--line-control', '--line-strong', '--accent-ink', '--ok-ink', '--warn-ink', '--err-ink', '--map-bg']) expect(dark, name).toContain(name);
  });

  it('keeps text readable in both themes, extension variables included', () => {
    for (const [theme, rule] of [['light', block(':root')], ['dark', `${block(':root')}${block(':root[data-theme=dark]')}`]] as const) {
      const value = (name: string) => [...rule.matchAll(new RegExp(`\\n\\s*${name}: ([^;]+);`, 'g'))].at(-1)![1]!;
      const { surface, block: fill, chrome } = PALETTE[theme];
      const [r, g, b] = surface.match(/\w\w/g)!.map(h => Number.parseInt(h, 16));
      expect(value('--surface')).toBe(`rgb(${r} ${g} ${b} / 0.96)`); // theme.ts checks accents against the same colours
      expect(value('--block')).toBe(fill);
      expect(value('--theme-bg')).toBe(chrome);
      for (const bg of ['--theme-bg', '--theme-bg-light']) for (const fg of ['--theme-fg', '--theme-fg-light']) {
        expect(contrast(value(fg), value(bg)), `${theme} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const name of ['--ink', '--muted', '--ok-ink', '--warn-ink', '--err-ink', '--accent-ink']) {
        expect(contrast(value(name), surface), `${theme} ${name}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(value(name), value('--well')), `${theme} ${name} on well`).toBeGreaterThanOrEqual(4.2);
      }
      expect(contrast(value('--on-block'), fill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(value('--accent'), fill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(value('--on-accent'), value('--accent'))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('names no particular extension', () => {
    expect(css + html).not.toMatch(/yuiroad|tsld|TSL/i);
  });

  it('declares the BlueMap theme variables extension UI reads, as a high-contrast light pair', () => {
    const root = block(':root');
    expect(root).toMatch(/--theme-bg:\s*#f6f7f9;/);
    expect(root).toMatch(/--theme-bg-light:\s*#e4e7ec;/);
    expect(root).toMatch(/--theme-fg:\s*#14171a;/);
    expect(root).toMatch(/--theme-fg-light:\s*#5c646e;/);
    for (const name of ['bg', 'bg-light', 'fg', 'fg-light']) {
      expect(root).toContain(`--atlas-${name}: var(--theme-${name});`);
    }
    expect(root).toContain('--atlas-glass: var(--glass);');
    expect(root).toContain('--surface: rgb(246 247 249 / 0.96);');
    expect(root).toMatch(/--glass:\s*var\(--surface\);/);
  });

  it('never styles bare elements globally (third-party buttons in .ext-overlay stay untouched)', () => {
    const all = selectors(css);
    expect(all.length).toBeGreaterThan(100);
    const bare = /^(?:button|select|input|summary|option|svg|h1|h2|p|a|img|label|\*|:(?!root\b|where\()|::|\[(?!hidden\]$))/;
    expect(all.filter(s => bare.test(s))).toEqual([]);
    // Element rules must hang off a YuiAtlas-owned class/id scope.
    const elementRules = all.filter(s => /(^|[\s>+~(,])(button|select|input|svg|h1|h2)\b/.test(s));
    expect(elementRules.length).toBeGreaterThan(10);
    for (const s of elementRules) expect(s, s).toMatch(/^(?::where\(|[.#]|body:has)/);
  });

  it('keeps the own-UI scope lists free of the third-party overlay root', () => {
    const scopes = css.match(/:where\([^)]*\)/g) ?? [];
    expect(scopes.some(s => s.includes('.controls'))).toBe(true);
    for (const s of scopes) {
      expect(s).not.toContain('ext-overlay');
      // Pseudo-elements are invalid inside :where() and would be silently dropped.
      expect(s).not.toContain('::');
    }
    // The overlay root is only positioned; its children only regain pointer events.
    const overlay = selectors(css).filter(s => s.includes('ext-overlay'));
    expect(overlay.sort()).toEqual(['.ext-overlay', '.ext-overlay', '.ext-overlay > *']);
    expect(block('.ext-overlay > *')).toMatch(/\{\s*pointer-events: auto;\s*$/);
  });

  it('uses sharp industrial corners (2px max, circles only for the compass)', () => {
    const radii = [...css.matchAll(/border-radius:\s*([^;}]+)/g)].map(m => m[1]!.trim());
    for (const r of radii) expect(['0', '1px', '2px', 'var(--r)', 'inherit', '50%'], r).toContain(r);
    expect(block(':root')).toMatch(/--r:\s*2px;/);
    expect(css).not.toMatch(/999px/);
  });

  it('lets long titles ellipsize instead of pushing the world picker away', () => {
    expect(css).toMatch(/\.brand > div \{[^}]*min-width: 0/);
    expect(css).toMatch(/\.brand \.world \{[^}]*flex: none/);
    expect(css).toMatch(/h1 \{[^}]*text-overflow: ellipsis/);
  });

  it('anchors the tactical layout: brand top-left, telemetry bottom-left, mode dock bottom-centre', () => {
    expect(block('.corner')).toMatch(/top: var\(--top\); left: var\(--left\)/);
    expect(block('.coord-badge')).toMatch(/left: var\(--left\); bottom: var\(--bottom\)/);
    expect(block('.dock')).toMatch(/left: 50%; bottom: var\(--bottom\)/);
    expect(block('.hint')).toMatch(/bottom: calc\(var\(--bottom\) \+ var\(--dock-h\)/);
    expect(block('.zoom')).toMatch(/right: var\(--right\); bottom: var\(--bottom\)/);
  });

  it('makes the compass reset north and the two-line readout copy coordinates', () => {
    expect(block('.coord-badge')).toContain('pointer-events: none;');
    expect(block('.compass')).toContain('pointer-events: auto;');
    expect(block('.readout')).toContain('pointer-events: auto;');
    const compass = html.match(/<button id="compass"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';
    expect(compass).toContain('class="compass"');
    expect(compass).toContain('title="回正北向"');
    const button = html.match(/<button id="copy-coords"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';
    expect(button).toContain('class="readout"');
    expect(button).toContain('title="点一下复制坐标"');
    expect(button).toContain('id="coords"');
    expect(button).toContain('id="stats"');
    expect(button).not.toContain('class="compass"');
  });

  it('keeps the drawer between the top-right tools and the bottom-right zoom', () => {
    const panel = block('.panel');
    expect(panel).toMatch(/top: calc\(var\(--top\) \+ var\(--bar\) \+ var\(--gap\) \+ var\(--ext-top\)\)/);
    expect(panel).toMatch(/max-height: calc\([^;]*- var\(--reserve\)\)/);
    expect(block(':root')).toMatch(/--reserve: 112px;/);
    // Panes scroll on their own below a fixed tab strip.
    expect(panel).toMatch(/overflow: hidden/);
    expect(block('.pane')).toMatch(/overflow-y: auto/);
  });

  it('keeps brand and search short of the tools and of any measured extension bar, wrapping when tight', () => {
    expect(block('.corner')).toMatch(/flex-wrap: wrap/);
    expect(block('.corner')).toMatch(/[^-]width: min\(var\(--corner-max, 760px\), calc\(100% - [^;]*var\(--tools-w\)/);
  });

  it('keeps reduced-motion and forced-colors support', () => {
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('forced-colors: active');
  });

  it('never transitions transform on map-projected extension POI pins (prevents drag lag/wobble)', () => {
    expect(block('.ext-layer .ext-poi')).toContain('transition: none;');
    // Later hover, active and media-query rules must not reinstate a movement transition.
    for (const [, declarations] of css.matchAll(/[^{}]*\.ext-poi[^{}]*\{([^{}]*)\}/g)) {
      expect(declarations).not.toMatch(/transition(?:-property)?\s*:\s*(?!none\s*;|0s\s*;)[^;]*(?:all|transform|translate)/);
      expect(declarations).not.toMatch(/transition-duration\s*:\s*[1-9]/);
    }
    expect(css).not.toMatch(/:where\([^)]*\.ext-layer[^)]*\)\s*:where\([^)]*button[^)]*\)[^{]*\{[^}]*transition:[^}]*transform/);
  });

  it('defaults the page title to the open-source name', () => {
    expect(html).toContain('<title>YuiAtlas 3D 地图</title>');
    expect(html).toContain('<h1>YuiAtlas 3D 地图</h1>');
    expect(html).toContain('<p class="splash-title">YuiAtlas 3D 地图</p>');
  });
});
