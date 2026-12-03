import { describe, expect, it } from 'vitest';
import { unifiedLineDiff } from '../src/lib/line-diff.js';

describe('unifiedLineDiff', () => {
  it('is empty for equal texts', () => {
    expect(unifiedLineDiff('a\nb\n', 'a\nb\n')).toBe('');
  });

  it('shows an addition from nothing', () => {
    expect(unifiedLineDiff('', 'a\nb\n', { from: 'hub', to: 'file' })).toBe(
      '--- hub\n+++ file\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    );
  });

  it('keeps three lines of context and splits distant changes into hunks', () => {
    const a = Array.from({ length: 20 }, (_, i) => `l${String(i)}`).join('\n') + '\n';
    const b = a.replace('l1\n', 'L1\n').replace('l18\n', 'L18\n');
    const out = unifiedLineDiff(a, b);
    expect(out.match(/^@@/gm)).toHaveLength(2);
    expect(out).toContain('@@ -1,5 +1,5 @@\n l0\n-l1\n+L1\n l2\n l3\n l4\n');
    expect(out).toContain('-l18\n+L18\n l19\n');
  });

  it('shows a change in the final newline alone', () => {
    expect(unifiedLineDiff('a', 'a\n')).toBe(
      '--- a\n+++ b\n@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+a\n',
    );
  });
});
