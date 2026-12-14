import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CloudBoxPoller } from '../src/cloud-poller.js';

/**
 * Helpers to spin up a tiny `/bridge/poll` server returning an empty action
 * batch, and to vend a guaranteed-refused port (bind + close, kernel may not
 * race-rebind it inside the test's lifetime).
 */
function bridgeStub(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/bridge/poll')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ actions: [], events: [], status: null, cursor: 0 }));
        return;
      }
      res.statusCode = 404;
      res.end('');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('no addr');
      }
      resolve({
        url: `http://127.0.0.1:${String(addr.port)}`,
        close: () => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))),
      });
    });
  });
}

async function refusedUrl(): Promise<string> {
  // Bind, capture port, immediately close. Connect attempts to it during the
  // test's lifetime will get ECONNREFUSED.
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') throw new Error('no addr');
      const port = addr.port;
      s.close(() => resolve(`http://127.0.0.1:${String(port)}`));
    });
  });
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // ignore
    }
  }
});

describe('CloudBoxPoller recoverPreviewUrl', () => {
  it('calls recoverPreviewUrl on ECONNREFUSED and switches to the new URL', async () => {
    const live = await bridgeStub();
    cleanups.push(live.close);
    const dead = await refusedUrl();
    const calls: string[] = [];
    let recoveryCount = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: dead,
      bridgeToken: 'tok',
      logger: (line) => calls.push(line),
      recoverPreviewUrl: async () => {
        recoveryCount += 1;
        return live.url;
      },
    });
    poller.start();
    // Wait until the poller has logged at least one successful URL recovery.
    // We don't poll on a hard timer — instead poll the logger output.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (calls.some((l) => l.includes('preview URL recovered'))) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await poller.stop();
    expect(recoveryCount).toBeGreaterThanOrEqual(1);
    expect(calls.some((l) => l.includes(`preview URL recovered: ${dead} → ${live.url}`))).toBe(
      true,
    );
  });

  it('does not loop the recover call on a single failure burst (in-flight de-dupe)', async () => {
    const dead = await refusedUrl();
    let recoveryCount = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: dead,
      bridgeToken: 'tok',
      logger: () => {},
      recoverPreviewUrl: async () => {
        recoveryCount += 1;
        // Slow recovery — simulates an ssh-tunnel reopen.
        await new Promise((r) => setTimeout(r, 100));
        return null; // keep the (dead) URL so the next poll fails again
      },
    });
    poller.start();
    // Let a few poll cycles fire — each one will see ECONNREFUSED. With the
    // in-flight guard each recoveryCount bump matches one COMPLETED recovery,
    // not the parallel storms that would otherwise happen.
    await new Promise((r) => setTimeout(r, 600));
    await poller.stop();
    // Without de-dupe we'd see dozens; with it the count tracks completed
    // sequential calls. Loose upper bound; tight enough to catch a storm.
    expect(recoveryCount).toBeLessThan(20);
    expect(recoveryCount).toBeGreaterThanOrEqual(1);
  });

  it('does not call recoverPreviewUrl on a non-connection error (e.g. 504)', async () => {
    const slow504 = createServer((req, res) => {
      if (req.url?.startsWith('/bridge/poll')) {
        res.statusCode = 504;
        res.end('gateway timeout');
        return;
      }
      res.statusCode = 404;
      res.end('');
    });
    await new Promise<void>((r) => slow504.listen(0, '127.0.0.1', r));
    const addr = slow504.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const url = `http://127.0.0.1:${String(addr.port)}`;
    cleanups.push(() => new Promise((r, j) => slow504.close((e) => (e ? j(e) : r()))));
    let recoveryCount = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: url,
      bridgeToken: 'tok',
      logger: () => {},
      recoverPreviewUrl: async () => {
        recoveryCount += 1;
        return null;
      },
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 400));
    await poller.stop();
    expect(recoveryCount).toBe(0);
  });
});

describe('CloudBoxPoller preview token re-mint', () => {
  // Daytona's preview token expires an hour after minting: the proxy then
  // answers 401, and the poller must re-mint it rather than back off forever.
  it('re-mints the token on a 401 and polls with the new one', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      const tok = String(req.headers['x-daytona-preview-token'] ?? '');
      if (req.url?.startsWith('/bridge/poll')) seen.push(tok);
      if (tok !== 'fresh') {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ actions: [], events: [], status: null, cursor: 0 }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const url = `http://127.0.0.1:${String(addr.port)}`;
    cleanups.push(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
    let recoveries = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: url,
      bridgeToken: 'tok',
      previewToken: 'expired',
      logger: () => {},
      recoverPreviewUrl: async () => {
        recoveries += 1;
        return { url, token: 'fresh' };
      },
    });
    poller.start();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !seen.includes('fresh')) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await poller.stop();
    expect(seen[0]).toBe('expired');
    expect(seen).toContain('fresh');
    expect(recoveries).toBe(1);
  });
});

describe('CloudBoxPoller refused bridge token', () => {
  // A 401 that a fresh preview token does not fix (the in-box relay refusing
  // the BRIDGE token) must keep backing off, not re-mint every 1.5 s.
  it('re-mints once per refusal streak and keeps backing off', async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 401;
      res.end('invalid bridge token');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const url = `http://127.0.0.1:${String(addr.port)}`;
    cleanups.push(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
    let recoveries = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: url,
      bridgeToken: 'wrong',
      previewToken: 'same',
      logger: () => {},
      // Daytona mints a NEW token on every call, so a changed token proves nothing.
      recoverPreviewUrl: async () => {
        recoveries += 1;
        return { url, token: `t${String(recoveries)}` };
      },
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 4000));
    await poller.stop();
    expect(recoveries).toBe(1);
  });
});

describe('CloudBoxPoller 401 without a preview token', () => {
  // On an SSH-tunnelled backend (no preview token) a 401 is the box refusing
  // the bridge token; recovering would rebuild the tunnel every backoff cycle.
  it('does not call recoverPreviewUrl', async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 401;
      res.end('invalid bridge token');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const url = `http://127.0.0.1:${String(addr.port)}`;
    cleanups.push(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
    let recoveries = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: url,
      bridgeToken: 'wrong',
      logger: () => {},
      recoverPreviewUrl: async () => {
        recoveries += 1;
        return url;
      },
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 1000));
    await poller.stop();
    expect(recoveries).toBe(0);
  });
});

describe('CloudBoxPoller respond with an expired preview token', () => {
  it('re-mints the token and sends the result once more', async () => {
    const results: string[] = [];
    const server = createServer((req, res) => {
      const tok = String(req.headers['x-daytona-preview-token'] ?? '');
      if (req.url?.startsWith('/bridge/action-result')) {
        results.push(tok);
        res.statusCode = tok === 'fresh' ? 204 : 401;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const url = `http://127.0.0.1:${String(addr.port)}`;
    cleanups.push(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: url,
      bridgeToken: 'tok',
      previewToken: 'expired',
      logger: () => {},
      recoverPreviewUrl: async () => ({ url, token: 'fresh' }),
    });
    await poller.respond('a1', { exitCode: 0, stdout: '', stderr: '' });
    expect(results).toEqual(['expired', 'fresh']);
  });
});

describe('CloudBoxPoller bridge auth headers', () => {
  async function captureFirstPoll(previewToken?: string): Promise<Record<string, unknown>> {
    let seen: Record<string, unknown> = {};
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/bridge/poll')) seen = { ...req.headers };
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ actions: [], events: [], status: null, cursor: 0 }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    cleanups.push(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
    const poller = new CloudBoxPoller({
      boxId: 'b',
      previewUrl: `http://127.0.0.1:${String(addr.port)}`,
      bridgeToken: 'bt',
      ...(previewToken ? { previewToken } : {}),
      logger: () => {},
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 400));
    await poller.stop();
    return seen;
  }

  // A Daytona v2 proxy reads the bearer as a Daytona access token and strips it.
  it('behind a Daytona preview proxy: the bridge header and preview token, no bearer', async () => {
    const h = await captureFirstPoll('pt');
    expect(h['x-agentbox-bridge-token']).toBe('bt');
    expect(h['x-daytona-preview-token']).toBe('pt');
    expect(h.authorization).toBeUndefined();
  });

  it('elsewhere: the bridge header and the bearer, for older in-box relays', async () => {
    const h = await captureFirstPoll();
    expect(h['x-agentbox-bridge-token']).toBe('bt');
    expect(h.authorization).toBe('Bearer bt');
  });
});

describe('CloudBoxPoller stop', () => {
  /** A bridge that accepts `/bridge/poll` and never answers — a real long-poll. */
  function hangingBridge(): Promise<{ url: string; close: () => Promise<void> }> {
    return new Promise((resolve) => {
      const open: import('node:http').ServerResponse[] = [];
      const server = createServer((req, res) => {
        if (req.url?.startsWith('/bridge/poll')) {
          open.push(res); // never respond
          return;
        }
        res.statusCode = 404;
        res.end('');
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no addr');
        resolve({
          url: `http://127.0.0.1:${String(addr.port)}`,
          close: () =>
            new Promise((r) => {
              for (const res of open) res.destroy();
              server.close(() => r());
            }),
        });
      });
    });
  }

  it('aborts the in-flight poll instead of waiting it out', async () => {
    // Measured before the abort landed: stop() took 26s against a bridge that
    // never answers. That is a 26s window in which a late poll can revive a box
    // the caller just paused on an auto-resuming backend (e2b).
    const bridge = await hangingBridge();
    cleanups.push(bridge.close);
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: bridge.url,
      bridgeToken: 'tok',
      logger: () => {},
    });

    poller.start();
    await new Promise((r) => setTimeout(r, 300)); // let the poll get established
    const t0 = Date.now();
    await poller.stop();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('does not report the stop-abort as a poll error', async () => {
    // The abort surfaces as a socket error; logging it would cry wolf on every
    // pause, and falling through to backoff/recovery would be actively wrong.
    const bridge = await hangingBridge();
    cleanups.push(bridge.close);
    const lines: string[] = [];
    let recoveryCount = 0;
    const poller = new CloudBoxPoller({
      boxId: 'test-box',
      previewUrl: bridge.url,
      bridgeToken: 'tok',
      logger: (l: string) => lines.push(l),
      recoverPreviewUrl: async () => {
        recoveryCount += 1;
        return null;
      },
    });

    poller.start();
    await new Promise((r) => setTimeout(r, 300));
    await poller.stop();
    await new Promise((r) => setTimeout(r, 200));

    expect(lines.filter((l) => l.includes('poll error'))).toEqual([]);
    expect(recoveryCount).toBe(0);
  });
});

/**
 * A bridge that hands out the given action batches (an id starting with `mcp`
 * is an `mcp.message`, anything else a `git.push`), then long-polls empty, and
 * records results.
 */
async function actionBridge(
  batches: string[][],
): Promise<{ url: string; results: string[]; close: () => Promise<void> }> {
  const results: string[] = [];
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/bridge/poll')) {
      const ids = batches.shift() ?? [];
      const actions = ids.map((id) => ({
        id,
        boxId: 'b',
        method: id.startsWith('mcp') ? 'mcp.message' : 'git.push',
        params: {},
        createdAt: new Date().toISOString(),
      }));
      res.setHeader('Content-Type', 'application/json');
      setTimeout(
        () => res.end(JSON.stringify({ actions, events: [], status: null, cursor: 0 })),
        ids.length > 0 ? 0 : 50,
      );
      return;
    }
    if (req.url === '/bridge/action-result') {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        results.push((JSON.parse(body) as { id: string }).id);
        res.end('{}');
      });
      return;
    }
    res.statusCode = 404;
    res.end('');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as import('node:net').AddressInfo;
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    results,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

describe('CloudBoxPoller actions', () => {
  it('an action waiting for an approval does not hold the next one', async () => {
    const batches = [['slow'], ['fast']];
    const results: string[] = [];
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/bridge/poll')) {
        const ids = batches.shift() ?? [];
        const actions = ids.map((id) => ({
          id,
          boxId: 'b',
          method: 'git.push',
          params: {},
          createdAt: new Date().toISOString(),
        }));
        res.setHeader('Content-Type', 'application/json');
        // An empty batch is a long-poll that answers a little later.
        setTimeout(
          () => res.end(JSON.stringify({ actions, events: [], status: null, cursor: 0 })),
          ids.length > 0 ? 0 : 50,
        );
        return;
      }
      if (req.url === '/bridge/action-result') {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString()));
        req.on('end', () => {
          results.push((JSON.parse(body) as { id: string }).id);
          res.end('{}');
        });
        return;
      }
      res.statusCode = 404;
      res.end('');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise((r) => server.close(() => r())));
    const addr = server.address() as import('node:net').AddressInfo;

    let release: () => void = () => {};
    const approval = new Promise<void>((r) => (release = r));
    const poller = new CloudBoxPoller({
      boxId: 'b',
      previewUrl: `http://127.0.0.1:${String(addr.port)}`,
      bridgeToken: 'tok',
      logger: () => {},
      onAction: async (action, respond, run) => {
        if (action.id === 'slow') {
          run.waiting?.(true);
          await approval;
          run.waiting?.(false);
        }
        await respond({ exitCode: 0, stdout: '', stderr: '' });
      },
    });
    poller.start();
    await expect.poll(() => results).toEqual(['fast']);
    release();
    await expect.poll(() => results).toEqual(['fast', 'slow']);
    await poller.stop();
  });

  it('an action doing work still holds the next poll, as before', async () => {
    const { url, results, close } = await actionBridge([['work'], ['next']]);
    cleanups.push(close);
    let release: () => void = () => {};
    const work = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const poller = new CloudBoxPoller({
      boxId: 'b',
      previewUrl: url,
      bridgeToken: 'tok',
      logger: () => {},
      onAction: async (action, respond) => {
        seen.push(action.id);
        if (action.id === 'work') await work;
        await respond({ exitCode: 0, stdout: '', stderr: '' });
      },
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).toEqual(['work']);
    release();
    await expect.poll(() => results).toEqual(['work', 'next']);
    await poller.stop();
  });

  it('stop() ends a waiting approval at once instead of waiting it out', async () => {
    const { url, close } = await actionBridge([['parked']]);
    cleanups.push(close);
    let aborted = false;
    const poller = new CloudBoxPoller({
      boxId: 'b',
      previewUrl: url,
      bridgeToken: 'tok',
      logger: () => {},
      onAction: async (_action, _respond, run) => {
        run.waiting?.(true);
        await new Promise<void>((r) => run.signal?.addEventListener('abort', () => r()));
        aborted = true;
      },
    });
    poller.start();
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    await poller.stop();
    expect(aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('an mcp call waiting on its own approval does not hold polling', async () => {
    const { url, results, close } = await actionBridge([['mcp'], ['next']]);
    cleanups.push(close);
    const poller = new CloudBoxPoller({
      boxId: 'b',
      previewUrl: url,
      bridgeToken: 'tok',
      logger: () => {},
      onAction: async (action, respond) => {
        if (action.id === 'mcp') await new Promise(() => {});
        await respond({ exitCode: 0, stdout: '', stderr: '' });
      },
    });
    poller.start();
    await expect.poll(() => results).toEqual(['next']);
    await poller.stop({ cancelApprovals: false });
  });

  it('a poller replaced on re-registration keeps its waiting approvals', async () => {
    const { CloudBoxPollers } = await import('../src/cloud-poller.js');
    const { url, results, close } = await actionBridge([['parked']]);
    cleanups.push(close);
    let release: () => void = () => {};
    const answered = new Promise<void>((r) => (release = r));
    let aborted = false;
    const set = new CloudBoxPollers();
    const deps = {
      boxId: 'b',
      previewUrl: url,
      bridgeToken: 'tok',
      logger: () => {},
      onAction: async (
        _a: unknown,
        respond: (r: { exitCode: number; stdout: string; stderr: string }) => Promise<void>,
        run: { signal?: AbortSignal; waiting?: (on: boolean) => void },
      ) => {
        run.waiting?.(true);
        run.signal?.addEventListener('abort', () => (aborted = true));
        await answered;
        await respond({ exitCode: 0, stdout: '', stderr: '' });
      },
    };
    set.start('b', deps);
    await new Promise((r) => setTimeout(r, 200));
    set.start('b', { ...deps, onAction: async () => {} });
    release();
    await expect.poll(() => results).toEqual(['parked']);
    expect(aborted).toBe(false);
    await set.stopAll();
  });

  it('a re-registration of the same bridge does not lose the actions of the poll in flight', async () => {
    const { CloudBoxPollers } = await import('../src/cloud-poller.js');
    // The bridge marks an action delivered when it answers a poll, whether or not
    // anyone still reads the answer: hold the answer until after the re-registration.
    const polls: Array<() => void> = [];
    let closedEarly = 0;
    const server = createServer((req, res) => {
      const first = polls.length === 0;
      const body = { actions: first ? [{ id: 'a1', boxId: 'b', method: 'x' }] : [], events: [] };
      res.on('close', () => {
        if (!res.writableEnded) closedEarly++;
      });
      polls.push(() => res.end(JSON.stringify({ ...body, status: null, cursor: 0 })));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const got: string[] = [];
    const deps = (label: string) => ({
      boxId: 'b',
      previewUrl: `http://127.0.0.1:${String(port)}`,
      bridgeToken: 'tok',
      logger: () => {},
      onAction: async (a: { id: string }) => {
        got.push(`${label}:${a.id}`);
      },
    });
    const set = new CloudBoxPollers();
    set.start('b', deps('old'));
    await expect.poll(() => polls.length).toBe(1);
    set.start('b', deps('new'));
    polls[0]!();
    await expect.poll(() => got).toEqual(['new:a1']);
    expect(closedEarly).toBe(0);

    // A changed token is another bridge: the poller is replaced.
    const before = polls.length;
    set.start('b', { ...deps('token'), bridgeToken: 'tok2' });
    await expect.poll(() => polls.length).toBeGreaterThan(before);
    await set.stopAll();
    server.closeAllConnections();
  });
});
