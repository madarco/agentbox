import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_SYNC_SPECS } from '@agentbox/sandbox-core';
import { stageAllAgentStatic } from '../src/sync/agent-static-all.js';

/**
 * Moved here with the dispatch. It reads the `AgentCloudModule` registry now,
 * which lives in this package — `sandbox-core` cannot see it, which is exactly
 * why the dispatch could not stay there once the per-agent stagers moved into
 * their own packages.
 */
const SUBPROCESS_TIMEOUT_MS = 30_000;

describe('stageAllAgentStatic', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stages nothing on a deployed hub, even with a ~/.claude and no rsync', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agentbox-stage-hub-'));
    await mkdir(join(home, '.claude', 'projects', '-x'), { recursive: true });
    await writeFile(join(home, '.claude', 'projects', '-x', 's.jsonl'), '{}\n');
    await mkdir(join(home, '.agentbox-example'), { recursive: true });
    await mkdir(join(home, '.agents', 'skills'), { recursive: true });
    vi.stubEnv('AGENTBOX_HUB_WORKER', 'on');
    vi.stubEnv('AGENTBOX_HUB_EXPOSED', '');
    vi.stubEnv('PATH', home);
    try {
      expect(await stageAllAgentStatic({ hostHome: home })).toEqual([]);
      // An exposed hub is the owner's PC: its config is staged, so a missing
      // rsync must be named.
      vi.stubEnv('AGENTBOX_HUB_EXPOSED', '1');
      await expect(stageAllAgentStatic({ agents: ['example'], hostHome: home })).rejects.toThrow(
        /rsync is not installed/,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it(
    'covers every registered agent, so a new one reaches the cloud snapshots',
    async () => {
      // Scoped to the demo agent against an empty fixture home: the real
      // claude/codex stagers would rsync the developer's own `~/.claude`, which
      // is neither cheap nor deterministic. What matters here is the DISPATCH —
      // that the set comes from the registry, not from a hardcoded triple.
      const home = await mkdtemp(join(tmpdir(), 'agentbox-stage-test-'));
      const stages = await stageAllAgentStatic({ agents: ['example'], hostHome: home });
      try {
        expect(stages.map((s) => s.kind)).toEqual(['example', 'agents']);
        const example = stages.find((s) => s.kind === 'example');
        expect(example?.extractDir).toBe(
          AGENT_SYNC_SPECS.find((s) => s.id === 'example')?.staticPaths[0]?.boxDir,
        );
      } finally {
        for (const s of stages) await s.staged.cleanup();
        await rm(home, { recursive: true, force: true });
      }
    },
    SUBPROCESS_TIMEOUT_MS,
  );

  it(
    'is a clean no-op for an agent the host has no config for',
    async () => {
      // The Phase-7 requirement for openclaw specifically: almost no host has a
      // `~/.openclaw`, and staging one must produce NOTHING rather than fail
      // the whole bake. The generic stager already answers `tarballPath: null`
      // for an absent source; this is what stops a future per-agent stager
      // from quietly making it an error.
      const home = await mkdtemp(join(tmpdir(), 'agentbox-stage-empty-'));
      const stages = await stageAllAgentStatic({ agents: ['openclaw'], hostHome: home });
      try {
        expect(stages.map((s) => s.kind)).toEqual(['openclaw', 'agents']);
        const openclaw = stages.find((s) => s.kind === 'openclaw');
        expect(openclaw?.staged.tarballPath).toBeNull();
        expect(openclaw?.staged.warnings).toEqual([]);
        expect(openclaw?.extractDir).toBe(
          AGENT_SYNC_SPECS.find((s) => s.id === 'openclaw')?.staticPaths[0]?.boxDir,
        );
      } finally {
        for (const s of stages) await s.staged.cleanup();
        await rm(home, { recursive: true, force: true });
      }
    },
    SUBPROCESS_TIMEOUT_MS,
  );
});
