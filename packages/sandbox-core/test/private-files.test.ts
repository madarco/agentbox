import { chmodSync, closeSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensurePrivateDir, ensurePrivateFile, openPrivateAppend } from '../src/private-files.js';

// The hub's log (`~/.agentbox/hub.log`) and its directory are owner-only, also
// on an install that made them with the default umask before.

const mode = (p: string) => statSync(p).mode & 0o777;
let root = '';

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('private files', () => {
  it('make a new state dir and log owner-only', () => {
    root = mkdtempSync(join(tmpdir(), 'agentbox-private-'));
    const dir = join(root, '.agentbox');
    ensurePrivateDir(dir);
    expect(mode(dir)).toBe(0o700);
    const log = join(dir, 'hub.log');
    closeSync(openPrivateAppend(log));
    expect(mode(log)).toBe(0o600);
  });

  it('tighten an existing world-readable dir and log, keeping the log content', () => {
    root = mkdtempSync(join(tmpdir(), 'agentbox-private-'));
    const dir = join(root, '.agentbox');
    ensurePrivateDir(dir);
    chmodSync(dir, 0o755);
    const log = join(dir, 'hub.log');
    writeFileSync(log, 'earlier line\n', { mode: 0o644 });
    chmodSync(log, 0o644);
    ensurePrivateDir(dir);
    ensurePrivateFile(log);
    expect(mode(dir)).toBe(0o700);
    expect(mode(log)).toBe(0o600);
    expect(statSync(log).size).toBe('earlier line\n'.length);
  });
});
