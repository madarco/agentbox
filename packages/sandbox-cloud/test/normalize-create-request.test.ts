import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeCreateRequest } from '../src/cloud-provider.js';

describe('normalizeCreateRequest', () => {
  const req = {
    workspacePath: 'rel/repo',
    projectRoot: 'rel/repo',
    controlPlaneUrl: 'https://cb.example',
    name: 'x',
  };

  it('keeps the control-box URL for a remote backend', () => {
    const out = normalizeCreateRequest({}, req);
    expect(out.controlPlaneUrl).toBe('https://cb.example');
    expect(out.workspacePath).toBe(resolve('rel/repo'));
  });

  it('drops the control-box URL for a host-local backend', () => {
    const out = normalizeCreateRequest({ hostLocal: true }, req);
    expect(out.controlPlaneUrl).toBeUndefined();
    expect(out.name).toBe('x');
  });
});
