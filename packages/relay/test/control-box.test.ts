import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveControlBox } from '../src/workspaces/control-box.js';

// HOME is a per-file temp dir (test/setup.ts), so the global config and the
// control-plane env written here are this suite's own.

const CP_DIR = join(homedir(), '.agentbox', 'control-plane');

async function writeGlobalUrl(url: string): Promise<void> {
  await writeFile(
    join(homedir(), '.agentbox', 'config.yaml'),
    `schema: 1\nrelay:\n  controlPlaneUrl: ${url}\n`,
  );
}

beforeEach(async () => {
  await mkdir(CP_DIR, { recursive: true });
});

afterEach(async () => {
  await rm(join(homedir(), '.agentbox'), { recursive: true, force: true });
});

describe('resolveControlBox binds the shared key to its issuer', () => {
  it('presents the key to the hub it was issued for', async () => {
    await writeGlobalUrl('https://hub.example.com');
    await writeFile(
      join(CP_DIR, 'control-plane.env'),
      'AGENTBOX_HUB_API_KEY=shared\nAGENTBOX_HUB_KEY_ISSUER=https://hub.example.com\n',
    );
    expect(await resolveControlBox({ env: {} })).toEqual({
      url: 'https://hub.example.com',
      apiKey: 'shared',
    });
  });

  it('withholds it when the configured hub is another one', async () => {
    await writeGlobalUrl('https://other.example.com');
    await writeFile(
      join(CP_DIR, 'control-plane.env'),
      'AGENTBOX_HUB_API_KEY=shared\nAGENTBOX_HUB_KEY_ISSUER=https://hub.example.com\n',
    );
    expect(await resolveControlBox({ env: {} })).toBeNull();
    // The CLI merges the file into the env of the hub it spawns: still the file's key.
    expect(await resolveControlBox({ env: { AGENTBOX_HUB_API_KEY: 'shared' } })).toBeNull();
  });

  it('an explicitly exported key still wins', async () => {
    await writeGlobalUrl('https://other.example.com');
    await writeFile(
      join(CP_DIR, 'control-plane.env'),
      'AGENTBOX_HUB_API_KEY=shared\nAGENTBOX_HUB_KEY_ISSUER=https://hub.example.com\n',
    );
    expect(await resolveControlBox({ env: { AGENTBOX_HUB_API_KEY: 'operator' } })).toEqual({
      url: 'https://other.example.com',
      apiKey: 'operator',
    });
  });

  it('a file with no recorded issuer serves the globally configured hub', async () => {
    await writeGlobalUrl('https://hub.example.com/');
    await writeFile(join(CP_DIR, 'control-plane.env'), 'AGENTBOX_HUB_API_KEY=shared\n');
    expect((await resolveControlBox({ env: {} }))?.apiKey).toBe('shared');
  });
});
