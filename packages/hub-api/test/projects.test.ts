// The projects contract's input checks, ported from the hand-written
// validators' tests (apps/hub/test/validate.test.ts) when the routes moved
// onto the contract. The wire answers of every route are pinned separately by
// apps/hub/test/projects-routes-golden.test.ts.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { projectsContract } from '../src/projects.js';

type Result = { ok: true; value: unknown } | { ok: false; message: string };

function parse(procedure: { '~orpc': { inputSchema?: unknown } }, raw: unknown): Result {
  const schema = procedure['~orpc'].inputSchema as z.ZodType;
  const res = schema.safeParse(raw);
  return res.success
    ? { ok: true, value: res.data }
    : { ok: false, message: res.error.issues[0]?.message ?? '' };
}

const c = projectsContract;
const project = (raw: unknown) => parse(c.add, raw);
const report = (raw: unknown) => parse(c.checkouts.report, raw);
const filter = (raw: unknown) => parse(c.checkouts.list, raw);
const list = (raw: unknown) => parse(c.checkpoints.list, raw);
const remove = (query: unknown) => parse(c.checkpoints.remove, { query });
const setDefault = (raw: unknown) => parse(c.checkpoints.setDefault, raw);

describe('POST /projects body', () => {
  it('accepts { path } as a register request', () => {
    expect(project({ path: '/Users/me/app' })).toEqual({
      ok: true,
      value: { path: '/Users/me/app' },
    });
  });

  it('accepts { parent, name } as a create request, git defaulting to false', () => {
    expect(project({ parent: '/Users/me', name: 'my-bot' })).toEqual({
      ok: true,
      value: { parent: '/Users/me', name: 'my-bot', git: false },
    });
  });

  it('carries git: true', () => {
    const r = project({ parent: '/Users/me', name: 'app', git: true });
    expect(r.ok && (r.value as { git: boolean }).git).toBe(true);
  });

  it('rejects BOTH path and parent/name (ambiguous)', () => {
    expect(project({ path: '/a', parent: '/b', name: 'c' }).ok).toBe(false);
    expect(project({ path: '/a', git: true }).ok).toBe(false);
  });

  it('rejects neither, and reads an absent body as {}', () => {
    expect(project({}).ok).toBe(false);
    expect(project({ path: '' }).ok).toBe(false);
    expect(project(undefined)).toEqual({
      ok: false,
      message: 'path (register a folder) or parent + name (create one) is required',
    });
  });

  it('rejects a create with no parent', () => {
    expect(project({ name: 'x' }).ok).toBe(false);
  });

  it('rejects names that are not a single plain folder name', () => {
    for (const name of ['', '.', '..', '.hidden', 'a/b', 'a\\b', ' x', 'a'.repeat(101)]) {
      expect(project({ parent: '/p', name }).ok, JSON.stringify(name)).toBe(false);
    }
    for (const name of ['a', 'my-bot', 'v1.2_rc', 'A'.repeat(100)]) {
      expect(project({ parent: '/p', name }).ok, name).toBe(true);
    }
  });

  it('rejects a non-boolean git', () => {
    expect(project({ parent: '/p', name: 'x', git: 'yes' })).toEqual({
      ok: false,
      message: 'git must be a boolean',
    });
  });
});

describe('PUT /checkouts body', () => {
  const machineId = '0b9d6c3e-5f0a-4c1e-9d2b-7a8e6f4c3b21';

  it('accepts a report keyed by machine id', () => {
    expect(
      report({
        machineId,
        label: 'pc-a',
        entries: [{ repoKey: 'github.com/acme/web', folder: '/Users/a/web', head: 'main' }],
        removed: [{ repoKey: 'local:x:/srv/old', folder: '/srv/old' }],
      }),
    ).toEqual({
      ok: true,
      value: {
        machineId,
        label: 'pc-a',
        entries: [{ repoKey: 'github.com/acme/web', folder: '/Users/a/web', head: 'main' }],
        removed: [{ repoKey: 'local:x:/srv/old', folder: '/srv/old' }],
      },
    });
  });

  it('refuses a report with no machine id: a hostname vouches for nothing', () => {
    const r = report({ label: 'pc-a', entries: [] });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/machineId/);
    expect(report({ machineId: 'pc-a', label: 'pc-a', entries: [] }).ok).toBe(false);
  });

  it('refuses a raw URL as a key and a relative folder', () => {
    expect(
      report({
        machineId,
        label: 'a',
        entries: [{ repoKey: 'https://github.com/acme/web', folder: '/x' }],
      }).ok,
    ).toBe(false);
    expect(
      report({ machineId, label: 'a', entries: [{ repoKey: 'github.com/acme/web', folder: 'x' }] })
        .ok,
    ).toBe(false);
  });
});

describe('GET /checkouts query', () => {
  it('passes repoKey and machineId through, and refuses junk', () => {
    expect(filter({ repoKey: 'github.com/acme/web' }).ok).toBe(true);
    expect(filter({ machineId: 'nope' }).ok).toBe(false);
    expect(filter({})).toEqual({ ok: true, value: {} });
  });
});

describe('checkpoint queries (hub-checkpoints-plan)', () => {
  it('wants exactly one of project, repo or segment', () => {
    expect(list({ project: '/a' }).ok).toBe(true);
    expect(list({ repo: 'https://github.com/acme/widgets', subdir: 'api' })).toEqual({
      ok: true,
      value: { repo: 'https://github.com/acme/widgets', subdir: 'api' },
    });
    expect(list({ project: '/a', repo: 'x' }).ok).toBe(false);
    expect(list({ segment: '0123456789abcdef-widgets' }).ok).toBe(false);
    expect(remove({ segment: '0123456789abcdef-widgets', ref: 'a' }).ok).toBe(true);
    expect(remove({ segment: '../x', ref: 'a' }).ok).toBe(false);
    expect(list({ project: '/a', subdir: 'x' }).ok).toBe(false);
  });

  it("lists a multi-repo project's checkpoints by its id, alone", () => {
    expect(list({ projectId: 'mr-00000000000000aa' })).toEqual({
      ok: true,
      value: { projectId: 'mr-00000000000000aa' },
    });
    expect(list({ projectId: 'mr-00000000000000aa', project: '/a' }).ok).toBe(false);
    expect(list({ projectId: 'github.com/acme/api' }).ok).toBe(false);
  });

  it('lets global=1 win over any scope', () => {
    expect(list({ global: '1', project: 'x', repo: 'y' })).toEqual({
      ok: true,
      value: { global: '1' },
    });
  });

  it('refuses a ref that is not a store name', () => {
    expect(remove({ project: '/a', ref: 'warm-1' }).ok).toBe(true);
    for (const bad of ['', '..', 'a/b', 'a\\b', undefined]) {
      expect(remove({ project: '/a', ref: bad }).ok).toBe(false);
    }
  });

  it('parses the default body, null clearing it', () => {
    expect(
      setDefault({ repo: 'git@github.com:acme/widgets.git', provider: 'daytona', ref: null }),
    ).toEqual({
      ok: true,
      value: { repo: 'git@github.com:acme/widgets.git', provider: 'daytona', ref: null },
    });
    expect(setDefault({ repo: 'x', provider: 'docker', ref: 'a' }).ok).toBe(false);
    expect(setDefault({ repo: 'x', provider: 'daytona' }).ok).toBe(false);
    expect(setDefault({ repo: 'x', provider: 'daytona', ref: '../a' }).ok).toBe(false);
  });
});
