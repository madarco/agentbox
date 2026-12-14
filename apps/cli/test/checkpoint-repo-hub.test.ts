import { describe, expect, it } from 'vitest';
import { usesRepoHub } from '../src/commands/checkpoint.js';

describe('usesRepoHub', () => {
  it('uses the repo lookup on a control box that is not this machine', () => {
    expect(usesRepoHub('http://127.0.0.1:8787', 'https://cp.example', '/p', false)).toBe(true);
  });

  it('skips it when the only hub is this PC (the path listing is the store)', () => {
    expect(usesRepoHub('http://127.0.0.1:8787', 'http://127.0.0.1:8787', '/p', false)).toBe(false);
  });

  // Regression: a checkout on the control box listed none of the repo's
  // checkpoints, so `set-default` and `rm` could not find them.
  it('keeps it on a deployed control box for a project', () => {
    expect(usesRepoHub('http://127.0.0.1:8787', 'http://127.0.0.1:8787', '/p', true)).toBe(true);
  });

  it('skips it on a deployed control box with no project (`ls -g` would list twice)', () => {
    expect(usesRepoHub('http://127.0.0.1:8787', 'http://127.0.0.1:8787', undefined, true)).toBe(
      false,
    );
  });
});
