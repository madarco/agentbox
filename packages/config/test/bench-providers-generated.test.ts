import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GENERATED_PATH, renderBenchProviders } from '../../../scripts/gen-bench-providers.mjs';
import { PROVIDERS } from '../src/providers.js';

describe('bench-providers.generated.ts', () => {
  it('matches PROVIDERS (run `pnpm gen:bench-providers` when this fails)', () => {
    expect(readFileSync(GENERATED_PATH, 'utf8')).toBe(renderBenchProviders(PROVIDERS));
  });
});
