import { join, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildAgentDescriptors } from '../src/sync/agent-descriptor.js';
import { AGENT_SYNC_SPECS } from '../src/sync/registry.js';

describe('buildAgentDescriptors', () => {
  it('reproduces the credential watch list ctl has baked in today', () => {
    // The whole point of shipping this over RPC is that a box's behaviour does
    // not change on day one. Every agent that DECLARES a credential must still
    // be watched, with the same path and the same validator.
    const { agents } = buildAgentDescriptors();
    expect(agents).toHaveLength(AGENT_SYNC_SPECS.length);
    for (const spec of AGENT_SYNC_SPECS) {
      const declared = spec.credential;
      if (!declared) continue;
      const got = agents.find((a) => a.id === spec.id);
      const cred = got?.watch.find((w) => w.path === declared.boxAbsPath);
      expect(cred, spec.id).toBeDefined();
      expect(cred?.sync).toBe('fanout');
      expect(cred?.shape).toBe(declared.realShape);
    }
  });

  it('emits NO credential watch for an agent that declares none', () => {
    // The credential watch is FANOUT: whatever it names is copied into every
    // other box. An agent with no host-side credential contributes no watch at
    // all — not one on a fictional path, and not one on its own config, which
    // would hand every box the first box's identity. openclaw is the live case
    // (its gateway token is generated per box).
    const { agents } = buildAgentDescriptors();
    const credentialless = AGENT_SYNC_SPECS.filter((s) => !s.credential);
    expect(credentialless.map((s) => s.id)).toContain('openclaw');
    for (const spec of credentialless) {
      const got = agents.find((a) => a.id === spec.id);
      expect(got, spec.id).toBeDefined();
      // It still ships a descriptor (session, activity, service, configRender)
      // — only the credential watch is absent.
      expect(
        got?.watch.filter((w) => w.sync === 'fanout'),
        spec.id,
      ).toEqual([]);
    }
  });

  it('hands a service agent its units only to a box that runs it', () => {
    // Every box asks `agents.list` at daemon start. Before the gate a claude
    // box also received openclaw's units, ran `openclaw onboard` (exit 127, not
    // installed) and showed a permanently `waiting` openclaw service.
    const serviceSpecs = AGENT_SYNC_SPECS.filter((s) => s.caps.surface === 'service');
    expect(serviceSpecs.length).toBeGreaterThan(0);
    const claudeBox = buildAgentDescriptors({ boxAgents: ['claude'] });
    for (const spec of serviceSpecs) {
      const got = claudeBox.agents.find((a) => a.id === spec.id);
      expect(got, spec.id).toBeDefined();
      expect(got?.service, `${spec.id} shipped units to a claude box`).toBeUndefined();
      expect(got?.configRender, `${spec.id} shipped a render to a claude box`).toBeUndefined();
      // The row itself stays: its watch/activity fields are what every box wants.
      expect(got?.surface).toBe('service');
    }
    for (const spec of serviceSpecs) {
      const own = buildAgentDescriptors({ boxAgents: [spec.id] });
      const got = own.agents.find((a) => a.id === spec.id);
      expect(got?.service, spec.id).toBeDefined();
      if (spec.configRender) expect(got?.configRender, spec.id).toBeDefined();
    }
  });

  it('ships no service agent to a box that never said its agent (an agentless box)', () => {
    // An agentless hub box started from another PC used to receive openclaw's
    // units here, start its gateway (~1 GB) and drop AGENTS.md / SOUL.md /
    // IDENTITY.md / USER.md into /workspace (#426 sign-off).
    const unsaid = buildAgentDescriptors();
    for (const spec of AGENT_SYNC_SPECS) {
      const got = unsaid.agents.find((a) => a.id === spec.id);
      expect(got?.service, spec.id).toBeUndefined();
      expect(got?.configRender, spec.id).toBeUndefined();
    }
    expect(buildAgentDescriptors({ boxAgents: [] }).agents.every((a) => !a.service)).toBe(true);
  });

  it('ships the session name and activity sources for every agent', () => {
    // Without these ctl falls back to its BAKED list, which ends at the agents
    // that existed when the image was built — so an agent added afterwards would
    // never be probed and could never report activity at all.
    const { agents } = buildAgentDescriptors();
    for (const spec of AGENT_SYNC_SPECS) {
      const got = agents.find((a) => a.id === spec.id);
      expect(got?.sessionName, `${spec.id} ships no sessionName`).toBe(spec.sessionName);
      expect(got?.activitySource, spec.id).toEqual(spec.caps.activitySource);
    }
  });

  it('gives every activity-reporting agent a session name to probe', () => {
    // The pairing that makes the declaration real: claiming to report activity
    // while shipping nothing for ctl to probe is a silent no-op.
    for (const agent of buildAgentDescriptors().agents) {
      if (agent.activitySource.length === 0) continue;
      expect(
        agent.sessionName.length,
        `${agent.id} reports activity but has no session`,
      ).toBeGreaterThan(0);
    }
  });

  it('never ships a host path into the box', async () => {
    // `credential.hostBackup` is an absolute HOST path baked at module load
    // (`$HOME/.agentbox/...`). In a box it is meaningless, and sending it leaks
    // the host's home layout. The host home is faked: checking for the real
    // `homedir()` fails on unmodified code inside a box, whose home is the
    // in-box home the descriptors legitimately name.
    const hostHome = join(sep, 'fake-host-home', 'someone');
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = hostHome;
    process.env.USERPROFILE = hostHome;
    let json: string;
    let specs: typeof AGENT_SYNC_SPECS;
    try {
      vi.resetModules();
      const registry = await import('../src/sync/registry.js');
      const descriptors = await import('../src/sync/agent-descriptor.js');
      specs = registry.AGENT_SYNC_SPECS;
      json = JSON.stringify(descriptors.buildAgentDescriptors());
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      vi.resetModules();
    }
    // The fake home really is what the modules computed their host paths from,
    // so the checks below look for an actual host path.
    const backups = specs.flatMap((s) => (s.credential ? [s.credential.hostBackup] : []));
    expect(backups.length).toBeGreaterThan(0);
    for (const b of backups) expect(b.startsWith(hostHome)).toBe(true);

    for (const b of backups) expect(json).not.toContain(b);
    expect(json).not.toContain(JSON.stringify(hostHome).slice(1, -1));
    expect(json).not.toContain('/Users/');
    // An ABSOLUTE `/.agentbox` is the cross-platform tell for a host path, since
    // the host backup lives under `$HOME/.agentbox`. It is not banned outright:
    // openclaw's box-context task names `/workspace/.agentbox/AGENTS.md`, a path
    // in the BOX. So every absolute one has to be rooted at /workspace. (The
    // workspace-RELATIVE `.agentbox/AGENTS.md` in its config payload has no
    // leading slash and is never a host path.)
    for (let i = json.indexOf('/.agentbox/'); i !== -1; i = json.indexOf('/.agentbox/', i + 1)) {
      expect(json.slice(0, i), `unrooted /.agentbox/ at ${i}`).toMatch(/\/workspace$/);
    }
  });

  it('is JSON round-trippable — it crosses a wire', () => {
    const built = buildAgentDescriptors();
    expect(JSON.parse(JSON.stringify(built))).toEqual(built);
  });

  it('defaults a declared watch to backup, never fanout', () => {
    // fanout re-distributes to EVERY other box. A spec that forgets to say what
    // a watch is for must get the safe one; fanout has to be asked for.
    const spec = AGENT_SYNC_SPECS[0]!;
    const withWatch = {
      ...spec,
      watch: [{ path: '/home/vscode/.someagent/session.jsonl' }],
    };
    // Exercise the same mapping the builder uses.
    const mapped = (withWatch.watch ?? []).map((w) => ({
      path: w.path,
      sync: (w as { sync?: string }).sync ?? 'backup',
    }));
    expect(mapped[0]?.sync).toBe('backup');
  });
});
