import { describe, expect, it } from 'vitest';
import {
  daytonaBackend,
  daytonaV0BoxMessage,
  DAYTONA_V2_CLASS,
  isDaytonaV2Handle,
  mapDaytonaState,
} from '../src/backend.js';
import { defaultImageName } from '../src/prepare.js';

describe('Daytona v2 platform marker', () => {
  it('refuses only handles a v0 box was recorded with', () => {
    expect(isDaytonaV2Handle({ sandboxClass: DAYTONA_V2_CLASS })).toBe(true);
    expect(isDaytonaV2Handle({ sandboxClass: 'container' })).toBe(false);
    expect(isDaytonaV2Handle({ sandboxClass: 'linux-vm' })).toBe(false);
  });

  // prune's orphan sweep, `recover` and the keepalive build handles from the
  // bare sandbox id; refusing those would leave v2 sandboxes undeletable.
  it('treats a handle with no class as v2', () => {
    expect(isDaytonaV2Handle({})).toBe(true);
  });

  it('refuses lifecycle ops on a v0 box with the delete-and-forget message', async () => {
    const h = { sandboxId: 'old-1', sandboxClass: 'container' };
    await expect(daytonaBackend.start(h)).rejects.toThrow(daytonaV0BoxMessage('old-1'));
    await expect(daytonaBackend.exec(h, 'true')).rejects.toThrow(/Daytona v0/);
    expect(daytonaV0BoxMessage('old-1')).toMatch(/app\.daytona\.io/);
  });

  // destroy says so too: the v0 sandbox keeps running (and billing) there, and
  // `agentbox destroy --force` is what drops the record.
  it('reports a v0 box as missing, and destroy names the --force way out', async () => {
    const h = { sandboxId: 'old-1', sandboxClass: 'linux-vm' };
    expect(await daytonaBackend.state(h)).toBe('missing');
    await expect(daytonaBackend.destroy(h)).rejects.toThrow(/destroy <name> --force/);
  });
});

describe('mapDaytonaState', () => {
  it.each([
    ['queued', 'running'],
    ['creating', 'running'],
    ['starting', 'running'],
    ['started', 'running'],
    ['stopping', 'stopped'],
    ['stopped', 'stopped'],
    ['pausing', 'paused'],
    ['paused', 'paused'],
    ['destroying', 'missing'],
    ['destroyed', 'missing'],
    ['error', 'missing'],
    ['unknown', 'missing'],
    [undefined, 'missing'],
  ] as const)('%s -> %s', (from, to) => {
    expect(mapDaytonaState(from)).toBe(to);
  });
});

describe('defaultImageName', () => {
  it('names the base and a variant by fingerprint, no class or size suffix', () => {
    expect(defaultImageName('abcdef0123456789')).toBe('agentbox-base-abcdef012345');
    expect(defaultImageName('abcdef0123456789', 'claude,codex')).toBe(
      'agentbox-claude-codex-abcdef012345',
    );
  });
});
