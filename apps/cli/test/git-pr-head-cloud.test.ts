import { describe, expect, it } from 'vitest';
import { injectPrCreateHead } from '../src/commands/git.js';

const root = [{ kind: 'root', branch: 'agentbox/b1' }];

describe('injectPrCreateHead', () => {
  it('a docker box gets its root branch as --head', () => {
    expect(injectPrCreateHead('create', { gitWorktrees: root }, ['--fill'])).toContain(
      'agentbox/b1',
    );
  });

  it('a cloud box gets none: the relay injects the sanctioned branch', () => {
    expect(
      injectPrCreateHead('create', { gitWorktrees: root, cloud: { sandboxId: 's' } }, ['--fill']),
    ).toEqual(['--fill']);
  });
});
