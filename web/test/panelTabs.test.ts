import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PANES, PanelTabs, type Pane, type PaneNode, type TabNode } from '../src/ui/panelTabs';

const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');

type FakeTab = TabNode & { attrs: Map<string, string>; focused: number; click(): void; press(key: string): boolean };

function fakeTab(pane: string): FakeTab {
  const attrs = new Map<string, string>();
  const tab: FakeTab = {
    dataset: { pane }, tabIndex: 0, attrs, focused: 0, onclick: null, onkeydown: null,
    setAttribute(name, value) { attrs.set(name, value); },
    focus() { tab.focused++; },
    click() { (tab.onclick as unknown as () => void)(); },
    press(key) {
      let prevented = false;
      (tab.onkeydown as unknown as (e: { key: string; preventDefault(): void }) => void)({ key, preventDefault() { prevented = true; } });
      return prevented;
    },
  };
  return tab;
}

function rig(initial?: Pane) {
  const tabs = { find: fakeTab('find'), layers: fakeTab('layers'), health: fakeTab('health'), display: fakeTab('display') };
  tabs.health.hidden = true; // off by default, like the page
  const panes: Record<Pane, PaneNode> = { find: { hidden: false }, layers: { hidden: false }, health: { hidden: false }, display: { hidden: false } };
  const changes: Pane[] = [];
  const ctl = new PanelTabs([tabs.find, tabs.layers, tabs.health, tabs.display], panes, p => changes.push(p), initial);
  /** Asserts exactly `pane` is shown and selected. */
  const shows = (pane: Pane) => {
    expect(ctl.current).toBe(pane);
    for (const p of PANES) {
      expect(panes[p].hidden, `${p} hidden`).toBe(p !== pane);
      expect(tabs[p].attrs.get('aria-selected'), `${p} aria-selected`).toBe(String(p === pane));
      expect(tabs[p].tabIndex, `${p} tabIndex`).toBe(p === pane ? 0 : -1);
    }
  };
  return { tabs, panes, changes, ctl, shows };
}

describe('panel category tabs (查找 / 图层 / 监控 / 显示)', () => {
  it('opens on 查找 with the other panes hidden', () => {
    const { shows, changes } = rig();
    shows('find');
    expect(changes).toEqual([]);
  });

  it('switches hidden + aria-selected together on click', () => {
    const { tabs, shows, changes } = rig();
    tabs.layers.click(); shows('layers');
    tabs.display.click(); shows('display');
    tabs.find.click(); shows('find');
    tabs.find.click(); shows('find'); // re-selecting the active tab is a no-op
    expect(changes).toEqual(['layers', 'display', 'find']);
  });

  it('moves with ←/→/Home/End, wraps around and focuses the new tab', () => {
    const { tabs, shows } = rig();
    expect(tabs.find.press('ArrowRight')).toBe(true); shows('layers'); expect(tabs.layers.focused).toBe(1);
    tabs.layers.press('ArrowRight'); shows('display');
    tabs.display.press('ArrowRight'); shows('find');
    tabs.find.press('ArrowLeft'); shows('display');
    tabs.display.press('Home'); shows('find');
    tabs.find.press('End'); shows('display');
    expect(tabs.display.press('a')).toBe(false); shows('display'); // other keys pass through
  });

  it('adds an enabled module to the key order and leaves its pane when it is switched off', () => {
    const { tabs, ctl, shows, changes } = rig();
    ctl.setHidden('health', false);
    tabs.find.press('ArrowRight'); tabs.layers.press('ArrowRight'); shows('health');
    ctl.setHidden('health', true); shows('find');
    expect(tabs.health.hidden).toBe(true);
    ctl.setHidden('find', true); shows('layers');
    tabs.layers.press('ArrowLeft'); shows('display');
    ctl.setHidden('find', false); shows('display');
    expect(changes).toEqual(['layers', 'health', 'find', 'layers', 'display']);
  });

  it('honours an initial pane and ignores tabs without a known data-pane', () => {
    const stray = fakeTab('bogus');
    const panes: Record<Pane, PaneNode> = { find: { hidden: false }, layers: { hidden: false }, health: { hidden: false }, display: { hidden: false } };
    const ctl = new PanelTabs([fakeTab('find'), stray, fakeTab('layers'), fakeTab('display')], panes, undefined, 'display');
    expect(ctl.current).toBe('display');
    expect(panes.display.hidden).toBe(false);
    expect(panes.find.hidden && panes.layers.hidden).toBe(true);
    expect(stray.onclick).toBeNull();
    expect(stray.attrs.size).toBe(0);
  });
});

/** Inner HTML of the element carrying `id="…"` (balanced on its tag name). */
function section(id: string): string {
  const at = html.indexOf(`id="${id}"`);
  expect(at, id).toBeGreaterThan(0);
  const open = html.lastIndexOf('<', at);
  const tag = /^<(\w+)/.exec(html.slice(open))![1]!;
  let depth = 0;
  const re = new RegExp(`<(/?)${tag}\\b`, 'g');
  re.lastIndex = open;
  for (let m; (m = re.exec(html));) {
    depth += m[1] ? -1 : 1;
    if (!depth) return html.slice(open, m.index);
  }
  throw new Error(`unbalanced ${id}`);
}

describe('panel markup', () => {
  it('wires one tab per pane with matching aria-controls / aria-labelledby, 查找 first and selected', () => {
    const tablist = section('panel').match(/<div class="panel-tabs" role="tablist"[\s\S]*?<\/div>/)![0];
    const tabs = [...tablist.matchAll(/<button id="tab-(\w+)" role="tab" data-pane="(\w+)" aria-selected="(\w+)" aria-controls="pane-(\w+)"/g)];
    expect(tabs.map(t => t[2])).toEqual([...PANES]);
    for (const [, id, pane, selected, controls] of tabs) {
      expect(id).toBe(pane); expect(controls).toBe(pane);
      expect(selected).toBe(String(pane === 'find'));
      expect(section(`pane-${pane}`)).toContain(`role="tabpanel" aria-labelledby="tab-${pane}"`);
    }
    // Only the default pane is visible before scripts run; the online count rides on the 查找 tab.
    expect(section('pane-find')).not.toMatch(/^<section[^>]*hidden/);
    expect(section('pane-layers')).toMatch(/^<section[^>]*hidden>/);
    expect(section('pane-display')).toMatch(/^<section[^>]*hidden>/);
    // Monitoring is opt-in: no trace of it until the server says so.
    expect(section('pane-health')).toMatch(/^<section[^>]*hidden>/);
    for (const id of ['tab-health', 'health-pill']) expect(section(id)).toMatch(/^<button[^>]*hidden>/);
    expect(section('tab-find')).toContain('id="find-count"');
  });

  it('keeps every existing control, each in its category', () => {
    const find = section('pane-find'), layers = section('pane-layers'), display = section('pane-display');
    for (const id of ['players-tab', 'markers-tab', 'players-count', 'markers-count', 'places-search', 'places-list']) expect(find).toContain(`id="${id}"`);
    for (const id of ['shadows', 'show-players', 'show-markers', 'ext-layers']) expect(layers).toContain(`id="${id}"`);
    for (const id of ['power-save', 'time', 'time-out']) expect(display).toContain(`id="${id}"`);
    for (const q of ['ultra', 'fancy', 'fast']) expect(display).toContain(`data-quality="${q}"`);
    for (const t of ['""', '"0"', '"6000"', '"12000"', '"18000"']) expect(display).toContain(`data-time=${t}`);
  });

  it('moves view modes to the bottom dock and keeps only the health pill and the panel buttons top-right', () => {
    const controls = html.match(/<nav class="controls[\s\S]*?<\/nav>/)![0];
    expect([...controls.matchAll(/<button id="([\w-]+)"/g)].map(m => m[1])).toEqual(['health-pill', 'explorer-toggle', 'panel-toggle']);
    expect(controls).not.toContain('data-mode');
    const dock = html.match(/<nav class="dock[\s\S]*?<\/nav>/)![0];
    expect([...dock.matchAll(/data-mode="(\w+)"/g)].map(m => m[1])).toEqual(['orbit', 'top', 'fly', 'diorama']);
    const actions = html.match(/<div class="panel-actions"[\s\S]*?<\/div>/)![0];
    expect(section('panel')).toContain(actions);
    expect([...actions.matchAll(/<button id="([\w-]+)"/g)].map(m => m[1])).toEqual(['spawn', 'copy', 'theme-toggle', 'lang-toggle', 'hint-toggle']);
    expect(section('hint-toggle')).toContain('aria-controls="hint"');
    // Shortcut card is folded until asked for; hud.ts still drives these ids.
    expect(html).toMatch(/<div id="hint" class="hint glass" role="note" hidden>/);
    for (const id of ['hint-text', 'hint-close']) expect(section('hint')).toContain(`id="${id}"`);
  });

  it('keeps brand and search top-left and the telemetry strip outside it', () => {
    const corner = html.match(/<div class="corner">[\s\S]*?<\/header>/)![0];
    expect(corner).toContain('id="world"');
    expect(corner).toContain('href="#chevron-down"');
    expect(html).toMatch(/<\/header>\s*<div id="global-search"/);
    expect(corner).not.toContain('coord-badge');
    for (const id of ['needle', 'coords', 'coord-x', 'coord-y', 'coord-z', 'coord-h', 'stats']) expect(html).toContain(`id="${id}"`);
  });
});
