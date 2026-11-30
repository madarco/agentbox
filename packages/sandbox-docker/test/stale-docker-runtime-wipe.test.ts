import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { STALE_DOCKER_RUNTIME_DIRS, staleDockerRuntimeWipeScript } from '../src/dockerd.js';

const PATTERN = '[r]un/docker/containerd/containerd\\.(sock|toml)';

// Command lines of the processes a live dockerd owns (docker 27/28).
const MANAGED_CONTAINERD = 'containerd --config /var/run/docker/containerd/containerd.toml';
const SHIM =
  '/usr/bin/containerd-shim-runc-v2 -namespace moby -id 0123abcd -address /var/run/docker/containerd/containerd.sock';

const matches = (text: string): boolean => new RegExp(PATTERN).test(text);

describe('staleDockerRuntimeWipeScript', () => {
  it('recognises a live managed containerd and shim', () => {
    expect(matches(MANAGED_CONTAINERD)).toBe(true);
    expect(matches(SHIM)).toBe(true);
    expect(matches(MANAGED_CONTAINERD.replace('/var/run/', '/run/'))).toBe(true);
  });

  it('does not match the shell that runs it, nor an unrelated system containerd', () => {
    expect(matches(staleDockerRuntimeWipeScript('$SUDO'))).toBe(false);
    expect(matches(staleDockerRuntimeWipeScript())).toBe(false);
    expect(matches('/usr/bin/containerd')).toBe(false);
  });

  it('uses the same pattern as agentbox-dockerd-start', () => {
    const script = readFileSync(
      fileURLToPath(new URL('../scripts/agentbox-dockerd-start', import.meta.url)),
      'utf8',
    );
    expect(script).toContain(`pgrep -f '${PATTERN}'`);
    // Same dirs, same order, and the same no-pgrep guard as the TS copy.
    expect(script).toMatch(
      new RegExp(
        STALE_DOCKER_RUNTIME_DIRS.map((d) => d.replace(/\//g, '\\/')).join('\\s+(?:\\\\\\s+)?'),
      ),
    );
    expect(script).toContain('command -v pgrep');
    expect(staleDockerRuntimeWipeScript()).toContain(`pgrep -f '${PATTERN}'`);
  });

  it('clears both runtime trees under both run spellings and never the data root', () => {
    const sh = staleDockerRuntimeWipeScript('$SUDO');
    for (const dir of [
      '/run/docker/containerd',
      '/run/docker/runtime-runc',
      '/var/run/docker/containerd',
      '/var/run/docker/runtime-runc',
    ]) {
      expect(sh).toContain(` ${dir}`);
    }
    expect(sh).toContain('$SUDO rm -rf');
    expect(sh).not.toContain('/var/lib/docker');
    expect(sh).toContain('pgrep -x dockerd');
  });

  it('is valid bash', () => {
    execFileSync('bash', ['-n', '-c', staleDockerRuntimeWipeScript('$SUDO')]);
    execFileSync('bash', [
      '-n',
      fileURLToPath(new URL('../scripts/agentbox-dockerd-start', import.meta.url)),
    ]);
  });
});
