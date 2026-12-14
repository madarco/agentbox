import { describe, expect, it } from 'vitest';
import { parseCheckpointCreate, parseCloneBox, parseCreateBox } from '../app/(boxes)/lib/input';

describe('parseCreateBox', () => {
  it('takes the owner by user id or by email, never both', () => {
    const byEmail = parseCreateBox({
      projectId: 'abc',
      agent: 'none',
      ownerEmail: 'a@example.com',
    });
    expect(byEmail.ok && byEmail.value.ownerEmail).toBe('a@example.com');
    const byId = parseCreateBox({ projectId: 'abc', agent: 'none', ownerUserId: 'u-a' });
    expect(byId.ok && byId.value.ownerUserId).toBe('u-a');
    expect(
      parseCreateBox({
        projectId: 'abc',
        agent: 'none',
        ownerUserId: 'u-a',
        ownerEmail: 'a@example.com',
      }).ok,
    ).toBe(false);
    expect(parseCreateBox({ projectId: 'abc', agent: 'none', ownerEmail: 'not-an-email' }).ok).toBe(
      false,
    );
  });

  it('accepts a projectId (local file-queue path)', () => {
    const r = parseCreateBox({ projectId: 'abc123', agent: 'none' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.projectId).toBe('abc123');
    expect(r.value.repoUrl).toBeUndefined();
  });

  it('accepts a repoUrl (control-plane clone path) with no projectId', () => {
    const r = parseCreateBox({ repoUrl: 'https://github.com/acme/w.git', agent: 'claude' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.repoUrl).toBe('https://github.com/acme/w.git');
    expect(r.value.projectId).toBeUndefined();
  });

  it('requires one of projectId / repoUrl', () => {
    expect(parseCreateBox({ agent: 'none' }).ok).toBe(false);
  });

  it('rejects sending BOTH projectId and repoUrl (ambiguous fork)', () => {
    const r = parseCreateBox({ projectId: 'p', repoUrl: 'https://x.git', agent: 'none' });
    expect(r.ok).toBe(false);
  });

  it('carries agentArgs, startAgent and foreground', () => {
    const r = parseCreateBox({
      projectId: 'p',
      agent: 'claude',
      agentArgs: ['--dangerously-skip-permissions'],
      startAgent: true,
      foreground: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.agentArgs).toEqual(['--dangerously-skip-permissions']);
    expect(r.value.startAgent).toBe(true);
    expect(r.value.foreground).toBe(true);
  });

  it('threads the create opts (image/snapshot/size/carry/gitPushMode/...) through', () => {
    const r = parseCreateBox({
      projectId: 'p',
      agent: 'none',
      opts: {
        image: 'agentbox/box:dev',
        snapshot: 'ckpt-1',
        size: 'cx33',
        bundleDepth: 50,
        build: true,
        gitPushMode: 'direct',
        envFiles: ['.env', 'secrets.toml'],
        carry: [{ absSrc: '/x' }],
      },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.opts).toMatchObject({
      image: 'agentbox/box:dev',
      snapshot: 'ckpt-1',
      size: 'cx33',
      bundleDepth: 50,
      build: true,
      gitPushMode: 'direct',
      envFiles: ['.env', 'secrets.toml'],
    });
    expect(r.value.opts?.carry).toHaveLength(1);
  });

  it('threads promptAnswers and borrowCredentials through', () => {
    const r = parseCreateBox({
      projectId: 'p',
      agent: 'claude',
      opts: {
        promptAnswers: [{ id: 'carry:abc123', value: 'approve' }],
        borrowCredentials: ['codex'],
      },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.opts?.promptAnswers).toEqual([{ id: 'carry:abc123', value: 'approve' }]);
    // `borrowCredentials` was read by the backend but never parsed here, so the
    // key was dead on the wire.
    expect(r.value.opts?.borrowCredentials).toEqual(['codex']);
  });

  it('threads the three carry decision flags through', () => {
    // `carrySkip` is the one a CLI create needs to say "the human already
    // declined": without it the hub re-asked the `required` carry prompt with no
    // terminal attached and refused the create.
    const r = parseCreateBox({
      projectId: 'p',
      agent: 'none',
      opts: { carryYes: true, carrySkip: false, carryAsk: true },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.opts).toMatchObject({ carryYes: true, carrySkip: false, carryAsk: true });
    expect(parseCreateBox({ projectId: 'p', agent: 'none', opts: { carrySkip: 'yes' } }).ok).toBe(
      false,
    );
  });

  it('rejects a malformed promptAnswers entry', () => {
    const bad = (promptAnswers: unknown) =>
      parseCreateBox({ projectId: 'p', agent: 'none', opts: { promptAnswers } }).ok;
    expect(bad('approve')).toBe(false);
    expect(bad([{ id: 'carry:abc' }])).toBe(false);
    expect(bad([{ value: 'approve' }])).toBe(false);
    expect(bad([{ id: 'carry:abc', value: 5 }])).toBe(false);
  });

  it('rejects a wrong-typed opts field and a bad gitPushMode', () => {
    expect(parseCreateBox({ projectId: 'p', agent: 'none', opts: { image: 5 } }).ok).toBe(false);
    expect(
      parseCreateBox({ projectId: 'p', agent: 'none', opts: { gitPushMode: 'nope' } }).ok,
    ).toBe(false);
    expect(parseCreateBox({ projectId: 'p', agent: 'none', opts: { bundleDepth: 'x' } }).ok).toBe(
      false,
    );
  });

  it('rejects an unknown agent', () => {
    expect(parseCreateBox({ projectId: 'p', agent: 'gpt' }).ok).toBe(false);
  });

  // GET /api/v1/agents offers whatever the registry knows, plugin agents
  // included, so the create path has to accept the same set — otherwise the API
  // advertises a choice it then refuses. The route supplies the live ids; the
  // default keeps the compiled-in behaviour for callers that can't reach the
  // registry (the hosted plane).
  it('accepts an agent outside the built-ins when the caller allows it', () => {
    expect(parseCreateBox({ projectId: 'p', agent: 'acme-agent' }).ok).toBe(false);
    const r = parseCreateBox({ projectId: 'p', agent: 'acme-agent' }, ['acme-agent', 'none']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.agent).toBe('acme-agent');
  });

  it('rejects a built-in that the caller left out of the accept-list', () => {
    expect(parseCreateBox({ projectId: 'p', agent: 'claude' }, ['pi', 'none']).ok).toBe(false);
  });
});

describe('parseCheckpointCreate', () => {
  it('accepts an empty/absent body (auto-named, layered, not-default)', () => {
    expect(parseCheckpointCreate(undefined)).toEqual({ ok: true, value: {} });
    expect(parseCheckpointCreate({})).toEqual({ ok: true, value: {} });
  });

  it('threads the capture options through', () => {
    const r = parseCheckpointCreate({
      name: 'warm',
      merged: true,
      setDefault: true,
      replace: false,
    });
    expect(r).toEqual({
      ok: true,
      value: { name: 'warm', merged: true, setDefault: true, replace: false },
    });
  });

  it('rejects wrong-typed fields', () => {
    expect(parseCheckpointCreate({ name: 5 }).ok).toBe(false);
    expect(parseCheckpointCreate({ merged: 'yes' }).ok).toBe(false);
    expect(parseCheckpointCreate('nope').ok).toBe(false);
  });
});

describe('parseCloneBox', () => {
  it('accepts an empty body — every field is optional', () => {
    const r = parseCloneBox({});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({});
  });

  it('REJECTS a relative --into: cwd is client state and does not travel over an API', () => {
    // The regression: a relative path used to be `path.resolve`d inside the hub
    // process, so the clone landed under whatever directory the long-lived
    // daemon was started in — wrong for a local hub, meaningless for a remote one.
    for (const rel of ['./svc-hz', '../svc', 'svc-hz', 'a/b/c']) {
      const r = parseCloneBox({ into: rel });
      expect(r.ok, `${rel} must be refused`).toBe(false);
      if (r.ok) continue;
      expect(r.message).toMatch(/absolute/);
      expect(r.message).toContain(rel);
    }
  });

  it('accepts an absolute into, POSIX or Windows — the hub may be a different OS', () => {
    for (const abs of ['/home/vscode/clones/x', 'C:\\Users\\me\\x', '\\\\server\\share\\x']) {
      const r = parseCloneBox({ into: abs });
      expect(r.ok, `${abs} must be accepted`).toBe(true);
      if (!r.ok) continue;
      expect(r.value.into).toBe(abs);
    }
  });

  it('keeps persistent TRI-STATE — absent inherits the source box, false does not', () => {
    expect((parseCloneBox({}) as { value: { persistent?: boolean } }).value.persistent).toBe(
      undefined,
    );
    const off = parseCloneBox({ persistent: false });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.value.persistent).toBe(false);
    const on = parseCloneBox({ persistent: true });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.value.persistent).toBe(true);
  });

  it('rejects wrong-typed fields rather than coercing them', () => {
    expect(parseCloneBox({ name: 7 }).ok).toBe(false);
    expect(parseCloneBox({ persistent: 'yes' }).ok).toBe(false);
    expect(parseCloneBox({ all: 1 }).ok).toBe(false);
    expect(parseCloneBox('nope').ok).toBe(false);
  });
});

describe('managerId on creates', () => {
  it('rides a box create', () => {
    expect(
      parseCreateBox({ projectId: 'p', agent: 'none', managerId: '0123456789abcdef' }),
    ).toMatchObject({ ok: true, value: { managerId: '0123456789abcdef' } });
    expect(parseCreateBox({ projectId: 'p', agent: 'none', managerId: 'x' }).ok).toBe(false);
  });
});

describe('parseCreateBox providerOptions', () => {
  const body = (providerOptions: unknown) => ({
    projectId: 'abc123',
    agent: 'none' as const,
    opts: { providerOptions },
  });

  it('accepts the knobs a submitting machine resolves', () => {
    const r = parseCreateBox(body({ size: 'cx33', timeoutMs: 120_000, portless: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.opts?.providerOptions).toEqual({
      size: 'cx33',
      timeoutMs: 120_000,
      portless: true,
    });
  });

  it('refuses the two keys the hub owns', () => {
    // extraInboundCidrs opens a firewall; remoteHost names an engine this hub
    // owns. Neither is a client's to set, so this is a refusal, not a filter.
    const cidr = parseCreateBox(body({ extraInboundCidrs: '0.0.0.0/0' }));
    expect(cidr.ok).toBe(false);
    if (cidr.ok) return;
    expect(cidr.message).toContain('set by the hub');
    expect(parseCreateBox(body({ remoteHost: 'buildbox' })).ok).toBe(false);
  });

  it('refuses a key it does not know rather than passing it to a provider', () => {
    const r = parseCreateBox(body({ somethingElse: 'x' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('not a known provider option');
  });
});

describe('parseCreateBox repoKey', () => {
  it('accepts a repo key beside repoUrl and refuses a malformed one', () => {
    const ok = parseCreateBox({
      repoUrl: 'git@gh-work:acme/web.git',
      repoKey: 'github.com/acme/web',
      agent: 'claude',
      provider: 'e2b',
    });
    expect(ok.ok && ok.value.repoKey).toBe('github.com/acme/web');
    const bad = parseCreateBox({
      repoUrl: 'git@gh-work:acme/web.git',
      repoKey: 'git@gh-work:acme/web.git',
      agent: 'claude',
      provider: 'e2b',
    });
    expect(bad.ok).toBe(false);
  });
});

describe('parseCreateBox repoUrlAsWritten', () => {
  const base = { repoUrl: 'git@github.com:acme/web.git', agent: 'claude', provider: 'e2b' };
  it('accepts the alias form beside an expanded repoUrl', () => {
    const r = parseCreateBox({ ...base, repoUrlAsWritten: 'git@github-second:acme/web.git' });
    expect(r.ok && r.value.repoUrlAsWritten).toBe('git@github-second:acme/web.git');
  });
  it('refuses a non-string or oversized one, and drops it on a projectId create', () => {
    expect(parseCreateBox({ ...base, repoUrlAsWritten: 7 }).ok).toBe(false);
    expect(parseCreateBox({ ...base, repoUrlAsWritten: 'x'.repeat(1025) }).ok).toBe(false);
    const p = parseCreateBox({
      projectId: 'p1',
      agent: 'claude',
      repoUrlAsWritten: 'git@github-second:acme/web.git',
    });
    expect(p.ok && p.value.repoUrlAsWritten).toBeUndefined();
  });
});

describe('parseCreateBox projectSubdir + opts.snapshotSource (hub-checkpoints-plan)', () => {
  const base = { repoUrl: 'https://github.com/acme/widgets', agent: 'claude' };
  it('takes a clean folder with a repoUrl, drops the repo root, refuses a traversal', () => {
    const r = parseCreateBox({ ...base, projectSubdir: 'packages/api/' });
    expect(r.ok && r.value.projectSubdir).toBe('packages/api');
    const root = parseCreateBox({ ...base, projectSubdir: '' });
    expect(root.ok && root.value.projectSubdir).toBeUndefined();
    expect(parseCreateBox({ ...base, projectSubdir: '../etc' }).ok).toBe(false);
    expect(parseCreateBox({ ...base, projectSubdir: '/abs' }).ok).toBe(false);
    expect(parseCreateBox({ ...base, projectSubdir: 3 }).ok).toBe(false);
  });
  it('takes flag | default and nothing else', () => {
    const r = parseCreateBox({ ...base, opts: { snapshot: 'w', snapshotSource: 'flag' } });
    expect(r.ok && r.value.opts?.snapshotSource).toBe('flag');
    expect(parseCreateBox({ ...base, opts: { snapshotSource: 'maybe' } }).ok).toBe(false);
    expect(parseCreateBox({ ...base, opts: { snapshot: '../x/warm' } }).ok).toBe(false);
  });
});

describe('parseCreateBox requester', () => {
  const base = { repoUrl: 'https://github.com/acme/web', agent: 'claude', provider: 'hetzner' };
  it('accepts the requesting PC with a repoUrl create', () => {
    const r = parseCreateBox({
      ...base,
      requester: {
        machineId: '0b9d6c3e-5f0a-4c1e-9d2b-7a8e6f4c3b21',
        label: 'laptop',
        folder: '/Users/a/web',
      },
    });
    expect(r.ok && r.value.requester).toEqual({
      machineId: '0b9d6c3e-5f0a-4c1e-9d2b-7a8e6f4c3b21',
      label: 'laptop',
      folder: '/Users/a/web',
    });
  });
  it('refuses a malformed requester', () => {
    expect(parseCreateBox({ ...base, requester: { machineId: 'laptop' } }).ok).toBe(false);
    expect(
      parseCreateBox({
        ...base,
        requester: { machineId: '0b9d6c3e-5f0a-4c1e-9d2b-7a8e6f4c3b21', folder: 'rel' },
      }).ok,
    ).toBe(false);
  });
});
