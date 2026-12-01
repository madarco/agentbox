import { afterEach, describe, expect, it } from 'vitest';
import { getSession } from '../lib/session';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('getSession on a hub without users', () => {
  it('acts as the default organization owner on localhost', async () => {
    process.env.AGENTBOX_HUB_PROFILE = 'localhost';
    process.env.AGENTBOX_HUB_TOKEN = 'tok';
    expect(await getSession(new Headers())).toEqual({
      user: null,
      organizationId: 'org_default',
      memberRole: 'owner',
      teamIds: ['team_default'],
      teamId: 'team_default',
    });
  });

  it('refuses everyone on a deployed hub with no secret', async () => {
    process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.AGENTBOX_HUB_AUTH;
    expect(await getSession(new Headers())).toBeNull();
  });
});
