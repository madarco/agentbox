import { describe, expect, it } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';

// A backend that records what it was handed.
const calls: unknown[] = [];
globalThis.__AGENTBOX_HUB_BACKEND = {
  importAccounts: (input: unknown) => {
    calls.push(input);
    return Promise.resolve({ ok: true, value: [] });
  },
} as unknown as HubBackend;
const { POST } = await import('../app/(subscriptions)/api/v1/accounts/import/route');

const req = (items: unknown[], device?: string) =>
  new Request('http://hub/api/v1/accounts/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // The gate stamps the device's actor from its verified token.
      ...(device ? { 'x-agentbox-actor': `device:${device}`, 'x-agentbox-device-id': device } : {}),
    },
    body: JSON.stringify({ items }),
  });

describe('POST /api/v1/accounts/import pins a device to its own machine (#528 review)', () => {
  it('refuses a device token sending another machine', async () => {
    calls.length = 0;
    const res = await POST(req([{ machine: 'A' }, { machine: 'B' }], 'A'));
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('takes a device sending its own machine, and the owner key for any machine', async () => {
    calls.length = 0;
    expect((await POST(req([{ machine: 'A' }], 'A'))).status).toBe(200);
    expect((await POST(req([{ machine: 'B' }]))).status).toBe(200);
    expect(calls.length).toBe(2);
  });
});
