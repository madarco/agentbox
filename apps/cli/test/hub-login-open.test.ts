import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openInBrowser } from '../src/control-plane/ensure-repo-installed.js';
import { approvalNote } from '../src/commands/hub-devices.js';

const PATH = process.env.PATH;
let empty: string | undefined;
afterEach(() => {
  process.env.PATH = PATH;
  if (empty) rmSync(empty, { recursive: true, force: true });
  empty = undefined;
});

describe('hub login on a host with no browser opener', () => {
  it('does not crash when xdg-open/open is missing (the spawn error is async)', async () => {
    empty = mkdtempSync(join(tmpdir(), 'agentbox-no-opener-'));
    process.env.PATH = empty;
    const crashes: unknown[] = [];
    const onError = (err: unknown): void => void crashes.push(err);
    process.on('uncaughtException', onError);
    try {
      expect(() => openInBrowser('https://hub.example.com/devices/approve')).not.toThrow();
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off('uncaughtException', onError);
    }
    expect(crashes).toEqual([]);
  });
});

describe('hub login wording', () => {
  it("asks the person to approve as themselves, not as the hub's owner", () => {
    const text = approvalNote('https://hub.example.com/devices?code=ABCD', 'ABCD-EFGH', 'laptop');
    expect(text).toContain('signed in as yourself');
    expect(text).not.toMatch(/as the owner/);
    expect(text).toContain('ABCD-EFGH');
  });
});
