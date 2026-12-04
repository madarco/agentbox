// What `credentials add` / `renew` say about the account they stored.
import { describe, expect, it } from 'vitest';
import { replacedTokenLines, savedAsLine } from '../src/commands/credentials-manage.js';

describe('savedAsLine', () => {
  it('names the stored account, and the asked-for name when the hub had to suffix it', () => {
    expect(savedAsLine('API key', 'claude', 'mu4', 'mu4')).toBe('saved the API key as claude/mu4');
    expect(savedAsLine('API key', 'claude', 'mu4', 'mu4_2')).toBe(
      'saved the API key as claude/mu4_2 (claude/mu4 is taken on this hub; `--account mu4` still finds yours)',
    );
  });
});

describe('replacedTokenLines', () => {
  it("the hub's per-box lines, as it reports them", () => {
    expect(
      replacedTokenLines('claude', {
        id: 'mu4',
        boxes: ['mu4-a'],
        applied: { output: ['mu4-a: claude uses the new token from its next start'] },
      }),
    ).toEqual(['mu4-a: claude uses the new token from its next start']);
  });

  it('an older hub that rewrote nothing: says a restart of the box is what it takes', () => {
    const [line] = replacedTokenLines('claude', { id: 'mu4', boxes: ['mu4-a'] });
    expect(line).toMatch(/mu4-a still holds the old token/);
    expect(line).toMatch(/agentbox stop <box>/);
    expect(replacedTokenLines('claude', { id: 'mu4', boxes: [] })).toEqual([]);
  });
});
