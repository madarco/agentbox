import { afterEach, describe, expect, it } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchApprovals } from './_approvals-dispatch';

/**
 * `openedByClient` is the flag that keeps a link from opening twice — once on
 * the machine that claimed it and once more wherever the relay happens to run.
 * The tray has shipped it since before the hub emitted `open-link`, so the
 * route must accept it rather than silently dropping it into the ether.
 */
describe('POST /approvals/{id}/answer: openedByClient', () => {
  let calls: unknown[][] = [];
  const answer = async (
    body: unknown,
  ): Promise<{ status: number; args: unknown[]; openIn?: unknown }> => {
    calls = [];
    globalThis.__AGENTBOX_HUB_BACKEND = {
      answerApproval: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({ ok: true });
      },
    } as unknown as HubBackend;
    const res = await dispatchApprovals(
      new Request('http://hub.test/api/v1/approvals/p1/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agentbox-actor': 'session' },
        body: JSON.stringify(body),
      }),
    );
    // id, answer, cancelled, openedByClient (the organization filter is the caller's).
    return { status: res.status, args: calls[0]?.slice(0, 4) ?? [], openIn: calls[0]?.[6] };
  };

  afterEach(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  });

  it('passes the flag through when true', async () => {
    expect(await answer({ answer: 'y', openedByClient: true })).toMatchObject({
      status: 200,
      args: ['p1', 'y', undefined, true],
    });
  });

  it("passes openIn 'box' through, and refuses any other value", async () => {
    expect(await answer({ answer: 'y', openIn: 'box' })).toMatchObject({
      status: 200,
      openIn: 'box',
    });
    expect((await answer({ answer: 'y', openIn: 'elsewhere' })).status).toBe(400);
  });

  it('omits it when false or absent, so a plain answer stays a plain answer', async () => {
    expect((await answer({ answer: 'y', openedByClient: false })).args).toEqual([
      'p1',
      'y',
      undefined,
      undefined,
    ]);
    expect((await answer({ answer: 'n' })).args).toEqual(['p1', 'n', undefined, undefined]);
  });

  it('rejects a non-boolean rather than coercing it', async () => {
    expect(await answer({ answer: 'y', openedByClient: 'yes' })).toMatchObject({
      status: 400,
      args: [],
    });
  });

  it('still carries cancelled alongside it', async () => {
    expect((await answer({ answer: 'n', cancelled: true, openedByClient: true })).args).toEqual([
      'p1',
      'n',
      true,
      true,
    ]);
  });
});
