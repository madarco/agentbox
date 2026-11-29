import { describe, expect, it } from 'vitest';
import { bootRow, boxRow, bucketRow, failureRow, turnRow } from '../src/lib/perf-format.js';

describe('perf-format', () => {
  it('shows the count instead of a percentile under the minimum', () => {
    expect(
      bootRow({
        provider: 'hetzner',
        size: 'cx23',
        location: null,
        ready: 2,
        totalMs: { n: 2, p50: null, p90: null },
      }),
    ).toEqual(['hetzner cx23 unknown', '2', 'n=2', '-']);
    expect(
      turnRow(
        {
          agent: 'claude',
          model: 'claude-opus-5-5',
          provider: 'docker',
          location: 'local',
          turns: 3,
          measured: 3,
          tps: { p10: 1, p50: 2, p90: 3 },
          errors: {},
          fatalErrors: 0,
        },
        5,
      )[4],
    ).toBe('n=3');
  });

  it('prints failures with config apart and the failing steps', () => {
    expect(
      failureRow({
        provider: 'hetzner',
        ready: 3,
        failed: 1,
        configFailed: 1,
        failureRate: 0.25,
        errors: { capacity: 1, config: 1 },
        steps: { provision: 1 },
      }),
    ).toEqual(['hetzner', '3', '1 (+1 config)', '25.0%', 'capacity:1 config:1', 'provision:1']);
  });

  it('marks a host-view CPU and counts stalled minutes', () => {
    const row = boxRow({
      id: 'abcdef1234567890',
      name: null,
      provider: null,
      minute: '2026-11-29T10:00:00.000Z',
      cpus: 2,
      busy: 40,
      steal: 12,
      activity: 'idle',
      flags: ['steal'],
      minutes: 10,
      stalledMinutes: 10,
      flagged: { steal: 5, 'io-stall': 5 },
    });
    expect(row[0]).toBe('abcdef123456');
    expect(row[3]).toBe('40h');
    expect(row[9]).toBe('10/10 min');
  });

  it('reads a boot minute as boot', () => {
    const r = bucketRow({
      minute: '2026-11-29T10:00:00.000Z',
      n: 4,
      cpus: 2,
      busy: { avg: 90 },
      steal: { avg: 0 },
      iow: { avg: 0 },
      use: { avg: 180 },
      tasks: { boot: 1, idle: 3 },
      agent: { none: 4 },
    });
    expect(r[2]).toBe('boot');
    expect(r[3]).toBe('180');
  });
});
