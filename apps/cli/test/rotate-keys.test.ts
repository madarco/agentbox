import { describe, expect, it } from 'vitest';
import { checkRotatedKeys, rotateEnvText } from '../src/control-plane/rotate-keys.js';

const fresh = (() => {
  let n = 0;
  return { token: () => `new${String(++n)}`, password: () => 'pw-new' };
})();

describe('hub key rotation', () => {
  it('replaces both keys in place and keeps every other line', () => {
    const body =
      'AGENTBOX_HUB_PROFILE=hetzner\nAGENTBOX_RELAY_ADMIN_TOKEN=old-admin\nAGENTBOX_HUB_API_KEY=old-api\nAGENTBOX_HUB_ADMIN_PASSWORD=pw\n';
    const r = rotateEnvText(body, {}, fresh);
    expect(r.keys.old).toEqual({ adminToken: 'old-admin', apiKey: 'old-api' });
    expect(r.body).toBe(
      `AGENTBOX_HUB_PROFILE=hetzner\nAGENTBOX_RELAY_ADMIN_TOKEN=${r.keys.adminToken}\nAGENTBOX_HUB_API_KEY=${r.keys.apiKey}\nAGENTBOX_HUB_ADMIN_PASSWORD=pw\n`,
    );
    expect(r.keys.adminPassword).toBeUndefined();
  });

  it('with the admin password: a new one and a one-shot reset marker', () => {
    const r = rotateEnvText('AGENTBOX_HUB_ADMIN_PASSWORD=pw\n', { adminPassword: true }, fresh);
    expect(r.keys.adminPassword).toBe('pw-new');
    expect(r.body).toMatch(/^AGENTBOX_HUB_ADMIN_PASSWORD=pw-new$/m);
    expect(r.body).toMatch(/^AGENTBOX_HUB_ADMIN_PASSWORD_RESET=[0-9a-f]{16}$/m);
    // Keys missing from the file are appended.
    expect(r.body).toMatch(/^AGENTBOX_RELAY_ADMIN_TOKEN=new/m);
  });

  it('checks the old keys are refused and the new ones accepted', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.authorization!.slice('Bearer '.length);
      seen.push(`${new URL(url).pathname} ${token}`);
      return { status: token.startsWith('old') ? 401 : 200 };
    }) as unknown as typeof fetch;
    const checks = await checkRotatedKeys(
      'http://hub/',
      { old: { adminToken: 'old-a', apiKey: 'old-k' }, adminToken: 'new-a', apiKey: 'new-k' },
      fetchImpl,
    );
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(seen).toEqual([
      '/api/v1/boxes old-k',
      '/admin/custody old-a',
      '/api/v1/boxes new-k',
      '/admin/custody new-a',
    ]);
  });
});
