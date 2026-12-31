import { describe, expect, it } from 'vitest';
import { isServiceAgent } from '@agentbox/core';
import { AGENT_SYNC_SPECS } from '@agentbox/sandbox-core';
import { loadAgentModule } from '../src/agents/index.js';

/**
 * Named LLM accounts run on registry data and runtime hooks, so an agent opts in
 * by declaring them, and a half opt-in fails silently: `accountKinds` without an
 * `account` setting makes `<agent>.account` an unknown config key, and a `login`
 * kind on a runtime that ignores the account volume would sign the owner's shared
 * login in under the new name (the CLI refuses that at run time instead).
 */
describe('named accounts: an agent opts in completely or not at all', () => {
  for (const spec of AGENT_SYNC_SPECS.filter((s) => !isServiceAgent(s))) {
    const kinds = spec.accountKinds ?? [];
    it(`${spec.id}: accountKinds and the account setting agree`, () => {
      const hasSetting = (spec.settings ?? []).some((s) => s.key === 'account');
      expect(hasSetting).toBe(kinds.length > 0);
    });
    it(`${spec.id}: a login kind has a runtime that signs into the account's volume`, async () => {
      const { runtime } = await loadAgentModule(spec.id);
      expect(runtime.supportsAccountLogin === true).toBe(kinds.includes('login'));
    });
  }
});
