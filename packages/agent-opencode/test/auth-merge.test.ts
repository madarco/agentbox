import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { mergeOpencodeAuth } from '../src/auth-merge.js';
import { stageOpencodeCredentialsForUpload } from '../src/host-stage.js';

const oauth = (expires: number) => ({
  type: 'oauth',
  refresh: `r${expires}`,
  access: `a${expires}`,
  expires,
});

describe('mergeOpencodeAuth', () => {
  it('keeps the OAuth entry that expires last, per provider', () => {
    const host = JSON.stringify({ openai: oauth(100), anthropic: oauth(900) });
    const backup = JSON.stringify({ openai: oauth(500), anthropic: oauth(200) });
    expect(JSON.parse(mergeOpencodeAuth([host, backup]) ?? '')).toEqual({
      openai: oauth(500),
      anthropic: oauth(900),
    });
  });
  it('unions the providers and lets the first copy win a non-OAuth tie', () => {
    const a = JSON.stringify({ groq: { type: 'api', key: 'first' } });
    const b = JSON.stringify({ groq: { type: 'api', key: 'second' }, openai: oauth(1) });
    expect(JSON.parse(mergeOpencodeAuth([a, b]) ?? '')).toEqual({
      groq: { type: 'api', key: 'first' },
      openai: oauth(1),
    });
  });
  it('skips copies that are missing or not JSON', () => {
    expect(mergeOpencodeAuth([null, 'nope'])).toBeNull();
    expect(
      JSON.parse(mergeOpencodeAuth([null, 'nope', JSON.stringify({ x: oauth(3) })]) ?? ''),
    ).toEqual({
      x: oauth(3),
    });
  });
});

describe('stageOpencodeCredentialsForUpload', () => {
  it('does not let an older backup shadow a host login renewed later', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agentbox-opencode-merge-'));
    try {
      await mkdir(join(home, '.agentbox'), { recursive: true });
      await mkdir(join(home, '.local', 'share', 'opencode'), { recursive: true });
      await writeFile(
        join(home, '.agentbox', 'opencode-credentials.json'),
        JSON.stringify({ openai: oauth(100) }),
      );
      await writeFile(
        join(home, '.local', 'share', 'opencode', 'auth.json'),
        JSON.stringify({ openai: oauth(200) }),
      );
      const res = await stageOpencodeCredentialsForUpload({ hostHome: home });
      const out = join(home, 'out');
      await mkdir(out);
      await execa('tar', ['-xzf', res.tarballPath as string, '-C', out]);
      expect(JSON.parse(await readFile(join(out, 'auth.json'), 'utf8'))).toEqual({
        openai: oauth(200),
      });
      await res.cleanup();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});
