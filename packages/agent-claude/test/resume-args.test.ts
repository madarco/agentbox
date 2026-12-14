// A restart resumes claude's session only when claude kept a transcript of it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeRuntime } from '../src/cli/runtime.js';

const ID = '0f6c2b1e-1111-2222-3333-444455556666';
let home = '';
afterEach(() => rmSync(home, { recursive: true, force: true }));

function box(opts: { pointer: boolean; transcript: boolean }) {
  home = mkdtempSync(join(tmpdir(), 'resume-'));
  if (opts.pointer) {
    mkdirSync(join(home, '.local/state/agentbox'), { recursive: true });
    writeFileSync(join(home, '.local/state/agentbox/claude-session'), ID);
  }
  if (opts.transcript) {
    mkdirSync(join(home, '.claude/projects/-workspace'), { recursive: true });
    writeFileSync(join(home, '.claude/projects/-workspace', `${ID}.jsonl`), '{}\n');
  }
  return async (script: string): Promise<string> => {
    try {
      return execFileSync('bash', ['-c', script], {
        env: { ...process.env, HOME: home },
        encoding: 'utf8',
      }).trim();
    } catch {
      return '';
    }
  };
}

describe('claude resumeArgs', () => {
  it('resumes a session with a transcript', async () => {
    const exec = box({ pointer: true, transcript: true });
    expect(await claudeRuntime.resume!.resumeArgs(exec)).toEqual(['--resume', ID]);
  });

  it('starts fresh for a session with no turn yet (no transcript): --resume would exit at once', async () => {
    const exec = box({ pointer: true, transcript: false });
    expect(await claudeRuntime.resume!.resumeArgs(exec)).toBeNull();
  });

  it('starts fresh with no recorded session', async () => {
    expect(
      await claudeRuntime.resume!.resumeArgs(box({ pointer: false, transcript: false })),
    ).toBeNull();
  });
});
