import { describe, expect, it } from 'vitest';
import {
  daytonaBackend,
  daytonaCredentialProblem,
  daytonaPlacementVerdict,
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

  // A throwing destroy leaves the record stuck: the hub reports a failed
  // destroy and the CLI aborts, `--force` or not.
  it('reports a v0 box as missing and lets destroy drop its record', async () => {
    const h = { sandboxId: 'old-1', sandboxClass: 'linux-vm' };
    expect(await daytonaBackend.state(h)).toBe('missing');
    await expect(daytonaBackend.destroy(h)).resolves.toBeUndefined();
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

describe('daytonaCredentialProblem', () => {
  it('accepts an API key, or a JWT with its project', () => {
    expect(daytonaCredentialProblem({ DAYTONA_API_KEY: 'k' })).toBeNull();
    expect(
      daytonaCredentialProblem({ DAYTONA_JWT_TOKEN: 'j', DAYTONA_PROJECT_ID: 'p' }),
    ).toBeNull();
  });

  // A v0 JWT setup would otherwise fail late with an opaque SDK auth error.
  it('names the missing project for a v0 JWT + organization setup', () => {
    expect(
      daytonaCredentialProblem({ DAYTONA_JWT_TOKEN: 'j', DAYTONA_ORGANIZATION_ID: 'o' }),
    ).toMatch(/DAYTONA_PROJECT_ID/);
  });
});

describe('daytonaPlacementVerdict', () => {
  it('offers a box anywhere on the image continent, and in earth', () => {
    expect(daytonaPlacementVerdict('earth', 'us-east-ash-1').offered).toBe(true);
    expect(daytonaPlacementVerdict('us', 'us-east-ash-1').offered).toBe(true);
    expect(daytonaPlacementVerdict('us-east-iad-2', 'us-east-ash-1').offered).toBe(true);
  });

  it('refuses a box pinned to the other continent, naming the fix', () => {
    const v = daytonaPlacementVerdict('eu-central', 'us-east-ash-1');
    expect(v.offered).toBe(false);
    expect(v.reason).toMatch(/--location eu-central/);
  });

  it('cannot tell without a recorded image region', () => {
    expect(daytonaPlacementVerdict('eu-central', undefined).offered).toBe(true);
  });
});
