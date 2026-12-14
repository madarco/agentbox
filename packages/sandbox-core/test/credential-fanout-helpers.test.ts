import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  credentialFreshness,
  credentialIdentityMismatch,
  IDENTITY_MISMATCH,
  jsonNumberAt,
  makeRecordingTransport,
  parseCredentialsUpdate,
  pushCredentialToBox,
  readCredentialBackup,
  shouldAcceptCredentialUpdate,
  writeCredentialBackup,
} from '../src/index.js';

const claudeBlob = (expiresAt: number, refresh = 'r') =>
  JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: refresh, expiresAt } });

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('parseCredentialsUpdate', () => {
  it('accepts a valid claude payload and decodes the content', () => {
    const update = parseCredentialsUpdate({
      schema: 1,
      agent: 'claude',
      contentBase64: b64(claudeBlob(123)),
      capturedAt: 'x',
    });
    expect(update).not.toBeNull();
    expect(update!.agent).toBe('claude');
    expect(credentialFreshness('claude', update!.content)).toBe(123);
  });

  it.each([
    ['unknown agent', { agent: 'gpt', contentBase64: b64('{"a":1}') }],
    ['missing content', { agent: 'codex' }],
    [
      'placeholder claude blob',
      { agent: 'claude', contentBase64: b64('{"claudeAiOauth":{"refreshToken":""}}') },
    ],
    ['empty json for codex', { agent: 'codex', contentBase64: b64('{}') }],
    ['non-object', 'nope'],
  ])('rejects %s', (_name, payload) => {
    expect(parseCredentialsUpdate(payload)).toBeNull();
  });
});

describe('shouldAcceptCredentialUpdate', () => {
  it('claude: newest expiresAt wins, equal or older rejected', () => {
    expect(shouldAcceptCredentialUpdate('claude', claudeBlob(200), claudeBlob(100)).accept).toBe(
      true,
    );
    expect(
      shouldAcceptCredentialUpdate('claude', claudeBlob(100), claudeBlob(100, 'other')).accept,
    ).toBe(false);
    expect(shouldAcceptCredentialUpdate('claude', claudeBlob(50), claudeBlob(100)).accept).toBe(
      false,
    );
  });

  it('claude: accepts when there is no existing backup or it has no expiresAt', () => {
    expect(shouldAcceptCredentialUpdate('claude', claudeBlob(200), null).accept).toBe(true);
    expect(
      shouldAcceptCredentialUpdate(
        'claude',
        claudeBlob(200),
        JSON.stringify({ claudeAiOauth: { refreshToken: 'r' } }),
      ).accept,
    ).toBe(true);
  });

  it('claude: rejects an incoming blob with no expiresAt (cannot order)', () => {
    expect(
      shouldAcceptCredentialUpdate(
        'claude',
        JSON.stringify({ claudeAiOauth: { refreshToken: 'r' } }),
        claudeBlob(100),
      ).accept,
    ).toBe(false);
  });

  it('codex/opencode: content change wins, identical is a no-op', () => {
    expect(shouldAcceptCredentialUpdate('codex', '{"t":"new"}', '{"t":"old"}').accept).toBe(true);
    expect(shouldAcceptCredentialUpdate('codex', '{"t":"same"}', '{"t":"same"}').accept).toBe(
      false,
    );
    expect(shouldAcceptCredentialUpdate('opencode', '{"t":"x"}', null).accept).toBe(true);
  });
});

describe('writeCredentialBackup / readCredentialBackup', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cred-backup-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes 0600 and round-trips', async () => {
    const path = join(dir, 'claude-credentials.json');
    await writeCredentialBackup('claude', claudeBlob(1), { backupPath: path });
    expect(await readCredentialBackup('claude', { backupPath: path })).toBe(claudeBlob(1));
    const mode = (await stat(path)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(await readFile(path, 'utf8')).toBe(claudeBlob(1));
  });

  it('read returns null when absent', async () => {
    expect(await readCredentialBackup('claude', { backupPath: join(dir, 'nope') })).toBeNull();
  });
});

describe('pushCredentialToBox', () => {
  it('stages next to the canonical path, normalizes owner/mode, then renames onto it', async () => {
    const t = makeRecordingTransport();
    await pushCredentialToBox(t, 'claude', claudeBlob(9));
    const push = t.ops.find((o) => o.op === 'pushFile');
    expect(push!.args['boxDestPath']).toMatch(
      /^\/home\/vscode\/\.claude\/\.credentials\.json\.agentbox-push-[0-9a-f]{8}$/,
    );
    const execs = t.ops.filter((o) => o.op === 'exec');
    expect(execs.some((e) => (e.args['cmd'] as string[]).join(' ').includes('mkdir -p'))).toBe(
      true,
    );
    expect(execs.some((e) => (e.args['cmd'] as string[]).join(' ').includes('chmod 600'))).toBe(
      true,
    );
  });

  it('fails loudly when the in-box normalize fails', async () => {
    const t = makeRecordingTransport({
      execResult: (cmd) =>
        cmd.join(' ').includes('chmod')
          ? { exitCode: 1, stdout: '', stderr: 'denied' }
          : { exitCode: 0, stdout: '', stderr: '' },
    });
    await expect(pushCredentialToBox(t, 'codex', '{"k":1}')).rejects.toThrow('denied');
  });

  it('surfaces stdout when the transport returns everything there (Daytona)', async () => {
    const t = makeRecordingTransport({
      execResult: (cmd) =>
        cmd.join(' ').includes('chmod')
          ? { exitCode: 1, stdout: 'Operation not permitted', stderr: '' }
          : { exitCode: 0, stdout: '', stderr: '' },
    });
    await expect(pushCredentialToBox(t, 'opencode', '{"k":1}')).rejects.toThrow(
      'Operation not permitted',
    );
  });

  it('renames onto the path rather than writing through a symlink into the shared mount', async () => {
    const t = makeRecordingTransport();
    await pushCredentialToBox(t, 'opencode', '{"k":1}');
    const place = t.ops
      .filter((o) => o.op === 'exec')
      .map((e) => (e.args['cmd'] as string[]).join(' '))
      .find((c) => c.includes('chmod 600'));
    // GNU `mv -fT` on Linux, BSD `mv -fh` on a macOS box: both replace the link itself.
    expect(place).toContain('echo -fh || echo -fT');
    expect(place).toMatch(
      /mv \$\(.*\) '\/home\/vscode\/\.local\/share\/opencode\/auth\.json\.agentbox-push-[0-9a-f]{8}' '\/home\/vscode\/\.local\/share\/opencode\/auth\.json'/,
    );
  });
});

describe('credential identity', () => {
  const owned = (account: string, exp = 1): string =>
    JSON.stringify({
      claudeAiOauth: {
        refreshToken: 'r',
        expiresAt: exp,
        accountUuid: account,
        organizationUuid: 'o',
      },
    });

  it('refuses a newer blob of another login, and names why', () => {
    expect(credentialIdentityMismatch('claude', owned('a'), owned('b'))).toBe(true);
    expect(shouldAcceptCredentialUpdate('claude', owned('b', 9), owned('a', 1))).toEqual({
      accept: false,
      reason: IDENTITY_MISMATCH,
    });
  });

  it('accepts a newer blob of the same login', () => {
    expect(shouldAcceptCredentialUpdate('claude', owned('a', 9), owned('a', 1)).accept).toBe(true);
  });

  it('a blob without the identity fields proves nothing', () => {
    expect(credentialIdentityMismatch('claude', owned('a'), claudeBlob(9))).toBe(false);
  });

  it('reads codex`s account id', () => {
    const codex = (id: string): string => JSON.stringify({ tokens: { account_id: id } });
    expect(credentialIdentityMismatch('codex', codex('x'), codex('y'))).toBe(true);
    expect(credentialIdentityMismatch('codex', codex('x'), codex('x'))).toBe(false);
  });
});

describe('freshness is the agent`s declaration, not claude`s JSON inlined', () => {
  /**
   * The rule used to be `realShape === 'claude-oauth'` with
   * `claudeAiOauth.expiresAt` hardcoded in the branch, behind role-shaped names
   * (`oauthExpiresAt`) the naming guard could not see. Any other agent — however
   * OAuth-shaped — got null and fell through to last-writer-wins, which for a
   * ROTATING refresh token accepts a dead blob and logs the fleet out.
   */
  it('reads the declared path for an agent that has one', () => {
    const blob = (exp: number): string => JSON.stringify({ claudeAiOauth: { expiresAt: exp } });
    expect(credentialFreshness('claude', blob(42))).toBe(42);
    expect(shouldAcceptCredentialUpdate('claude', blob(200), blob(100)).accept).toBe(true);
    expect(shouldAcceptCredentialUpdate('claude', blob(100), blob(200)).accept).toBe(false);
  });

  it('names the declared field in its reason, so a refusal is explainable', () => {
    const blob = (exp: number): string => JSON.stringify({ claudeAiOauth: { expiresAt: exp } });
    expect(shouldAcceptCredentialUpdate('claude', blob(200), blob(100)).reason).toBe(
      'newer claudeAiOauth.expiresAt',
    );
    expect(shouldAcceptCredentialUpdate('claude', '{"x":1}', blob(100)).reason).toBe(
      'incoming blob has no claudeAiOauth.expiresAt',
    );
  });

  it('falls back to last-writer-wins for an agent that declares none', () => {
    expect(credentialFreshness('codex', '{"t":"x"}')).toBeNull();
    expect(shouldAcceptCredentialUpdate('codex', '{"t":"new"}', '{"t":"old"}')).toEqual({
      accept: true,
      reason: 'content changed',
    });
  });

  it('jsonNumberAt walks an arbitrary path and rejects non-numbers', () => {
    expect(jsonNumberAt('{"a":{"b":{"c":7}}}', ['a', 'b', 'c'])).toBe(7);
    expect(jsonNumberAt('{"a":{"b":"7"}}', ['a', 'b'])).toBeNull();
    expect(jsonNumberAt('{"a":null}', ['a', 'b'])).toBeNull();
    expect(jsonNumberAt('not json', ['a'])).toBeNull();
  });
});
