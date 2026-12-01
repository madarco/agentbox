import { describe, expect, it } from 'vitest';
import { PIXEL_CODES, SPRITES, spriteRuns } from '@/components/pixel/sprites';

describe('docs pixel sprites', () => {
  const known = new Set<string>(['.', ...PIXEL_CODES]);

  for (const [name, rows] of Object.entries(SPRITES)) {
    it(`${name}: rows of one length, known codes only`, () => {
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
      expect(under.reduce((n, r) => n + r.width, 0)).toBe(
        rows.join('').replace(/[^LE]/g, '').length,
      );
    }
  });
});
