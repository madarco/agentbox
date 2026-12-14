import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CloudBoxPoller } from '../src/cloud-poller.js';
import { createRelayServer, type RelayServerHandle } from '../src/server.js';
import { BRIDGE_TOKEN_HEADER } from '../src/types.js';

/**
 * A Daytona v2 preview proxy reads `Authorization: Bearer` as a Daytona access
 * token and strips it before the request reaches the box, so every poll of a
 * v2 box came back "invalid bridge token" (measured in the e2e run). The bridge
 * token travels in its own header.
 */
let relay: RelayServerHandle | undefined;
afterEach(async () => {
  if (relay) await new Promise<void>((r) => relay!.server.close(() => r()));
  relay = undefined;
});

async function startBoxRelay(bridgeToken: string): Promise<string> {
  relay = createRelayServer({ port: 0, host: '127.0.0.1', mode: 'box', bridgeToken });
  await new Promise<void>((r) => relay!.server.listen(0, '127.0.0.1', () => r()));
  const { port } = relay.server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}`;
}

describe('the in-box bridge token header', () => {
  it('authenticates with the header alone (no bearer, as behind a Daytona proxy)', async () => {
    const base = await startBoxRelay('bt-1');
    const ok = await fetch(`${base}/bridge/healthz`, {
      headers: { [BRIDGE_TOKEN_HEADER]: 'bt-1' },
    });
    expect(ok.status).toBe(200);
    const wrong = await fetch(`${base}/bridge/healthz`, {
      headers: { [BRIDGE_TOKEN_HEADER]: 'nope' },
    });
    expect(wrong.status).toBe(401);
    const none = await fetch(`${base}/bridge/healthz`);
    expect(none.status).toBe(401);
  });

  it('still takes the bearer, for host pollers that predate the header', async () => {
    const base = await startBoxRelay('bt-2');
    const r = await fetch(`${base}/bridge/healthz`, { headers: { Authorization: 'Bearer bt-2' } });
    expect(r.status).toBe(200);
  });

  // The proxy strips the bearer: a poller that relied on it would get 401 forever.
  it('a Daytona poller (with a preview token) gets through on the header', async () => {
    const base = await startBoxRelay('bt-3');
    const logs: string[] = [];
    const poller = new CloudBoxPoller({
      boxId: 'b',
      previewUrl: base,
      bridgeToken: 'bt-3',
      previewToken: 'pt',
      logger: (l) => logs.push(l),
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 800));
    await poller.stop();
    expect(logs.filter((l) => l.includes('invalid bridge token'))).toEqual([]);
  });
});
