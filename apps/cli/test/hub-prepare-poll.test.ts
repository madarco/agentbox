// A hub bake is reported as gone only when the hub says it has no such job: a
// status read that times out or hits a 502 is not a verdict on the bake.
import { describe, expect, it } from 'vitest';
import type { Provider } from '@agentbox/core';
import { bakeViaHub } from '../src/control-plane/hub-prepare.js';
import { HubApiError, type HubApiClient } from '../src/control-plane/hub-api-client.js';

type Read = () => Promise<{ status: string; error?: string }>;

function clientOf(reads: Read[]): HubApiClient {
  let i = 0;
  return {
    prepareProvider: async () => 'job-1',
    streamJobLog: async () => undefined,
    getJob: async () => reads[Math.min(i++, reads.length - 1)]!(),
  } as unknown as HubApiClient;
}

const transient: Read = async () => {
  throw new HubApiError('timed out', 'unavailable', 504);
};
const notFound: Read = async () => {
  throw new HubApiError('job not found: job-1', 'not_found', 404);
};
const running: Read = async () => ({ status: 'running' });
const done: Read = async () => ({ status: 'done' });

const bake = (client: HubApiClient, unreachableMs = 60_000) =>
  bakeViaHub({
    client,
    providerName: 'hetzner',
    provider: {} as Provider,
    agentSettings: {},
    custody: null,
    coLocated: true,
    onLog: () => {},
    pollMs: 1,
    unreachableMs,
  });

describe('bakeViaHub status polling', () => {
  it('keeps following a bake through failed status reads and reports it done', async () => {
    expect(await bake(clientOf([running, transient, transient, running, done]))).toEqual({
      status: 'adopted',
    });
  });

  it('reports gone only when the hub says the job is unknown', async () => {
    const out = await bake(clientOf([running, notFound]));
    expect(out).toEqual({
      status: 'failed',
      detail: "the control box's bake job job-1 ended gone",
    });
  });

  it('stops following when the hub stays unreachable, saying the bake may still run', async () => {
    const out = await bake(clientOf([running, transient]), 20);
    expect(out.status).toBe('failed');
    expect(out.status === 'failed' && out.detail).toMatch(/lost contact with the hub.*job-1/);
  });
});

describe('bakeViaHub refusals', () => {
  it('stops at once when the hub refuses the status read', async () => {
    const refused: Read = async () => {
      throw new HubApiError('invalid token', 'unauthorized', 401);
    };
    const out = await bake(clientOf([running, refused]));
    expect(out).toEqual({
      status: 'failed',
      detail: 'the hub refused to report bake job job-1: invalid token',
    });
  });
});
