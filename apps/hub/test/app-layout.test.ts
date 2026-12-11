import { describe, expect, it } from 'vitest';
import {
  arrangeApps,
  DEFAULT_APP_LAYOUT,
  moveApp,
  orderedAppIds,
  parseAppLayout,
  setAppHidden,
} from '../app/(boxes)/lib/app-layout';

const IDS = ['claude', 'codex', 'vscode', 'herdr'];
const items = IDS.map((id) => ({ id }));

describe('parseAppLayout', () => {
  it('reads a stored layout', () => {
    expect(parseAppLayout('{"order":["herdr","claude"],"hidden":["codex"]}')).toEqual({
      order: ['herdr', 'claude'],
      hidden: ['codex'],
    });
  });

  it('falls back to the default for anything unreadable', () => {
    for (const raw of [null, '', 'not json', '[]', '7', 'null']) {
      expect(parseAppLayout(raw)).toEqual(DEFAULT_APP_LAYOUT);
    }
  });

  it('keeps only strings, once each', () => {
    expect(parseAppLayout('{"order":["a",1,"a",null,"b"],"hidden":"x"}')).toEqual({
      order: ['a', 'b'],
      hidden: [],
    });
  });
});

describe('orderedAppIds', () => {
  it('is the default order with nothing saved', () => {
    expect(orderedAppIds(IDS, DEFAULT_APP_LAYOUT)).toEqual(IDS);
  });

  it('puts the saved order first and an app added since after it', () => {
    const layout = { order: ['herdr', 'claude'], hidden: [] };
    expect(orderedAppIds(IDS, layout)).toEqual(['herdr', 'claude', 'codex', 'vscode']);
  });

  it('drops a saved app the hub no longer offers', () => {
    const layout = { order: ['gone', 'vscode'], hidden: [] };
    expect(orderedAppIds(IDS, layout)).toEqual(['vscode', 'claude', 'codex', 'herdr']);
  });
});

describe('arrangeApps', () => {
  it('splits shown from hidden, both in order', () => {
    const layout = { order: ['herdr', 'vscode', 'codex', 'claude'], hidden: ['vscode', 'claude'] };
    const { shown, hidden } = arrangeApps(items, layout);
    expect(shown.map((i) => i.id)).toEqual(['herdr', 'codex']);
    expect(hidden.map((i) => i.id)).toEqual(['vscode', 'claude']);
  });

  it('ignores a hidden id that is not an app', () => {
    const { shown, hidden } = arrangeApps(items, { order: [], hidden: ['gone'] });
    expect(shown.map((i) => i.id)).toEqual(IDS);
    expect(hidden).toEqual([]);
  });
});

describe('moveApp', () => {
  it('moves an app before or after another', () => {
    expect(moveApp(IDS, 'claude', 'vscode', true)).toEqual(['codex', 'vscode', 'claude', 'herdr']);
    expect(moveApp(IDS, 'herdr', 'claude', false)).toEqual(['herdr', 'claude', 'codex', 'vscode']);
    expect(moveApp(IDS, 'codex', 'herdr', true)).toEqual(['claude', 'vscode', 'herdr', 'codex']);
  });

  it('leaves the order alone when the move changes nothing', () => {
    expect(moveApp(IDS, 'claude', 'codex', false)).toEqual(IDS);
    expect(moveApp(IDS, 'codex', 'claude', true)).toEqual(IDS);
    expect(moveApp(IDS, 'codex', 'codex', true)).toEqual(IDS);
    expect(moveApp(IDS, 'gone', 'codex', true)).toEqual(IDS);
    expect(moveApp(IDS, 'codex', 'gone', true)).toEqual(IDS);
  });
});

describe('setAppHidden', () => {
  it('hides and shows without touching the order', () => {
    const layout = { order: ['herdr'], hidden: ['codex'] };
    expect(setAppHidden(layout, 'claude', true)).toEqual({
      order: ['herdr'],
      hidden: ['codex', 'claude'],
    });
    expect(setAppHidden(layout, 'codex', false)).toEqual({ order: ['herdr'], hidden: [] });
    expect(setAppHidden(layout, 'codex', true).hidden).toEqual(['codex']);
  });
});
