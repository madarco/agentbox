import { describe, expect, it } from 'vitest';
import { dropPreEpochLab, dropPreEpochRollup } from '@/lib/bench/epochs';
import type { RollupRow } from '@/lib/bench/store';

const rollup = (day: string, provider: string): RollupRow => ({
  day,
  section: 'boot',
  contributors: {},
  data: { provider, size: 's', location: 'l' },
});

describe('bench provider epochs', () => {
  it('drops daytona rollup rows before the v2 cut-over and keeps the rest', () => {
    const kept = dropPreEpochRollup([
      rollup('2026-12-14', 'daytona'),
      rollup('2026-12-15', 'daytona'),
      rollup('2026-12-01', 'hetzner'),
    ]);
    expect(kept.map((r) => `${r.day} ${(r.data as { provider: string }).provider}`)).toEqual([
      '2026-12-15 daytona',
      '2026-12-01 hetzner',
    ]);
  });

  it('strips daytona rows from an older lab run, leaving its other rows', () => {
    const [old, fresh] = dropPreEpochLab([
      {
        day: '2026-12-10',
        data: {
          boot: [{ provider: 'daytona' }, { provider: 'e2b' }],
          turns: [{ provider: 'daytona' }],
          resources: [],
          machines: [],
        },
      },
      { day: '2026-12-15', data: { boot: [{ provider: 'daytona' }] } },
    ]);
    expect(old!.data).toEqual({
      boot: [{ provider: 'e2b' }],
      turns: [],
      resources: [],
      machines: [],
    });
    expect(fresh!.data).toEqual({ boot: [{ provider: 'daytona' }] });
  });
});
