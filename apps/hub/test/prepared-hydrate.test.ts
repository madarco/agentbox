// The hub adopts a shared bake record only when the base it names still exists.
import { afterEach, describe, expect, it } from 'vitest';
import { readPreparedStateRaw, writePreparedStateRaw } from '@agentbox/sandbox-core';
import { hydratePreparedFromCustody } from '../lib/prepared-hydrate';

const FP = 'a'.repeat(64);
const record = { schema: 3, base: { imageId: 7, contextSha256: FP } };
const custody = {
  get: async () => ({ data: Buffer.from(JSON.stringify(record), 'utf8') }),
} as never;
const provider = { baseFingerprint: async () => FP };

afterEach(() => writePreparedStateRaw('hetzner-hydrate-test', null));

describe('hydratePreparedFromCustody', () => {
  it('adopts a matching record whose base is there', async () => {
    await hydratePreparedFromCustody(
      custody,
      'hetzner-hydrate-test',
      provider,
      () => {},
      async () => true,
    );
    expect(readPreparedStateRaw('hetzner-hydrate-test')).toMatchObject({ base: { imageId: 7 } });
  });

  it('leaves a record whose base is gone at the provider, and says so', async () => {
    const lines: string[] = [];
    await hydratePreparedFromCustody(
      custody,
      'hetzner-hydrate-test',
      provider,
      (l) => lines.push(l),
      async () => false,
    );
    expect(readPreparedStateRaw('hetzner-hydrate-test')).toBeNull();
    expect(lines.join('\n')).toMatch(/no longer exists at the provider/);
  });

  it('adopts when the provider cannot tell', async () => {
    await hydratePreparedFromCustody(
      custody,
      'hetzner-hydrate-test',
      provider,
      () => {},
      async () => undefined,
    );
    expect(readPreparedStateRaw('hetzner-hydrate-test')).not.toBeNull();
  });

  it('adopts the base but leaves out a variant whose snapshot is gone', async () => {
    const withVariant = { ...record, variants: { '': { imageId: 7 }, claude: { imageId: 9 } } };
    const store = {
      get: async () => ({ data: Buffer.from(JSON.stringify(withVariant), 'utf8') }),
    } as never;
    await hydratePreparedFromCustody(
      store,
      'hetzner-hydrate-test',
      provider,
      () => {},
      async (_r, v) => v !== 'claude',
    );
    expect(readPreparedStateRaw('hetzner-hydrate-test')).toEqual({
      ...record,
      variants: { '': { imageId: 7 } },
    });
  });
});
