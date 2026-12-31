// The system contract's input schemas: what the hand-written guards
// (parseHostUpsert, parseSizeCheck, parsePrune, parseProviderPrepare) accepted
// and refused, and the messages they refused with.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  hostAddSchema,
  pruneBodySchema,
  prepareBodySchema,
  sizeCheckBodySchema,
} from '../src/system.js';

function firstIssue(schema: z.ZodType, value: unknown): string | null {
  const r = schema.safeParse(value);
  return r.success ? null : (r.error.issues[0]?.message ?? '');
}

describe('POST /prune body', () => {
  it('accepts an absent, null or empty body (general prune, defaults)', () => {
    for (const body of [undefined, null, {}]) expect(firstIssue(pruneBodySchema, body)).toBeNull();
  });

  it('carries all / dryRun / provider', () => {
    expect(pruneBodySchema.parse({ all: true, dryRun: true, provider: 'e2b' })).toEqual({
      all: true,
      dryRun: true,
      provider: 'e2b',
    });
  });

  it('refuses wrong-typed fields and a non-object', () => {
    expect(firstIssue(pruneBodySchema, { all: 'yes' })).toBe('all must be a boolean');
    expect(firstIssue(pruneBodySchema, { provider: 3 })).toBe('provider must be a string');
    expect(firstIssue(pruneBodySchema, [])).toBe('body must be a JSON object');
  });
});

describe('POST /hosts body', () => {
  it('accepts a plain alias + ssh string (a host registered on this machine)', () => {
    expect(hostAddSchema.parse({ alias: 'buildbox', ssh: 'dev@10.0.0.9:2222' })).toEqual({
      alias: 'buildbox',
      ssh: 'dev@10.0.0.9:2222',
    });
  });

  it('carries the sharer’s ssh -G expansion', () => {
    const v = hostAddSchema.parse({
      alias: 'engine',
      ssh: 'buildbox',
      connection: { host: '10.0.0.9', user: 'dev', port: 2222 },
    });
    expect(v.connection).toEqual({ host: '10.0.0.9', user: 'dev', port: 2222 });
  });

  it('rejects a connection.host that is itself an alias-shaped string', () => {
    for (const host of ['dev@10.0.0.9', 'a b', 'x/y']) {
      expect(firstIssue(hostAddSchema, { alias: 'engine', ssh: 'x', connection: { host } })).toBe(
        'connection.host must be a hostname or IP',
      );
    }
  });

  // The key is useless without somewhere to point it: `ssh` may be an alias only
  // the sending machine can resolve, so a key alone would authenticate nothing.
  it('refuses an identity with no connection', () => {
    expect(
      firstIssue(hostAddSchema, {
        alias: 'engine',
        ssh: 'buildbox',
        identity: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----',
      }),
    ).toMatch(/requires connection/);
  });

  it('refuses something that is not a private key, and one that is absurdly large', () => {
    const conn = { host: '10.0.0.9' };
    expect(
      firstIssue(hostAddSchema, { alias: 'e', ssh: 'x', connection: conn, identity: 'hunter2' }),
    ).toBe('identity must be a PEM-encoded private key');
    expect(
      firstIssue(hostAddSchema, {
        alias: 'e',
        ssh: 'x',
        connection: conn,
        identity: `-----BEGIN OPENSSH PRIVATE KEY-----${'A'.repeat(20000)}`,
      }),
    ).toBe('identity is too large to be a private key');
  });

  it('accepts a well-formed share', () => {
    const v = hostAddSchema.parse({
      alias: 'engine',
      ssh: 'buildbox',
      connection: { host: '10.0.0.9', user: 'dev' },
      identity: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    });
    expect(v.identity).toContain('PRIVATE KEY');
  });

  it('tells an absent body from a non-object one', () => {
    expect(firstIssue(hostAddSchema, undefined)).toBe('body must be valid JSON');
    expect(firstIssue(hostAddSchema, null)).toBe('body must be a JSON object');
  });
});

describe('POST /providers/{id}/size-check body', () => {
  it('takes a size alone, a location alone, or both', () => {
    expect(firstIssue(sizeCheckBodySchema, { size: 'cx33' })).toBeNull();
    expect(firstIssue(sizeCheckBodySchema, { location: ' ash ' })).toBeNull();
    expect(firstIssue(sizeCheckBodySchema, { size: 'cx23', location: 'hel1' })).toBeNull();
  });

  it('refuses neither, and a non-string location', () => {
    expect(firstIssue(sizeCheckBodySchema, {})).toBe('size or location is required');
    expect(firstIssue(sizeCheckBodySchema, { location: '  ' })).toBe(
      'size or location is required',
    );
    expect(firstIssue(sizeCheckBodySchema, { size: 'cx23', location: 3 })).toBe(
      'location must be a string',
    );
  });
});

describe('POST /providers/{id}/prepare body — agents', () => {
  it('accepts a valid agent set, an absent list and an empty one', () => {
    for (const body of [{ agents: ['claude', 'codex'] }, {}, { agents: [] }, undefined, null]) {
      expect(firstIssue(prepareBodySchema, body)).toBeNull();
    }
  });

  it('rejects an unknown agent rather than baking a base that lacks it', () => {
    expect(firstIssue(prepareBodySchema, { agents: ['claude', 'gpt5'] })).toBe(
      'agents must each be one of claude, codex, opencode, pi, antigravity',
    );
  });

  it("rejects the create-time 'none' sentinel — an agentless base is an empty list", () => {
    expect(firstIssue(prepareBodySchema, { agents: ['none'] })).not.toBeNull();
  });

  it('rejects a non-array', () => {
    expect(firstIssue(prepareBodySchema, { agents: 'claude' })).toBe(
      'agents must be an array of strings',
    );
  });
});
