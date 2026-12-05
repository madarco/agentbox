import { describe, expect, it } from 'vitest';
import {
  groupSubscriptions,
  subscriptionLabel,
  subscriptionText,
  usageKeyLabel,
  type SubscriptionAccount,
} from '../lib/subscriptions';

const acc = (agent: string, id: string, kind: SubscriptionAccount['kind']) => ({
  agent,
  id,
  kind,
});

describe('subscriptions', () => {
  it('groups logins by vendor (Anthropic, OpenAI, others) and API keys last', () => {
    const groups = groupSubscriptions([
      acc('pi', 'k', 'api-key'),
      acc('codex', 'default', 'login'),
      acc('opencode', 'x', 'setup-token'),
      acc('claude', 'ci', 'setup-token'),
      acc('claude', 'default', 'login'),
    ]);
    expect(groups.map((g) => [g.title, g.accounts.map((a) => `${a.agent}/${a.id}`)])).toEqual([
      ['Anthropic', ['claude/ci', 'claude/default']],
      ['OpenAI Codex', ['codex/default']],
      ['opencode', ['opencode/x']],
      ['API keys', ['pi/k']],
    ]);
    expect(groupSubscriptions([])).toEqual([]);
  });

  it('names a subscription like the cards, and an unknown usage key as agent account', () => {
    const list = [acc('claude', 'work_max', 'login'), acc('codex', 'k', 'api-key')];
    expect(subscriptionLabel(list[0]!)).toBe('work_max · Anthropic');
    expect(subscriptionLabel(list[1]!)).toBe('k · OpenAI API key');
    expect(usageKeyLabel('claude/work_max', list)).toBe('work_max · Anthropic');
    expect(usageKeyLabel('pi/default', list)).toBe('pi default');
    expect(subscriptionText('claude/work')).toBe('claude work');
    expect(subscriptionText('none')).toBe('none');
  });
});
