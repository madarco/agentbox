import { mkdtempSync, readdirSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launchMcpServer, type McpEnv } from '../src/mcp-servers/launch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// A one-shot stdio server: answers the first request with its API_KEY.
const SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (l) => {
  const m = JSON.parse(l);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { key: process.env.API_KEY } }) + '\\n');
});`;

describe('launchMcpServer', () => {
  it('writes a 0600 env file, gives the child its env, and removes the file on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctl-mcp-run-'));
    dirs.push(dir);
    const env: McpEnv = {
      name: 'fake',
      version: 'v',
      env: { API_KEY: 'k-123' },
      headers: {},
      missing: [],
    };
    const launched = await launchMcpServer(
      {
        name: 'fake',
        placement: 'box',
        transport: 'stdio',
        version: 'v',
        command: process.execPath,
        args: ['-e', SERVER],
      },
      { fetchEnv: () => Promise.resolve(env), runDir: () => Promise.resolve(dir) },
    );
    const [name] = readdirSync(dir);
    expect(name).toMatch(new RegExp(`^fake\\.${String(process.pid)}-\\d+\\.env$`));
    const file = join(dir, name!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe('API_KEY="k-123"\n');
    const answer = new Promise<unknown>((r) => launched.connection.onMessage(r));
    launched.connection.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(await answer).toEqual({ jsonrpc: '2.0', id: 1, result: { key: 'k-123' } });
    const closed = new Promise<void>((r) => launched.connection.onClose(() => r()));
    launched.connection.close();
    await closed;
    await launched.cleanup();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses hub placement before fetching anything', async () => {
    let fetched = false;
    await expect(
      launchMcpServer(
        { name: 'n', placement: 'hub', transport: 'http', version: 'v', url: 'https://x' },
        { fetchEnv: () => ((fetched = true), Promise.reject(new Error('no'))) },
      ),
    ).rejects.toThrow(/hub placement/);
    expect(fetched).toBe(false);
  });
});

describe('env files', () => {
  it('writes nothing for a server that cannot start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctl-mcp-run-'));
    dirs.push(dir);
    let fetched = false;
    await expect(
      launchMcpServer(
        { name: 'nocmd', placement: 'box', transport: 'stdio', version: 'v' },
        {
          fetchEnv: () => ((fetched = true), Promise.reject(new Error('no'))),
          runDir: () => Promise.resolve(dir),
        },
      ),
    ).rejects.toThrow(/no command/);
    expect(fetched).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('mcp sync signalling', () => {
  it('signals only pids that are still aggregators', async () => {
    const { announceAggregator, signalAggregators } = await import('../src/mcp-servers/sync.js');
    const dir = mkdtempSync(join(tmpdir(), 'ctl-mcp-sync-'));
    dirs.push(dir);
    await announceAggregator(dir, 4242);
    await announceAggregator(dir, 4343);
    const killed: number[] = [];
    const told = await signalAggregators(
      dir,
      (pid) => void killed.push(pid),
      (pid) => Promise.resolve(pid === 4242),
    );
    expect(told).toBe(1);
    expect(killed).toEqual([4242]);
    expect(readdirSync(dir)).toEqual(['aggregator-4242']);
  });
});
