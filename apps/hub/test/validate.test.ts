import { describe, expect, it } from 'vitest';
import {
  parseCheckoutFilter,
  parseCheckoutReport,
  parseCheckpointCreate,
  parseCloneBox,
  parseCheckpointDefault,
  parseCheckpointRef,
  parseCheckpointScopeQuery,
  parseCreateBox,
  parseHostUpsert,
  parseProject,
  parsePrune,
  parseSizeCheck,
} from '../app/(dashboard)/api/v1/lib/validate';

describe('parseProject', () => {
  it('accepts { path } as a register request', () => {
    const r = parseProject({ path: '/Users/me/app' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ kind: 'register', path: '/Users/me/app' });
  });

  it('accepts { parent, name } as a create request, git defaulting to false', () => {
    const r = parseProject({ parent: '/Users/me', name: 'my-bot' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ kind: 'create', parent: '/Users/me', name: 'my-bot', git: false });
  });

  it('carries git: true', () => {
    const r = parseProject({ parent: '/Users/me', name: 'app', git: true });
    expect(r.ok && r.value.kind === 'create' && r.value.git).toBe(true);
  });

  it('rejects BOTH path and parent/name (ambiguous)', () => {
    expect(parseProject({ path: '/a', parent: '/b', name: 'c' }).ok).toBe(false);
    expect(parseProject({ path: '/a', git: true }).ok).toBe(false);
  });

  it('rejects neither', () => {
    expect(parseProject({}).ok).toBe(false);
    expect(parseProject({ path: '' }).ok).toBe(false);
  });

  it('rejects a create with no parent', () => {
    expect(parseProject({ name: 'x' }).ok).toBe(false);
  });

  it('rejects names that are not a single plain folder name', () => {
    for (const name of ['', '.', '..', '.hidden', 'a/b', 'a\\b', ' x', 'a'.repeat(101)]) {
      expect(parseProject({ parent: '/p', name }).ok, JSON.stringify(name)).toBe(false);
    }
    for (const name of ['a', 'my-bot', 'v1.2_rc', 'A'.repeat(100)]) {
      expect(parseProject({ parent: '/p', name }).ok, name).toBe(true);
    }
  });

  it('rejects a non-boolean git', () => {
    expect(parseProject({ parent: '/p', name: 'x', git: 'yes' }).ok).toBe(false);
  });
});

describe('parseCreateBox', () => {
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

describe('parsePrune', () => {
  it('accepts an empty body (general prune, defaults)', () => {
    expect(parsePrune(undefined)).toEqual({ ok: true, value: {} });
    expect(parsePrune({})).toEqual({ ok: true, value: {} });
  });

  it('carries all / dryRun / provider', () => {
    expect(parsePrune({ all: true, dryRun: true, provider: 'e2b' })).toEqual({
      ok: true,
      value: { all: true, dryRun: true, provider: 'e2b' },
    });
  });

  it('rejects wrong-typed fields', () => {
    expect(parsePrune({ all: 'yes' }).ok).toBe(false);
    expect(parsePrune({ provider: 3 }).ok).toBe(false);
  });
});

describe('parseHostUpsert', () => {
  it('accepts a plain alias + ssh string (a host registered on this machine)', () => {
    const r = parseHostUpsert({ alias: 'buildbox', ssh: 'dev@10.0.0.9:2222' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ alias: 'buildbox', ssh: 'dev@10.0.0.9:2222', default: undefined });
  });

  it('carries the sharer’s ssh -G expansion', () => {
    const r = parseHostUpsert({
      alias: 'engine',
      ssh: 'buildbox',
      connection: { host: '10.0.0.9', user: 'dev', port: 2222 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.connection).toEqual({ host: '10.0.0.9', user: 'dev', port: 2222 });
  });

  it('rejects a connection.host that is itself an alias-shaped string', () => {
    for (const host of ['dev@10.0.0.9', 'a b', 'x/y']) {
      const r = parseHostUpsert({ alias: 'engine', ssh: 'x', connection: { host } });
      expect(r.ok).toBe(false);
    }
  });

  // The key is useless without somewhere to point it: `ssh` may be an alias only
  // the sending machine can resolve, so a key alone would authenticate nothing.
  it('refuses an identity with no connection', () => {
    const r = parseHostUpsert({
      alias: 'engine',
      ssh: 'buildbox',
      identity: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toMatch(/requires connection/);
  });

  it('refuses something that is not a private key, and one that is absurdly large', () => {
    const conn = { host: '10.0.0.9' };
    expect(
      parseHostUpsert({ alias: 'e', ssh: 'x', connection: conn, identity: 'hunter2' }).ok,
    ).toBe(false);
    expect(
      parseHostUpsert({
        alias: 'e',
        ssh: 'x',
        connection: conn,
        identity: `-----BEGIN OPENSSH PRIVATE KEY-----${'A'.repeat(20000)}`,
      }).ok,
    ).toBe(false);
  });

  it('accepts a well-formed share', () => {
    const r = parseHostUpsert({
      alias: 'engine',
      ssh: 'buildbox',
      connection: { host: '10.0.0.9', user: 'dev' },
      identity: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.identity).toContain('PRIVATE KEY');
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

describe('parseCheckoutReport', () => {
  const machineId = '0b9d6c3e-5f0a-4c1e-9d2b-7a8e6f4c3b21';

  it('accepts a report keyed by machine id', () => {
    const r = parseCheckoutReport({
      machineId,
      label: 'pc-a',
      entries: [{ repoKey: 'github.com/acme/web', folder: '/Users/a/web', head: 'main' }],
      removed: [{ repoKey: 'local:x:/srv/old', folder: '/srv/old' }],
    });
    expect(r.ok && r.value).toEqual({
      machineId,
      label: 'pc-a',
      entries: [{ repoKey: 'github.com/acme/web', folder: '/Users/a/web', head: 'main' }],
      removed: [{ repoKey: 'local:x:/srv/old', folder: '/srv/old' }],
    });
  });

  it('refuses a report with no machine id: a hostname vouches for nothing', () => {
    const r = parseCheckoutReport({ label: 'pc-a', entries: [] });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/machineId/);
    expect(parseCheckoutReport({ machineId: 'pc-a', label: 'pc-a', entries: [] }).ok).toBe(false);
  });

  it('refuses a raw URL as a key and a relative folder', () => {
    expect(
      parseCheckoutReport({
        machineId,
        label: 'a',
        entries: [{ repoKey: 'https://github.com/acme/web', folder: '/x' }],
      }).ok,
    ).toBe(false);
    expect(
      parseCheckoutReport({
        machineId,
        label: 'a',
        entries: [{ repoKey: 'github.com/acme/web', folder: 'x' }],
      }).ok,
    ).toBe(false);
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

describe('checkpoint queries (hub-checkpoints-plan)', () => {
  const q = (s: string) => new URLSearchParams(s);
  it('wants exactly one of project, repo or segment', () => {
    expect(parseCheckpointScopeQuery(q('project=/a'), { allowSegment: false }).ok).toBe(true);
    expect(
      parseCheckpointScopeQuery(q('repo=https://github.com/acme/widgets&subdir=api'), {
        allowSegment: false,
      }),
    ).toEqual({ ok: true, value: { repo: 'https://github.com/acme/widgets', subdir: 'api' } });
    expect(parseCheckpointScopeQuery(q('project=/a&repo=x'), { allowSegment: false }).ok).toBe(
      false,
    );
    expect(
      parseCheckpointScopeQuery(q('segment=0123456789abcdef-widgets'), { allowSegment: false }).ok,
    ).toBe(false);
    expect(
      parseCheckpointScopeQuery(q('segment=0123456789abcdef-widgets'), { allowSegment: true }).ok,
    ).toBe(true);
    expect(parseCheckpointScopeQuery(q('segment=../x'), { allowSegment: true }).ok).toBe(false);
    expect(parseCheckpointScopeQuery(q('project=/a&subdir=x'), { allowSegment: false }).ok).toBe(
      false,
    );
  });
  it('refuses a ref that is not a store name', () => {
    expect(parseCheckpointRef('warm-1').ok).toBe(true);
    for (const bad of ['', '..', 'a/b', 'a\\b', null])
      expect(parseCheckpointRef(bad).ok).toBe(false);
  });
  it('parses the default body, null clearing it', () => {
    expect(
      parseCheckpointDefault({
        repo: 'git@github.com:acme/widgets.git',
        provider: 'daytona',
        ref: null,
      }),
    ).toEqual({
      ok: true,
      value: { repo: 'git@github.com:acme/widgets.git', provider: 'daytona', ref: null },
    });
    expect(parseCheckpointDefault({ repo: 'x', provider: 'docker', ref: 'a' }).ok).toBe(false);
    expect(parseCheckpointDefault({ repo: 'x', provider: 'daytona' }).ok).toBe(false);
    expect(parseCheckpointDefault({ repo: 'x', provider: 'daytona', ref: '../a' }).ok).toBe(false);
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

describe('parseCheckoutFilter', () => {
  it('passes repoKey and machineId through, and refuses junk', () => {
    expect(parseCheckoutFilter(new URLSearchParams('repoKey=github.com/acme/web')).ok).toBe(true);
    expect(parseCheckoutFilter(new URLSearchParams('machineId=nope')).ok).toBe(false);
    expect(parseCheckoutFilter(new URLSearchParams('')).ok && true).toBe(true);
  });
});

describe('parseSizeCheck', () => {
  it('takes a size alone, as before', () => {
    expect(parseSizeCheck({ size: 'cx33' })).toEqual({ ok: true, value: { size: 'cx33' } });
  });

  it('takes a location alone: the default size is the question', () => {
    expect(parseSizeCheck({ location: ' ash ' })).toEqual({
      ok: true,
      value: { size: '', location: 'ash' },
    });
  });

  it('takes both', () => {
    expect(parseSizeCheck({ size: 'cx23', location: 'hel1' })).toEqual({
      ok: true,
      value: { size: 'cx23', location: 'hel1' },
    });
  });

  it('refuses neither, and a non-string location', () => {
    expect(parseSizeCheck({}).ok).toBe(false);
    expect(parseSizeCheck({ location: '  ' }).ok).toBe(false);
    expect(parseSizeCheck({ size: 'cx23', location: 3 }).ok).toBe(false);
  });
});
