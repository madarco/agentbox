import { describe, expect, it, vi } from 'vitest';

const exists = vi.fn();
const creds = { ok: true };
vi.mock('../src/sdk.js', () => ({
  hasUsableCredentials: () => creds.ok,
  resolveApiKey: () => 'k',
  Template: { exists: (...a: unknown[]) => exists(...a) },
}));
const { e2bPreparedBaseExists } = await import('../src/base-exists.js');

const record = {
  schema: 1,
  base: { templateId: 'agentbox-base:latest' },
  variants: {
    '': { templateId: 'agentbox-base:latest' },
    claude: { templateId: 'agentbox-claude:latest' },
  },
};

describe('e2bPreparedBaseExists', () => {
  it('asks for the base or the named variant template', async () => {
    exists.mockResolvedValueOnce(true);
    expect(await e2bPreparedBaseExists(record)).toBe(true);
    exists.mockResolvedValueOnce(false);
    expect(await e2bPreparedBaseExists(record, 'claude')).toBe(false);
    expect(exists).toHaveBeenLastCalledWith('agentbox-claude:latest', { apiKey: 'k' });
  });
  it('cannot tell without a key or on an error', async () => {
    creds.ok = false;
    expect(await e2bPreparedBaseExists(record)).toBeUndefined();
    creds.ok = true;
    exists.mockRejectedValueOnce(new Error('network'));
    expect(await e2bPreparedBaseExists(record)).toBeUndefined();
  });
});
