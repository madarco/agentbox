// Set HOME before any import that reads `homedir()` at module load.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'agentbox-cp-secrets-home-'));
process.env.HOME = TEST_HOME;

const { filterProviderSecrets, installControlPlaneSecrets, mergeControlPlaneSecrets } =
  await import('../src/control-plane-secrets.js');
type Io = Parameters<typeof installControlPlaneSecrets>[0];

afterAll(() => {
  rmSync(TEST_HOME, { recursive: true, force: true });
});

// Placeholder values only: these tests never see a real credential.
describe('mergeControlPlaneSecrets', () => {
  it('keeps unmanaged keys, comments, blanks and their order', () => {
    const existing = [
      '# owner switches',
      'AGENTBOX_BENCH_LAB=1',
      '',
      'HCLOUD_TOKEN=old-hc',
      'export AGENTBOX_BENCH_LAB_TOKEN=lab-placeholder',
      'SOMETHING_BY_HAND=x',
    ].join('\n');
    const out = mergeControlPlaneSecrets(existing, 'HCLOUD_TOKEN=new-hc\n');
    expect(out).toBe(
      [
        '# owner switches',
        'AGENTBOX_BENCH_LAB=1',
        '',
        'HCLOUD_TOKEN=new-hc',
        'export AGENTBOX_BENCH_LAB_TOKEN=lab-placeholder',
        'SOMETHING_BY_HAND=x',
        '',
      ].join('\n'),
    );
  });

  it('replaces an `export `-prefixed managed key in place and drops later duplicates', () => {
    const existing = 'A=1\nexport E2B_API_KEY=old\nB=2\nE2B_API_KEY=older\n';
    expect(mergeControlPlaneSecrets(existing, 'E2B_API_KEY=new\n')).toBe(
      'A=1\nE2B_API_KEY=new\nB=2\n',
    );
  });

  it("drops the provider's other keys when the upload carries that provider", () => {
    const existing = 'DAYTONA_JWT_TOKEN=jwt\nDAYTONA_PROJECT_ID=prj\nKEEP=1\n';
    expect(mergeControlPlaneSecrets(existing, 'DAYTONA_API_KEY=key\n')).toBe(
      'KEEP=1\nDAYTONA_API_KEY=key\n',
    );
  });

  it('keeps a provider and GH_TOKEN the upload does not mention', () => {
    const existing = 'VERCEL_TOKEN=v\nGH_TOKEN=gh\n';
    expect(mergeControlPlaneSecrets(existing, 'HCLOUD_TOKEN=hc\n')).toBe(
      'VERCEL_TOKEN=v\nGH_TOKEN=gh\nHCLOUD_TOKEN=hc\n',
    );
  });

  it('ships GH_HOST with a GHES token and drops a stale one with a github.com token', () => {
    expect(mergeControlPlaneSecrets('X=1\n', 'GH_TOKEN=t\nGH_HOST=ghe.example.com\n')).toBe(
      'X=1\nGH_TOKEN=t\nGH_HOST=ghe.example.com\n',
    );
    expect(
      mergeControlPlaneSecrets('GH_TOKEN=old\nGH_HOST=ghe.example.com\nX=1\n', 'GH_TOKEN=new\n'),
    ).toBe('GH_TOKEN=new\nX=1\n');
    // No token in the upload: the box keeps its own pair.
    expect(
      mergeControlPlaneSecrets('GH_TOKEN=t\nGH_HOST=ghe.example.com\n', 'HCLOUD_TOKEN=hc\n'),
    ).toBe('GH_TOKEN=t\nGH_HOST=ghe.example.com\nHCLOUD_TOKEN=hc\n');
  });

  it('replaces GH_TOKEN when the deploy ships one', () => {
    expect(mergeControlPlaneSecrets('GH_TOKEN=old\nX=1\n', 'GH_TOKEN=new\n')).toBe(
      'GH_TOKEN=new\nX=1\n',
    );
  });

  it('writes just the upload for a missing (empty) file', () => {
    expect(mergeControlPlaneSecrets('', 'HCLOUD_TOKEN=hc\nGH_TOKEN=gh\n')).toBe(
      'HCLOUD_TOKEN=hc\nGH_TOKEN=gh\n',
    );
  });

  it('is a no-op for an empty upload, and tolerates CRLF and no final newline', () => {
    expect(mergeControlPlaneSecrets('A=1\r\n# c\r\nB=2', '')).toBe('A=1\n# c\nB=2\n');
    expect(mergeControlPlaneSecrets('', '')).toBe('');
  });
});

describe('filterProviderSecrets: scope keys need their credential', () => {
  it("ships nothing for a provider whose login isn't in the file", () => {
    // A Vercel CLI login: team/project ids, no token. An endpoint alone likewise.
    const body = 'VERCEL_AUTH_SOURCE=cli\nVERCEL_TEAM_ID=t\nVERCEL_PROJECT_ID=p\nE2B_DOMAIN=d\n';
    expect(filterProviderSecrets(body)).toBe('');
  });

  it("ships a provider's scope keys along with its credential", () => {
    expect(filterProviderSecrets('VERCEL_TEAM_ID=t\nexport VERCEL_TOKEN=v\n')).toBe(
      'VERCEL_TEAM_ID=t\nVERCEL_TOKEN=v\n',
    );
  });

  it("so a scope-only upload keeps the box's token for that provider", () => {
    const upload = filterProviderSecrets('VERCEL_TEAM_ID=pc-team\nHCLOUD_TOKEN=hc\n');
    expect(mergeControlPlaneSecrets('VERCEL_TOKEN=box\nVERCEL_TEAM_ID=box-team\n', upload)).toBe(
      'VERCEL_TOKEN=box\nVERCEL_TEAM_ID=box-team\nHCLOUD_TOKEN=hc\n',
    );
  });

  it('keeps values byte for byte, trailing whitespace included', () => {
    const upload = filterProviderSecrets('DAYTONA_API_KEY=k\nDAYTONA_V2_API_URL=https://x/ \n');
    expect(mergeControlPlaneSecrets('', upload)).toBe(
      'DAYTONA_API_KEY=k\nDAYTONA_V2_API_URL=https://x/ \n',
    );
  });
});

/** A fake ssh layer: "remote" commands run in a local sh, uploads are copies. */
function localIo(): Io & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exec: (cmd) => {
      calls.push(cmd);
      try {
        // Like sshExec: stdout with the final newline trimmed.
        const stdout = execFileSync('sh', ['-c', cmd], { encoding: 'utf8' }).replace(/\n$/, '');
        return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
      } catch (e) {
        const err = e as { status?: number; stderr?: string };
        return Promise.resolve({ exitCode: err.status ?? 1, stdout: '', stderr: err.stderr ?? '' });
      }
    },
    upload: (local, remote) => {
      calls.push(`upload ${remote}`);
      copyFileSync(local, remote);
      return Promise.resolve();
    },
  };
}

describe('installControlPlaneSecrets', () => {
  const dir = mkdtempSync(join(TEST_HOME, 'hub-data-'));
  const path = join(dir, 'secrets.env');

  it('merges into an existing file and leaves it 0600', async () => {
    writeFileSync(path, 'AGENTBOX_BENCH_LAB=1\nHCLOUD_TOKEN=old\n', { mode: 0o644 });
    const wrote = await installControlPlaneSecrets(localIo(), path, 'HCLOUD_TOKEN=new\n');
    expect(wrote).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('AGENTBOX_BENCH_LAB=1\nHCLOUD_TOKEN=new\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('creates the file when the box has none', async () => {
    rmSync(path, { force: true });
    expect(await installControlPlaneSecrets(localIo(), path, 'E2B_API_KEY=k\n')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('E2B_API_KEY=k\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('does not touch the file when nothing changes', async () => {
    writeFileSync(path, 'E2B_API_KEY=k\nX=1\n');
    const io = localIo();
    expect(await installControlPlaneSecrets(io, path, 'E2B_API_KEY=k\n')).toBe(false);
    expect(io.calls.some((c) => c.startsWith('upload'))).toBe(false);
  });

  it('re-merges when the hub rewrites the file between the read and the swap', async () => {
    writeFileSync(path, 'HCLOUD_TOKEN=old\n');
    const io = localIo();
    let raced = false;
    const racing: Io = {
      exec: io.exec,
      upload: async (local, remote) => {
        // The hub saves a key right after our first read.
        if (!raced) {
          raced = true;
          writeFileSync(path, 'HCLOUD_TOKEN=old\nAGENTBOX_BENCH_LAB_TOKEN=lab\n');
        }
        await io.upload(local, remote);
      },
    };
    expect(await installControlPlaneSecrets(racing, path, 'HCLOUD_TOKEN=new\n')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('HCLOUD_TOKEN=new\nAGENTBOX_BENCH_LAB_TOKEN=lab\n');
    expect(io.calls.filter((c) => c.startsWith('upload'))).toHaveLength(2);
  });

  it('refuses to write when the read fails, instead of writing the upload alone', async () => {
    writeFileSync(path, 'AGENTBOX_BENCH_LAB=1\n');
    const io = localIo();
    const failing: Io = {
      exec: () => Promise.resolve({ exitCode: 255, stdout: '', stderr: 'connection reset' }),
      upload: io.upload,
    };
    await expect(installControlPlaneSecrets(failing, path, 'HCLOUD_TOKEN=x\n')).rejects.toThrow(
      /could not read/,
    );
    expect(readFileSync(path, 'utf8')).toBe('AGENTBOX_BENCH_LAB=1\n');
    expect(io.calls).toEqual([]);
  });
});
