import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deviceTokenFor,
  readDeviceCredential,
  readDeviceCredentials,
  removeDeviceCredential,
  writeDeviceCredential,
} from '../src/hub-device.js';
import {
  hubNameError,
  hubRegistryPath,
  pinMachineHubEnv,
  readHubRegistry,
  registerHub,
  renameHub,
  resetMachineHubEnvPin,
  suggestHubName,
  unregisterHub,
  withMachineHubEnv,
} from '../src/hub-registry.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hub-registry-'));
});
afterEach(() => {
  resetMachineHubEnvPin();
  rmSync(home, { recursive: true, force: true });
});

describe('hub registry', () => {
  it('registers, renames and removes hubs in a 0600 file', () => {
    expect(registerHub('https://a.example/', 'team', home)).toEqual({
      name: 'team',
      url: 'https://a.example',
    });
    expect(statSync(hubRegistryPath(home)).mode & 0o777).toBe(0o600);
    // The same URL again keeps its entry.
    expect(registerHub('https://a.example', undefined, home).name).toBe('team');
    expect(() => registerHub('https://b.example', 'team', home)).toThrow(/already exists/);
    expect(registerHub('https://b.example', undefined, home).name).toBe('remote');
    renameHub('remote', 'personal', home);
    expect(readHubRegistry(home).map((h) => h.name)).toEqual(['team', 'personal']);
    expect(unregisterHub('team', home)?.url).toBe('https://a.example');
    expect(readHubRegistry(home)).toEqual([{ name: 'personal', url: 'https://b.example' }]);
  });

  it('reserves local and validates names', () => {
    expect(hubNameError('local')).toMatch(/reserved/);
    expect(hubNameError('Bad Name')).not.toBeNull();
    expect(hubNameError('work-2')).toBeNull();
    expect(() => registerHub('https://x.example', 'local', home)).toThrow(/reserved/);
  });

  it('derives a name from the host once remote is taken', () => {
    registerHub('https://a.example', 'remote', home);
    expect(suggestHubName('https://116.203.123.112.sslip.io', undefined, home)).toBe(
      '116-203-123-112',
    );
  });
});

describe('device tokens per hub', () => {
  const cred = (hubUrl: string, token: string) => ({
    hubUrl,
    deviceId: 'd',
    label: 'pc',
    token,
    enrolledAt: '',
  });

  it('keeps one token per hub, so a second login does not drop the first', () => {
    writeDeviceCredential(cred('https://a.example', 'abdev_a'), home);
    writeDeviceCredential(cred('https://b.example/', 'abdev_b'), home);
    expect(deviceTokenFor('https://a.example', home)).toBe('abdev_a');
    expect(deviceTokenFor('https://b.example', home)).toBe('abdev_b');
    // device.json is the latest login, as older CLIs read it.
    expect(readDeviceCredential(home)?.hubUrl).toBe('https://b.example');
    expect(readDeviceCredentials(home)).toHaveLength(2);
    expect(removeDeviceCredential(home, 'https://a.example')).toBe(true);
    expect(deviceTokenFor('https://a.example', home)).toBe('');
    expect(deviceTokenFor('https://b.example', home)).toBe('abdev_b');
    expect(removeDeviceCredential(home)).toBe(true);
    expect(deviceTokenFor('https://b.example', home)).toBe('');
  });
});

describe('machine hub env pin', () => {
  it('restores the pinned credentials for a daemon spawn', () => {
    const env: NodeJS.ProcessEnv = { AGENTBOX_RELAY_ADMIN_TOKEN: 'machine' };
    expect(withMachineHubEnv(env)).toBe(env);
    pinMachineHubEnv(env);
    const rescoped = { AGENTBOX_RELAY_ADMIN_TOKEN: 'other', AGENTBOX_HUB_API_KEY: 'other' };
    expect(withMachineHubEnv(rescoped)).toEqual({ AGENTBOX_RELAY_ADMIN_TOKEN: 'machine' });
  });
});
