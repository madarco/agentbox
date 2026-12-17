import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { pickCodexAuth } from '../src/auth-pick.js';
import { stageCodexCredentialsForUpload } from '../src/host-stage.js';

const auth = (account: string, lastRefresh: string): string =>
  JSON.stringify({
    tokens: { account_id: account, refresh_token: `rt-${lastRefresh}` },
    last_refresh: lastRefresh,
  });

describe('pickCodexAuth', () => {
  it('takes the host login when it renewed the same account later', () => {
    expect(
      pickCodexAuth(auth('a', '2026-11-22T10:00:00Z'), auth('a', '2026-12-08T10:00:00Z')),
    ).toBe('host');
  });
  it('keeps the backup when it is the newer one', () => {
    expect(
      pickCodexAuth(auth('a', '2026-12-10T10:00:00Z'), auth('a', '2026-12-08T10:00:00Z')),
    ).toBe('backup');
  });
  it('never swaps in a login of another account', () => {
    expect(
      pickCodexAuth(auth('a', '2026-11-22T10:00:00Z'), auth('b', '2026-12-08T10:00:00Z')),
    ).toBe('backup');
  });
  it('keeps an API-key backup over a host ChatGPT login', () => {
    expect(
      pickCodexAuth(JSON.stringify({ OPENAI_API_KEY: 'sk-x' }), auth('a', '2026-12-08T10:00:00Z')),
    ).toBe('backup');
  });
  it('falls back to whichever copy parses', () => {
    expect(pickCodexAuth(null, auth('a', '2026-12-08T10:00:00Z'))).toBe('host');
    expect(pickCodexAuth('not json', auth('a', '2026-12-08T10:00:00Z'))).toBe('host');
    expect(pickCodexAuth(auth('a', '2026-12-08T10:00:00Z'), null)).toBe('backup');
    expect(pickCodexAuth(null, null)).toBeNull();
  });
});

describe('stageCodexCredentialsForUpload', () => {
  it('ships the newer host login over a stale backup', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agentbox-codex-pick-'));
    try {
      await mkdir(join(home, '.agentbox'), { recursive: true });
      await mkdir(join(home, '.codex'), { recursive: true });
      await writeFile(
        join(home, '.agentbox', 'codex-credentials.json'),
        auth('a', '2026-11-22T10:00:00Z'),
      );
      const fresh = auth('a', '2026-12-08T10:00:00Z');
      await writeFile(join(home, '.codex', 'auth.json'), fresh);
      const res = await stageCodexCredentialsForUpload({ hostHome: home });
      expect(res.tarballPath).not.toBeNull();
      const out = join(home, 'out');
      await mkdir(out);
      await execa('tar', ['-xzf', res.tarballPath as string, '-C', out]);
      expect(await readFile(join(out, 'auth.json'), 'utf8')).toBe(fresh);
      await res.cleanup();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});
