import { describe, expect, it } from 'vitest';
import { mcpPlainSecretProblem, namesASecret } from '../src/index.js';

type Def = Parameters<typeof mcpPlainSecretProblem>[0];

/** Real configs that must pass: none of these carries a credential. */
const PASS: [string, Def][] = [
  [
    "GitHub's official server (a bare env var name is not a value)",
    {
      command: 'docker',
      args: [
        'run',
        '-i',
        '--rm',
        '-e',
        'GITHUB_PERSONAL_ACCESS_TOKEN',
        'ghcr.io/github/github-mcp-server',
      ],
    },
  ],
  ['AWS documentation', { command: 'uvx', args: ['awslabs.aws-documentation-mcp-server@latest'] }],
  [
    'Supabase project ref',
    {
      command: 'npx',
      args: ['-y', '@supabase/mcp-server-supabase@latest', '--project-ref=abcdefghijklmnopqrst'],
    },
  ],
  [
    'a UUID in a url path',
    { url: 'https://mcp.example.com/v1/3f2b6c1e-8a4d-4f0e-9b7a-2c5d1e9f0a3b/sse' },
  ],
  ['--no-auth', { command: 'mcp-fs', args: ['--no-auth', '/data'] }],
  ['--keyword', { command: 'srv', args: ['--keyword', 'x'] }],
  ['--session-timeout', { command: 'srv', args: ['--session-timeout', '30'] }],
  [
    'a ${VAR} after a secret flag (refused elsewhere, not a value here)',
    { command: 'srv', args: ['--token=${TOKEN}'] },
  ],
  [
    'env names a secret by reference',
    { command: 'npx', env: { GITHUB_TOKEN: { secret: 'GITHUB_TOKEN' } } },
  ],
  ['a plain non-secret env value', { command: 'npx', env: { LOG_LEVEL: { literal: 'debug' } } }],
  [
    'filesystem server',
    { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'] },
  ],
];

/** Real ways a credential ends up in a plain field: all refused. */
const REFUSE: [string, Def][] = [
  ['--token=abc123', { command: 'srv', args: ['--token=abc123'] }],
  ['--api-key=...', { command: 'srv', args: ['--api-key=abcd'] }],
  ['--token abc', { command: 'srv', args: ['--token', 'abc'] }],
  ['--github-token value', { command: 'srv', args: ['--github-token', 'x1'] }],
  [
    'an Authorization header in args',
    {
      command: 'npx',
      args: ['mcp-remote', 'https://x', '--header', 'Authorization: Bearer tok123'],
    },
  ],
  ['Bearer in args', { command: 'npx', args: ['--header', 'X: Bearer tok123'] }],
  ['a GitHub token anywhere', { command: 'srv', args: ['cfg=ghp_abcdefghijklmnopqrstuvwxyz'] }],
  ['github_pat_', { command: 'srv', args: ['github_pat_11ABCDEFG0123456789_abcdefghij'] }],
  ['sk-', { command: 'srv', args: ['--model-key', 'sk-proj-abcdefghijklmnopqrst'] }],
  ['xox', { command: 'srv', args: ['xoxb-1234567890-abcdefghij'] }],
  ['glpat-', { command: 'srv', args: ['glpat-abcdefghijklmnopqrst'] }],
  ['docker -e API_KEY=short1', { command: 'docker', args: ['run', '-e', 'API_KEY=short1', 'img'] }],
  [
    'a postgres password',
    {
      command: 'npx',
      args: ['@modelcontextprotocol/server-postgres', 'postgresql://u:pass@db:5432/x'],
    },
  ],
  [
    'a mongodb+srv password',
    { command: 'npx', args: ['mongo-mcp', 'mongodb+srv://u:p@cluster.example/db'] },
  ],
  ['a url query token', { url: 'https://x.example/mcp?apiKey=zzz' }],
  ['?key= in a url', { url: 'https://x.example/mcp?key=abc' }],
  ['xghp_ (no separator before the prefix)', { command: 'srv', args: [`xghp_${'a'.repeat(36)}`] }],
  [
    '-H "X-Api-Key: abc"',
    { command: 'npx', args: ['mcp-remote', 'https://x', '-H', 'X-Api-Key: abc'] },
  ],
  ['a url password', { url: 'https://u:pw@x.example/mcp' }],
  ['a plain env token', { command: 'npx', env: { T: { literal: 'ghp_abcdefghijklmnopqrstuv' } } }],
  [
    'a plain env value under a secret name',
    { command: 'npx', env: { API_KEY: { literal: 'short' } } },
  ],
  [
    'a plain Authorization header',
    { url: 'https://x.example/mcp', headers: { Authorization: { literal: 'x' } } },
  ],
];

describe('the plain-field credential rules', () => {
  it.each(PASS)('passes: %s', (_label, def) => {
    expect(mcpPlainSecretProblem(def)).toBeNull();
  });
  it.each(REFUSE)('refuses: %s', (_label, def) => {
    expect(mcpPlainSecretProblem(def)).not.toBeNull();
  });
  it('matches secret names by whole word', () => {
    for (const n of [
      '--token',
      '--api-key',
      '--apikey',
      'API_KEY',
      'apiKey',
      'GITHUB_PERSONAL_ACCESS_TOKEN',
      '--client-secret',
      '--access-key',
      '--auth-token',
      'password',
      'passwd',
    ]) {
      expect(namesASecret(n), n).toBe(true);
    }
    for (const n of [
      '--keyword',
      '--session-timeout',
      '--no-auth',
      '--project-ref',
      '-e',
      'LOG_LEVEL',
      'monkey',
    ]) {
      expect(namesASecret(n), n).toBe(false);
    }
  });
});
