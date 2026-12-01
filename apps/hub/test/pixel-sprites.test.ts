import { describe, expect, it } from 'vitest';
import { headFor, HEADS, PIXEL_CODES, SPRITES, spriteRuns } from '../components/pixel-sprites';

describe('pixel sprites', () => {
  const known = new Set<string>(['.', ...PIXEL_CODES]);

  for (const [name, rows] of Object.entries(SPRITES)) {
    it(`${name}: rows of one length, known codes only`, () => {
      expect(rows.length).toBeGreaterThan(0);
      const w = rows[0]!.length;
      for (const row of rows) {
        expect(row.length).toBe(w);
        for (const ch of row) expect(known.has(ch), `unknown pixel '${ch}'`).toBe(true);
      }
    });
  }

  it('runs paint every pixel once, plus an underlay for lights and eyes', () => {
    for (const rows of Object.values(SPRITES)) {
      const runs = spriteRuns(rows);
      const top = runs.filter((r) => rows[r.y]![r.x] === r.code);
      const under = runs.filter((r) => rows[r.y]![r.x] !== r.code);
      expect(top.reduce((n, r) => n + r.width, 0)).toBe(rows.join('').replace(/\./g, '').length);
      const lit = rows.join('').replace(/[^LE]/g, '').length;
      expect(under.reduce((n, r) => n + r.width, 0)).toBe(lit);
    }
  });
});

describe('headFor', () => {
  it('is stable for a login', () => {
    expect(headFor('octocat')).toBe(headFor('octocat'));
    // pinned values: a change to the hash would swap every user's head
    expect(headFor('')).toBe(HEADS[0x811c9dc5 % HEADS.length]);
    expect(headFor('octocat')).toMatchInlineSnapshot(`"head0"`);
    expect(headFor('admin')).toMatchInlineSnapshot(`"head1"`);
  });

  it('spreads logins over every head', () => {
    const seen = new Set(Array.from({ length: 50 }, (_, i) => headFor('user' + String(i))));
    expect(seen.size).toBe(HEADS.length);
  });
});
