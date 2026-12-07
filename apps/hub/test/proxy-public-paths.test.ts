import { describe, expect, it } from 'vitest';
import { contractRoutes, hubApiContract } from '@agentbox/hub-api';
import { API_PUBLIC, isApiSurface } from '../lib/api-surface';

// Paths the gate opens without credentials that are not contract procedures.
// The OAuth callback is the HTML page an MCP server's redirect lands on.
const NOT_IN_CONTRACT = ['/api/v1/openapi.json', '/api/v1/docs', '/api/v1/mcp/oauth/callback'];

describe('the gate and the contract agree on what is public', () => {
  const routes = contractRoutes(hubApiContract);

  it('opens exactly the public procedures, under both /api/v1 and /api/rpc', () => {
    const want = routes
      .filter((r) => r.access === 'public')
      .flatMap((r) => [`/api/v1${r.path}`, `/api/rpc${r.rpcPath}`]);
    expect([...API_PUBLIC].sort()).toEqual([...NOT_IN_CONTRACT, ...want].sort());
  });

  it('treats every procedure path as the API surface (JSON 401, Bearer, CSRF)', () => {
    for (const r of routes) {
      expect(isApiSurface(`/api/v1${r.path}`)).toBe(true);
      expect(isApiSurface(`/api/rpc${r.rpcPath}`)).toBe(true);
    }
    expect(isApiSurface('/api/rpc')).toBe(true);
    expect(isApiSurface('/api/rpcx')).toBe(false);
  });
});
