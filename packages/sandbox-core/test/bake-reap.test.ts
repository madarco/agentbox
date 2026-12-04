// A bake deletes the snapshot it supersedes only when this machine baked it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bakedByStamp,
  bakerLabel,
  keptSupersededLine,
  mayReapSuperseded,
} from '../src/bake-reap.js';

describe('mayReapSuperseded', () => {
  it('reaps a snapshot this machine baked', () => {
    expect(mayReapSuperseded({ bakedBy: 'm-hub' }, 'm-hub')).toEqual({ reap: true });
  });

  it('keeps one another machine baked: the record came from it (bake sharing), and it may boot from it', () => {
    expect(mayReapSuperseded({ bakedBy: 'm-control-box' }, 'm-scratch')).toEqual({
      reap: false,
      reason: 'baked-elsewhere',
      baker: 'm-control-box',
    });
  });

  it('keeps its own base once it was shared with the control box, which may boot it', () => {
    expect(mayReapSuperseded({ bakedBy: 'm-pc', shared: true }, 'm-pc')).toEqual({
      reap: false,
      reason: 'shared',
    });
  });

  it('falls back to skillsHost, the machine id older records carry', () => {
    expect(mayReapSuperseded({ skillsHost: 'm-hub' }, 'm-hub')).toEqual({ reap: true });
    expect(mayReapSuperseded({ skillsHost: 'm-other' }, 'm-hub')).toMatchObject({ reap: false });
  });

  it('keeps a record that names no baker, and keeps everything when this machine has no id', () => {
    expect(mayReapSuperseded({}, 'm-hub')).toEqual({ reap: false, reason: 'baker-unknown' });
    expect(mayReapSuperseded(undefined, 'm-hub')).toEqual({ reap: false, reason: 'baker-unknown' });
    expect(mayReapSuperseded({ bakedBy: 'm-hub' }, null)).toEqual({
      reap: false,
      reason: 'no-machine-id',
    });
  });

  it('stamps, labels without exposing the id, and says why a snapshot was kept', () => {
    expect(bakedByStamp('m-hub')).toEqual({ bakedBy: 'm-hub' });
    expect(bakedByStamp(null)).toEqual({});
    expect(bakerLabel('m-hub')).toMatch(/^[0-9a-f]{16}$/);
    expect(bakerLabel('m-hub')).not.toContain('m-hub');
    expect(
      keptSupersededLine('hetzner', '123', { reap: false, reason: 'baked-elsewhere' }),
    ).toMatch(/kept the superseded hetzner snapshot 123: another machine baked it/);
  });
});

describe('every snapshot reaper asks the rule before it deletes', () => {
  const src = (pkg: string) =>
    readFileSync(join(__dirname, '..', '..', pkg, 'src', 'prepare.ts'), 'utf8');
  const cases: [string, RegExp, RegExp][] = [
    ['sandbox-hetzner', /planHetznerReap\(supersededEntry/, /client\.deleteImage\(superseded\)/],
    [
      'sandbox-digitalocean',
      /mayReapSuperseded\(supersededEntry\)/,
      /client\.deleteSnapshot\(String\(superseded\)\)/,
    ],
    ['sandbox-vercel', /mayReapSuperseded\(supersededEntry\)/, /await old\.delete\(\)/],
  ];
  it('sandbox-hetzner: a failed image read keeps the snapshot', () => {
    expect(src('sandbox-hetzner')).toContain("decision = { reap: false, reason: 'unverified' };");
  });
  for (const [pkg, check, del] of cases) {
    it(`${pkg}: the check comes before the delete`, () => {
      const s = src(pkg);
      const at = s.search(check);
      expect(at, 'no reap check').toBeGreaterThan(-1);
      expect(s.slice(at).search(del), 'the delete is not after the check').toBeGreaterThan(0);
      expect(s.slice(0, at).search(del), 'a delete before the check').toBe(-1);
    });
  }
  it('sandbox-daytona: each of its three superseded deletes is behind the rule', () => {
    const s = src('sandbox-daytona');
    const deletes = [...s.matchAll(/deleteSnapshotQuietly\(.*superseded\)/g)].length;
    const checks = [...s.matchAll(/mayReapSuperseded\(supersededEntry\)/g)].length;
    expect(deletes).toBe(3);
    expect(checks).toBe(3);
  });
});
