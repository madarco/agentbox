import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

// Isolate HOME before the module under test reads it at import time (it is
// imported dynamically below, after this runs).
const HOME = mkdtempSync(join(tmpdir(), 'agentbox-envfile-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { loadControlPlaneEnv, recordHubKeyIssuer } =
  await import('../src/control-plane/env-file.js');

const KEYS = [
  'AGENTBOX_CONTROL_PLANE_URL',
  'AGENTBOX_HUB_API_KEY',
  'AGENTBOX_RELAY_ADMIN_TOKEN',
  'AGENTBOX_HUB_KEY_ISSUER',
  'GH_TOKEN',
] as const;
const saved = new Map<string, string | undefined>();
let dir: string;
let path: string;

beforeEach(() => {
  for (const k of KEYS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), 'agentbox-envfile-'));
  path = join(dir, 'control-plane.env');
});

afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

describe('control-plane.env key issuer', () => {
  it('recordHubKeyIssuer writes the normalized URL next to the keys', () => {
    writeFileSync(path, 'AGENTBOX_HUB_API_KEY=k\nAGENTBOX_RELAY_ADMIN_TOKEN=a\n');
    recordHubKeyIssuer('https://hub.example.com/', path);
    expect(readFileSync(path, 'utf8')).toMatch(
      /^AGENTBOX_HUB_KEY_ISSUER=https:\/\/hub\.example\.com$/m,
    );
  });

  it('recordHubKeyIssuer leaves a file without shared keys alone', () => {
    writeFileSync(path, 'GH_TOKEN=x\n');
    recordHubKeyIssuer('https://hub.example.com', path);
    expect(readFileSync(path, 'utf8')).toBe('GH_TOKEN=x\n');
  });

  it('loadControlPlaneEnv withholds the shared keys from a hub they were not issued for', () => {
    writeFileSync(
      path,
      'AGENTBOX_HUB_API_KEY=k\nAGENTBOX_RELAY_ADMIN_TOKEN=a\nGH_TOKEN=x\nAGENTBOX_HUB_KEY_ISSUER=https://hub.example.com\n',
    );
    process.env.AGENTBOX_CONTROL_PLANE_URL = 'https://other.example.com';
    loadControlPlaneEnv(path);
    expect(process.env.AGENTBOX_HUB_API_KEY).toBeUndefined();
    expect(process.env.AGENTBOX_RELAY_ADMIN_TOKEN).toBeUndefined();
    expect(process.env.GH_TOKEN).toBe('x');
  });

  it('loadControlPlaneEnv merges them for their issuer, and for a file with no record', () => {
    writeFileSync(
      path,
      'AGENTBOX_HUB_API_KEY=k\nAGENTBOX_RELAY_ADMIN_TOKEN=a\nAGENTBOX_HUB_KEY_ISSUER=https://hub.example.com\n',
    );
    process.env.AGENTBOX_CONTROL_PLANE_URL = 'https://hub.example.com/';
    loadControlPlaneEnv(path);
    expect(process.env.AGENTBOX_HUB_API_KEY).toBe('k');
    expect(process.env.AGENTBOX_RELAY_ADMIN_TOKEN).toBe('a');

    delete process.env.AGENTBOX_HUB_API_KEY;
    writeFileSync(path, 'AGENTBOX_HUB_API_KEY=legacy\n');
    process.env.AGENTBOX_CONTROL_PLANE_URL = 'https://other.example.com';
    loadControlPlaneEnv(path);
    expect(process.env.AGENTBOX_HUB_API_KEY).toBe('legacy');
  });
});
