// The ctl shipper against agy's real layout: the transcript sits under a
// dot-dir four levels below the history root (`brain/<id>/.system_generated/
// logs/transcript.jsonl`). Real `localFileSource`, real `HistoryShipper`, a
// fixture HOME; only the relay sink is replaced.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { HistoryShipper, createRedactor, type HistoryFrame } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';

const home = mkdtempSync(join(tmpdir(), 'ctl-agy-history-'));
vi.stubEnv('HOME', home);
vi.stubEnv('AGENTBOX_BOX_ID', 'box-1');
const { localFileSource } = await import('../src/history-shipper.js');
const { appendHistoryBinding, HISTORY_BINDINGS_PATH } = await import('../src/session-pointer.js');

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('ctl history shipper, antigravity layout', () => {
  it('ships a transcript under brain/<id>/.system_generated/logs', async () => {
    const id = '1ef62ee7-533d-4027-9642-1b8afad1fdb4';
    const configDir = join(home, '.gemini');
    const logs = join(configDir, 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const line = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' });
    writeFileSync(join(logs, 'transcript.jsonl'), `${line}\n`);
    appendHistoryBinding('antigravity', id, join(logs, 'transcript.jsonl'));
    expect(HISTORY_BINDINGS_PATH.startsWith(home)).toBe(true);

    const frames: HistoryFrame[] = [];
    const shipper = new HistoryShipper({
      origin: { boxId: 'box-1' },
      agents: [
        {
          agent: 'antigravity',
          configDir,
          projectKey: '-workspace',
          spec: resolveAgentSpec('antigravity').history!,
        },
      ],
      source: localFileSource,
      sink: {
        ingest: (f) => {
          frames.push(f);
          return Promise.resolve({ ok: true as const, offset: f.offset, sha256: f.sha256 });
        },
      },
      redactor: createRedactor({ secrets: [] }),
      frameMax: 512 * 1024,
    });
    const stats = await shipper.pass();
    expect(stats.errors).toEqual([]);
    expect(stats.files).toBe(1);
    expect(frames.map((f) => f.path)).toEqual([
      `antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`,
    ]);
  });
});
