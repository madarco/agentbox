import { describe, expect, it } from 'vitest';
import { ORPCError } from '@orpc/contract';
import {
  API_ERROR_STATUS,
  apiError,
  contractRoutes,
  fromApiErrorBody,
  hubApiContract,
  toApiError,
} from '../src/index.js';

describe('toApiError', () => {
  it('keeps an envelope code, its status, and its details', () => {
    expect(toApiError(apiError('wrong_host', 'elsewhere', { host: 'h' }))).toEqual({
      status: 409,
      body: { error: { code: 'wrong_host', message: 'elsewhere', details: { host: 'h' } } },
    });
  });

  it('answers a validation failure with the first issue message', () => {
    const e = new ORPCError('BAD_REQUEST', {
      message: 'Input validation failed',
      data: { issues: [{ message: 'body must be {userCode}' }, { message: 'other' }] },
    });
    expect(toApiError(e)).toEqual({
      status: 400,
      body: { error: { code: 'invalid_request', message: 'body must be {userCode}' } },
    });
  });

  it("maps oRPC's own codes, and an unknown code by its status", () => {
    expect(toApiError(new ORPCError('NOT_FOUND')).body.error.code).toBe('not_found');
    expect(toApiError(new ORPCError('METHOD_NOT_SUPPORTED')).status).toBe(405);
    expect(toApiError(new ORPCError('INTERNAL_SERVER_ERROR')).status).toBe(500);
    expect(toApiError(new ORPCError('SOMETHING', { status: 403 })).body.error.code).toBe(
      'forbidden',
    );
    expect(toApiError(new ORPCError('SOMETHING', { status: 418 })).body.error.code).toBe(
      'invalid_request',
    );
  });

  it('every code has a status the envelope can answer', () => {
    for (const [code, status] of Object.entries(API_ERROR_STATUS)) {
      expect(toApiError(new ORPCError(code, { status })).status).toBe(status);
    }
  });
});

describe('fromApiErrorBody', () => {
  it('reads an envelope back into an error a client can branch on', () => {
    const e = fromApiErrorBody({ error: { code: 'expired_token', message: 'm' } }, 400);
    expect([e?.code, e?.status, e?.message, e?.data]).toEqual([
      'expired_token',
      400,
      'm',
      undefined,
    ]);
  });

  it('declines anything else', () => {
    expect(fromApiErrorBody('<html>bad gateway</html>', 502)).toBeNull();
    expect(fromApiErrorBody({ json: {} }, 500)).toBeNull();
  });
});

describe('contractRoutes', () => {
  it('lists each procedure with its REST and RPC paths', () => {
    const routes = contractRoutes(hubApiContract);
    expect(routes.find((r) => r.name === 'devices.revoke')).toEqual({
      name: 'devices.revoke',
      method: 'POST',
      path: '/devices/{id}/revoke',
      rpcPath: '/devices/revoke',
      access: 'gated',
      unlisted: false,
    });
    // The owner-only bench lab is served but left out of the published document.
    expect(routes.find((r) => r.name === 'benchmarks.labRun')).toMatchObject({
      path: '/bench/lab/runs/{id}',
      unlisted: true,
    });
    expect(routes.filter((r) => r.access === 'public').map((r) => r.name)).toEqual([
      'devices.code',
      'devices.token',
      'iam.acceptInvitation',
      'iam.previewInvitation',
      'iam.registerInvitation',
      'system.health',
    ]);
  });
});
