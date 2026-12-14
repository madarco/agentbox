// Errors from anywhere in a contract call (a throw in the backend, an unknown
// procedure, input validation) answer the envelope with the STATUS_HINT status,
// on REST, and with the same code and status through the RPC client.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createORPCClient, ORPCError } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import type { HubApiContract } from '@agentbox/hub-api';
import type { DeviceService } from '../app/(devices)/lib/devices';
import { createDeviceService, createMemoryDeviceRepo } from '../app/(devices)/lib/devices';
import { handleRest, handleRpc } from '../lib/orpc-handlers';

const rpc: ContractRouterClient<HubApiContract> = createORPCClient(
  new RPCLink({
    url: 'http://hub.test/api/rpc',
    headers: {
      'x-agentbox-actor': 'session',
      'x-agentbox-organization': 'org_default',
      'x-agentbox-role': 'owner',
      'x-agentbox-user': 'user_owner',
    },
    fetch: (req) => handleRpc(req),
  }),
);

async function rest(method: string, path: string, body?: unknown): Promise<[number, unknown]> {
  const res = await handleRest(
    new Request(`http://hub.test/api/v1${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': 'owner',
        'x-agentbox-user': 'user_owner',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return [res.status, await res.json()];
}

async function rpcError(p: Promise<unknown>): Promise<ORPCError<string, unknown>> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ORPCError) return e;
    throw e;
  }
  throw new Error('expected the call to fail');
}

describe('contract error envelope', () => {
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_DEVICES = undefined;
    vi.restoreAllMocks();
  });

  it('a throw inside the backend is a 500 `internal`, logged, never the stack', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.__AGENTBOX_HUB_DEVICES = {
      list: () => {
        throw new Error('disk on fire');
      },
    } as unknown as DeviceService;
    expect(await rest('GET', '/devices')).toEqual([
      500,
      { error: { code: 'internal', message: 'Internal server error' } },
    ]);
    const e = await rpcError(rpc.devices.list());
    expect([e.status, e.code, e.message]).toEqual([500, 'internal', 'Internal server error']);
    expect(log).toHaveBeenCalled();
  });

  it('an unknown procedure or path is a 404 `not_found`', async () => {
    const r = await handleRpc(
      new Request('http://hub.test/api/rpc/devices/nope', { method: 'POST' }),
    );
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: { code: 'not_found', message: 'unknown procedure' } });
    const v = await handleRest(
      new Request('http://hub.test/api/v1/devices/a/b/c', { method: 'GET' }),
    );
    expect(v.status).toBe(404);
    expect(((await v.json()) as { error: { code: string } }).error.code).toBe('not_found');
  });

  it('input validation is a 400 `invalid_request` carrying the schema message, on both encodings', async () => {
    globalThis.__AGENTBOX_HUB_DEVICES = createDeviceService({ repo: createMemoryDeviceRepo() });
    expect(await rest('POST', '/devices/approve', { userCode: 1 })).toEqual([
      400,
      { error: { code: 'invalid_request', message: 'body must be {userCode}' } },
    ]);
    const e = await rpcError(rpc.devices.approve({ userCode: '' }));
    expect([e.status, e.code, e.message]).toEqual([
      400,
      'invalid_request',
      'body must be {userCode}',
    ]);
  });

  it('a domain error keeps its code over RPC (RFC 8628 poll)', async () => {
    globalThis.__AGENTBOX_HUB_DEVICES = createDeviceService({ repo: createMemoryDeviceRepo() });
    const started = await rpc.devices.code({ deviceId: '0123456789abcdef' });
    const e = await rpcError(rpc.devices.token({ deviceCode: started.deviceCode }));
    expect([e.status, e.code]).toEqual([400, 'authorization_pending']);
    await rpc.devices.approve({ userCode: started.userCode });
    const claimed = await rpc.devices.token({ deviceCode: started.deviceCode });
    expect(claimed.device.id).toBe('0123456789abcdef');
  });
});
