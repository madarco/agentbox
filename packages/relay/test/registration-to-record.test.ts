import { describe, expect, it } from 'vitest';
import { buildAgentDescriptors } from '@agentbox/sandbox-core';
import { primaryAgent } from '@agentbox/core';
import {
  recordAgents,
  registrationAgents,
  registrationToBoxRecord,
} from '../src/registration-to-record.js';
import type { BoxRegistration } from '../src/types.js';

// A stable, non-random token so assertions are deterministic.
const TOKEN = 'tok-fixed';
const freshToken = (): string => TOKEN;

function reg(overrides: Partial<BoxRegistration> = {}): BoxRegistration {
  return {
    boxId: 'box-1',
    token: 'reg-token',
    name: 'brave-otter',
    registeredAt: '2026-07-01T00:00:00.000Z',
    kind: 'cloud',
    backend: 'e2b',
    sandboxId: 'sbx-abc',
    createdAt: '2026-07-01T00:00:00.000Z',
    agent: 'claude',
    image: 'tmpl-xyz',
    webPort: 8080,
    originUrl: 'git@github.com:o/r.git',
    worktrees: [
      { containerPath: '/workspace', hostMainRepo: '/tmp/clone', branch: 'agentbox/brave-otter' },
    ],
    ...overrides,
  };
}

describe('registrationToBoxRecord keeps the daytona sandbox class', () => {
  // Without it a PC adopting a hub-created daytona container read the class as
  // absent, treated the box as a VM, and wrapped every exec in `sudo -u vscode`
  // while already vscode ("user vscode is not allowed to execute ... as vscode").
  it('carries sandboxClass onto the record', () => {
    const rec = registrationToBoxRecord(reg({ backend: 'daytona', sandboxClass: 'container' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.cloud?.sandboxClass).toBe('container');
  });

  it("keeps an existing record's class when the registration has none", () => {
    const first = registrationToBoxRecord(reg({ backend: 'daytona', sandboxClass: 'linux-vm' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    const again = registrationToBoxRecord(reg({ backend: 'daytona' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
      existing: first,
    });
    expect(again.cloud?.sandboxClass).toBe('linux-vm');
  });
});

describe('registrationToBoxRecord', () => {
  it('rebuilds a drivable cloud record from an SDK-provider registration', () => {
    const rec = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.id).toBe('box-1');
    expect(rec.name).toBe('brave-otter');
    expect(rec.provider).toBe('e2b');
    expect(rec.container).toBe('cloud:sbx-abc');
    expect(rec.image).toBe('tmpl-xyz');
    expect(rec.lastAgent).toBe('claude');
    expect(rec.cloud?.backend).toBe('e2b');
    expect(rec.cloud?.sandboxId).toBe('sbx-abc');
    expect(rec.cloud?.webPort).toBe(8080);
    expect(rec.cloud?.topology).toBe('control-plane');
    expect(rec.cloud?.controlPlaneUrl).toBe('https://hub.example');
    // No local clone → no worktree bookkeeping (the registration's hostMainRepo
    // is the control box's create-time temp clone, deleted after create).
    expect(rec.gitWorktrees).toBeUndefined();
    // SDK providers mint no per-box key → no ssh target (no bogus identityFile).
    expect(rec.ssh).toBeUndefined();
    // The relay token rides the registration; bridge token falls back to freshToken.
    expect(rec.relayToken).toBe('reg-token');
    expect(rec.cloud?.bridgeToken).toBe(TOKEN);
  });

  it('sets an ssh target with identityFile for a VPS provider with a publicHost', () => {
    const rec = registrationToBoxRecord(
      reg({ backend: 'hetzner', sandboxId: '12345', publicHost: '10.0.0.1' }),
      { controlPlaneUrl: 'https://hub.example', freshToken },
    );
    expect(rec.ssh?.host).toBe('10.0.0.1');
    expect(rec.ssh?.user).toBe('vscode');
    expect(rec.ssh?.identityFile).toMatch(/12345\/ssh\/id_ed25519$/);
  });

  it('builds local git worktree bookkeeping when a projectRoot is supplied (PC adopt)', () => {
    const rec = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      projectRoot: '/home/me/proj',
      projectIndex: 3,
      freshToken,
    });
    expect(rec.projectRoot).toBe('/home/me/proj');
    expect(rec.projectIndex).toBe(3);
    expect(rec.workspacePath).toBe('/home/me/proj');
    expect(rec.gitWorktrees?.[0]).toMatchObject({
      kind: 'root',
      hostMainRepo: '/home/me/proj',
      containerPath: '/workspace',
      branch: 'agentbox/brave-otter',
    });
  });

  it('preserves existing local identity + tokens on re-adopt', () => {
    const existing = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      freshToken: () => 'first-bridge',
    });
    const refreshed = registrationToBoxRecord(reg({ image: 'tmpl-new' }), {
      controlPlaneUrl: 'https://hub.example',
      existing,
      freshToken: () => 'second-bridge',
    });
    // Live tokens are kept (already injected in the running box); only new fields update.
    expect(refreshed.id).toBe(existing.id);
    expect(refreshed.cloud?.bridgeToken).toBe(existing.cloud?.bridgeToken);
    expect(refreshed.image).toBe('tmpl-new');
  });

  it('falls back to agentbox/<name> branch and freshToken when the registration is sparse', () => {
    const rec = registrationToBoxRecord(
      { boxId: 'b2', token: '', name: 'lone-wolf', registeredAt: '2026-07-01T00:00:00.000Z' },
      { controlPlaneUrl: '', freshToken },
    );
    expect(rec.provider).toBe('docker');
    expect(rec.cloud?.workspaceBranch).toBe('agentbox/lone-wolf');
    // No registration bridgeToken → freshToken fallback.
    expect(rec.cloud?.bridgeToken).toBe(TOKEN);
    expect(rec.lastAgent).toBeUndefined();
  });
});

/**
 * The decision path behind "an agentless hub box started from another PC runs
 * the OpenClaw gateway" (#426 sign-off): hub registration -> PC B adopts it
 * (`hub adopt`) -> PC B's start re-registers it with the record's agent ->
 * the box's `agents.list` asks PC B's relay -> descriptors.
 */
describe('agents.list for a box adopted on another PC', () => {
  /** PC B adopts the registration, then its start re-registers with `primaryAgent`. */
  function servicesAfterAdoptAndStart(agent: string | undefined): string[] {
    const rec = registrationToBoxRecord(reg({ agent }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    const boxAgents = registrationAgents({ agent: primaryAgent(rec) });
    expect(boxAgents).toEqual(recordAgents(rec));
    return buildAgentDescriptors({ boxAgents })
      .agents.filter((a) => a.service)
      .map((a) => a.id);
  }

  it('starts no service agent in an agentless box', () => {
    expect(servicesAfterAdoptAndStart(undefined)).toEqual([]);
    expect(servicesAfterAdoptAndStart('none')).toEqual([]);
  });

  it('still starts the gateway of an adopted openclaw box', () => {
    expect(servicesAfterAdoptAndStart('openclaw')).toEqual(['openclaw']);
  });

  it('a claude box gets no service agent either', () => {
    expect(servicesAfterAdoptAndStart('claude')).toEqual([]);
  });

  it('a re-adopt keeps the agents a record already lists', () => {
    const existing = registrationToBoxRecord(reg({ agent: 'claude' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    const rec = registrationToBoxRecord(reg({ agent: 'codex' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
      existing: { ...existing, agents: ['claude', 'codex'] },
    });
    expect(rec.agents).toEqual(['claude', 'codex']);
  });

  it('an adopted record carries the full agents list, repo and origin stamp', () => {
    const rec = registrationToBoxRecord(
      reg({
        agent: 'claude',
        agents: ['claude', 'openclaw'],
        originUrl: 'git@github.com:o/r.git',
        repoKey: 'github.com/o/r',
        originMachineId: 'pc-a',
        originFolder: '/a/r',
      }),
      { controlPlaneUrl: 'https://hub.example', freshToken },
    );
    expect(rec).toMatchObject({
      agents: ['claude', 'openclaw'],
      originUrl: 'git@github.com:o/r.git',
      repoKey: 'github.com/o/r',
      originMachineId: 'pc-a',
      originFolder: '/a/r',
    });
    expect(registrationAgents({ agent: 'claude', agents: ['openclaw'] })).toEqual([
      'claude',
      'openclaw',
    ]);
  });

  it('an adopted record keeps the listed mark, so its re-registration still lists every repo', () => {
    const rec = registrationToBoxRecord(
      reg({
        worktrees: [
          { containerPath: '/workspace', hostMainRepo: '/x', branch: 'agentbox/b', listed: true },
          { containerPath: '/workspace/web', hostMainRepo: '/x/web', branch: 'agentbox/b' },
        ],
      }),
      { controlPlaneUrl: 'https://hub.example', freshToken, projectRoot: '/p' },
    );
    expect(rec.gitWorktrees?.map((w) => w.listed)).toEqual([true, undefined]);
  });

  it("treats 'none' as agentless in both helpers", () => {
    expect(registrationAgents({ agent: 'none' })).toBeUndefined();
  });
});

describe('accounts travel with an adopted box (llm-accounts #437-4)', () => {
  const freshToken = () => 'tok';
  it('copies the registration accounts onto the record', () => {
    const rec = registrationToBoxRecord(reg({ accounts: { claude: 'work' } }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.accounts).toEqual({ claude: 'work' });
  });
  it('a box with no named account records none', () => {
    const rec = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.accounts).toBeUndefined();
  });
});

describe('the LLM proxy travels with an adopted box (#446 review B1)', () => {
  const freshToken = () => 'tok';
  const llmProxy = { mode: 'forward' as const, upstream: 'hub.example.com:8790' };
  it('copies the registration llmProxy onto the record', () => {
    const rec = registrationToBoxRecord(reg({ llmProxy }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.llmProxy).toEqual(llmProxy);
  });
  it('keeps an existing record llmProxy when the registration has none', () => {
    const existing = registrationToBoxRecord(reg({ llmProxy }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    const rec = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
      existing,
    });
    expect(rec.llmProxy).toEqual(llmProxy);
  });
});

describe('registrationToBoxRecord rebuilds every registered repo', () => {
  it('maps each worktree under the local checkout, with its origin', () => {
    const rec = registrationToBoxRecord(
      reg({
        worktrees: [
          {
            containerPath: '/workspace',
            hostMainRepo: '/tmp/clone',
            branch: 'agentbox/brave-otter',
          },
          {
            containerPath: '/workspace/web',
            hostMainRepo: '/tmp/clone/web',
            branch: 'agentbox/brave-otter',
            sanctionedBranch: 'feat/x',
            originUrl: 'git@github.com:o/web.git',
          },
        ],
      }),
      { controlPlaneUrl: 'https://hub.example', freshToken, projectRoot: '/Users/me/app' },
    );
    expect(rec.gitWorktrees).toEqual([
      {
        kind: 'root',
        branch: 'agentbox/brave-otter',
        sanctionedBranch: 'agentbox/brave-otter',
        containerPath: '/workspace',
        hostMainRepo: '/Users/me/app',
        gitWorktreePath: '',
        relPathFromWorkspace: '',
      },
      {
        kind: 'nested',
        branch: 'agentbox/brave-otter',
        sanctionedBranch: 'feat/x',
        containerPath: '/workspace/web',
        hostMainRepo: '/Users/me/app/web',
        gitWorktreePath: '',
        relPathFromWorkspace: 'web',
        originUrl: 'git@github.com:o/web.git',
      },
    ]);
  });
});

describe('registrationToBoxRecord for a folder of clones', () => {
  it('puts the primary at the checkout and the other clones beside it', () => {
    const rec = registrationToBoxRecord(
      reg({
        worktrees: [
          { containerPath: '/workspace/api', hostMainRepo: '/x/api', branch: 'agentbox/b' },
          { containerPath: '/workspace/web', hostMainRepo: '/x/web', branch: 'agentbox/b' },
        ],
      }),
      { controlPlaneUrl: 'https://hub.example', freshToken, projectRoot: '/Users/me/ws/api' },
    );
    expect(rec.gitWorktrees?.map((w) => [w.containerPath, w.hostMainRepo])).toEqual([
      ['/workspace/api', '/Users/me/ws/api'],
      ['/workspace/web', '/Users/me/ws/web'],
    ]);
  });
});

describe('the multi-repo project id (multi-repo plan §3.5)', () => {
  it('rides the record, so every re-registration sends it again', async () => {
    const { registrationFromRecord } = await import('@agentbox/core');
    const rec = registrationToBoxRecord(reg({ projectId: 'mr-00000000000000aa' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.projectId).toBe('mr-00000000000000aa');
    expect(registrationFromRecord(rec).projectId).toBe('mr-00000000000000aa');
    // A registration that does not name it keeps the existing record's.
    const again = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
      existing: rec,
    });
    expect(again.projectId).toBe('mr-00000000000000aa');
  });

  it('an existing record without one never gains one from a registration', () => {
    const rec = registrationToBoxRecord(reg(), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
    });
    expect(rec.projectId).toBeUndefined();
    const again = registrationToBoxRecord(reg({ projectId: 'mr-00000000000000aa' }), {
      controlPlaneUrl: 'https://hub.example',
      freshToken,
      existing: rec,
    });
    expect(again.projectId).toBeUndefined();
  });
});
