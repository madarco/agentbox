import { describe, expect, it } from 'vitest';
import {
  mcpRequestFingerprint,
  mcpRequestLibraryAction,
  parseMcpRequestEntry,
  parseMcpRequestWire,
  resolveSkillNames,
  emptyBindings,
  type McpServerDef,
} from '../src/index.js';

const REPO = 'github.com/acme/app';

describe('parseMcpRequestEntry', () => {
  it('keeps ${VAR} as a secret reference named after its key, never a value', () => {
    const r = parseMcpRequestEntry(
      'Docs',
      {
        command: 'npx',
        args: ['-y', 'docs-mcp'],
        env: { DOCS_TOKEN: '${DOCS_TOKEN}', MODE: 'ro' },
      },
      REPO,
    );
    expect(r.ok && r.value).toMatchObject({
      name: 'docs',
      transport: 'stdio',
      placement: 'box',
      env: { DOCS_TOKEN: { secret: 'DOCS_TOKEN' }, MODE: { literal: 'ro' } },
      source: { kind: 'project', repoKey: REPO },
    });
  });

  it('turns a header with a reference into a secret of that header', () => {
    const r = parseMcpRequestEntry(
      'api',
      {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer ${TOKEN}' },
      },
      REPO,
    );
    expect(r.ok && r.value).toMatchObject({
      transport: 'http',
      placement: 'hub',
      headers: { Authorization: { secret: 'Authorization' } },
    });
  });

  it('refuses a credential written into the file', () => {
    const r = parseMcpRequestEntry('leaky', { command: 'npx', env: { API_KEY: 'abc123' } }, REPO);
    expect(r.ok).toBe(false);
  });

  it('refuses ${VAR} where a value would be plain', () => {
    expect(parseMcpRequestEntry('a', { command: 'npx', args: ['--token', '${T}'] }, REPO).ok).toBe(
      false,
    );
    expect(parseMcpRequestEntry('b', { url: 'https://x.example/${PATH}' }, REPO).ok).toBe(false);
  });

  it('places a host path or a localhost url on the PC', () => {
    const a = parseMcpRequestEntry('a', { command: '/Applications/Foo.app/bin/mcp' }, REPO);
    expect(a.ok && a.value.placement).toBe('pc');
    const b = parseMcpRequestEntry('b', { url: 'http://localhost:3000/mcp' }, REPO);
    expect(b.ok && b.value.placement).toBe('pc');
  });

  it("keeps a repo's own script under /workspace in the box", () => {
    const a = parseMcpRequestEntry(
      'a',
      { command: 'node', args: ['/workspace/tools/mcp.mjs'] },
      REPO,
    );
    expect(a.ok && a.value.placement).toBe('box');
    const b = parseMcpRequestEntry('b', { command: 'node', args: ['/home/me/mcp.mjs'] }, REPO);
    expect(b.ok && b.value.placement).toBe('pc');
  });

  it('refuses unknown fields and AgentBox own names', () => {
    expect(parseMcpRequestEntry('a', { command: 'npx', cwd: '/' }, REPO).ok).toBe(false);
    expect(parseMcpRequestEntry('agentbox', { command: 'npx' }, REPO).ok).toBe(false);
  });
});

describe('parseMcpRequestWire', () => {
  it('recomputes placement and keeps only request fields', () => {
    const r = parseMcpRequestWire(
      {
        name: 'x',
        origin: '.mcp.json',
        def: { command: 'npx', placement: 'hub', tools: { allow: ['*'] }, userId: 'u' },
      },
      REPO,
    );
    expect(r.ok).toBe(true);
    if (r.ok && r.value.body.kind === 'define') {
      expect(r.value.body.def.placement).toBe('box');
      expect(r.value.body.def).not.toHaveProperty('tools');
      expect(r.value.body.def).not.toHaveProperty('userId');
      expect(r.value.body.def.source).toEqual({ kind: 'project', repoKey: REPO });
    }
  });

  it('a request without a def is a bind, and the origin must be known', () => {
    const r = parseMcpRequestWire({ name: 'linear', origin: 'agentbox.yaml' }, REPO);
    expect(r.ok && r.value.body).toEqual({ kind: 'bind' });
    expect(parseMcpRequestWire({ name: 'linear', origin: 'elsewhere' }, REPO).ok).toBe(false);
  });

  it('fingerprints ignore the origin and the source', () => {
    const a = parseMcpRequestWire(
      { name: 'x', origin: '.mcp.json', def: { command: 'npx' } },
      REPO,
    );
    const b = parseMcpRequestWire(
      { name: 'x', origin: 'agentbox.yaml', def: { command: 'npx' } },
      'other/key/x',
    );
    expect(a.ok && b.ok && mcpRequestFingerprint(a.value) === mcpRequestFingerprint(b.value)).toBe(
      true,
    );
  });
});

describe('mcpRequestLibraryAction', () => {
  const req = parseMcpRequestWire(
    { name: 'x', origin: '.mcp.json', def: { command: 'npx' } },
    REPO,
  );
  const def = (over: Partial<McpServerDef>): McpServerDef => ({
    name: 'x',
    transport: 'stdio',
    command: 'node',
    placement: 'box',
    source: { kind: 'manual' },
    version: 'v',
    ...over,
  });
  it('stores into a free name, reuses an equal server, refuses another', () => {
    if (!req.ok) throw new Error('parse');
    expect(mcpRequestLibraryAction(REPO, req.value, null).action).toBe('store');
    expect(mcpRequestLibraryAction(REPO, req.value, def({ command: 'npx' })).action).toBe('reuse');
    expect(mcpRequestLibraryAction(REPO, req.value, def({})).action).toBe('refuse');
    expect(
      mcpRequestLibraryAction(REPO, req.value, def({ source: { kind: 'project', repoKey: REPO } }))
        .action,
    ).toBe('store');
    expect(
      mcpRequestLibraryAction(
        REPO,
        req.value,
        def({ source: { kind: 'project', repoKey: 'o/t/h' } }),
      ).action,
    ).toBe('refuse');
  });
});

describe('defaultExcluded', () => {
  it('leaves a project server out unless a binding or the flags bring it in', () => {
    const doc = emptyBindings();
    const ctx = { projectKey: REPO, defaultExcluded: new Set(['docs']) };
    expect(resolveSkillNames(['docs', 'linear'], doc, ctx, undefined)).toEqual(['linear']);
    doc.project[REPO] = { docs: 'include' };
    expect(resolveSkillNames(['docs', 'linear'], doc, ctx, undefined)).toEqual(['docs', 'linear']);
    expect(resolveSkillNames(['docs'], emptyBindings(), ctx, { include: ['docs'] })).toEqual([
      'docs',
    ]);
  });
});
