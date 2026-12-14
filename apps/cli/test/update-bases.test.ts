// `hub update` and the bases a new build makes stale.
import { describe, expect, it } from 'vitest';
import { basesLostByUpdate, freshBases, lostBasesLine } from '../src/control-plane/update-bases.js';
import type { HubApiProvider } from '../src/control-plane/hub-api-client.js';

const p = (
  id: string,
  baseStatus: HubApiProvider['baseStatus'],
  jobId?: string,
): HubApiProvider => ({
  id,
  label: id,
  configured: true,
  baseStatus,
  ...(jobId ? { jobId } : {}),
});

describe('the bases an update made stale', () => {
  it('only the ones that were fresh before and are not now, nor already baking', () => {
    const before = freshBases([
      p('hetzner', 'fresh'),
      p('vercel', 'fresh'),
      p('e2b', 'unprepared'),
    ]);
    expect(before).toEqual(['hetzner', 'vercel']);
    const after = [p('hetzner', 'stale'), p('vercel', 'stale', 'job-1'), p('e2b', 'unprepared')];
    expect(basesLostByUpdate(before, after)).toEqual(['hetzner']);
  });

  it('a base still fresh, one the hub cannot grade yet, or a provider gone, is nothing to say', () => {
    expect(basesLostByUpdate(['hetzner', 'daytona'], [p('hetzner', 'fresh')])).toEqual([]);
    expect(basesLostByUpdate(['hetzner'], [p('hetzner', 'unknown')])).toEqual([]);
    expect(basesLostByUpdate(['hetzner'], [p('hetzner', undefined)])).toEqual([]);
  });

  it('one line naming each command', () => {
    expect(lostBasesLine(['hetzner', 'vercel'])).toBe(
      'The new build needs new hetzner, vercel bases: until they are baked, a create there bakes first. ' +
        'Run `agentbox prepare --provider hetzner`, `agentbox prepare --provider vercel` ' +
        '(or `agentbox hub update --rebake` next time).',
    );
  });
});
