import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveKeyScript } from '../src/box-api-key-approval.js';

describe('approveKeyScript', () => {
  const script = approveKeyScript('/tmp/.claude-key-abc');

  it('reads the suffix on stdin, fails on a failed read, and deletes the file', () => {
    expect(script).toContain("cat '/tmp/.claude-key-abc' | node -e '");
    expect(script.startsWith('set -o pipefail; ')).toBe(true);
    expect(script).toContain("asroot rm -f '/tmp/.claude-key-abc'");
  });

  it('never needs jq, which no box image installs', () => {
    expect(script).not.toMatch(/\bjq\b/);
  });

  it('quotes the path', () => {
    expect(approveKeyScript("/tmp/a'b")).toContain(`'/tmp/a'\\''b'`);
  });
});

describe('approveKeyScript, run', () => {
  let home = '';
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const run = (claudeJson?: unknown): { json: unknown; keyLeft: boolean } => {
    home = mkdtempSync(join(tmpdir(), 'approve-key-'));
    mkdirSync(join(home, '.claude'));
    const f = join(home, '.claude', '_claude.json');
    if (claudeJson !== undefined) writeFileSync(f, JSON.stringify(claudeJson));
    const key = join(home, 'suffix');
    writeFileSync(key, 'ABCDEFGHIJKLMNOPQRST');
    execFileSync('bash', ['-c', approveKeyScript(key)], { env: { ...process.env, HOME: home } });
    return { json: JSON.parse(readFileSync(f, 'utf8')), keyLeft: existsSync(key) };
  };

  it("adds the suffix to the box's own _claude.json, and deletes the file", () => {
    const r = run({
      theme: 'dark',
      customApiKeyResponses: { approved: ['ZZZ'], rejected: ['ABCDEFGHIJKLMNOPQRST', 'Y'] },
    });
    expect(r.json).toEqual({
      theme: 'dark',
      customApiKeyResponses: { approved: ['ABCDEFGHIJKLMNOPQRST', 'ZZZ'], rejected: ['Y'] },
    });
    expect(r.keyLeft).toBe(false);
  });

  it('creates the file when the box has none, and adds the suffix once', () => {
    expect(run().json).toEqual({
      customApiKeyResponses: { approved: ['ABCDEFGHIJKLMNOPQRST'], rejected: [] },
    });
  });
});
