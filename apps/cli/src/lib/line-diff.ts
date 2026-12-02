/**
 * A unified line diff of two small texts (an agentbox.yaml, capped at 64 KiB),
 * for a confirm prompt. Plain LCS, three lines of context, `-` for `from`, `+` for `to`. Empty string when they are equal.
 */
export function unifiedLineDiff(from: string, to: string, labels = { from: 'a', to: 'b' }): string {
  if (from === to) return '';
  const a = splitLines(from);
  const b = splitLines(to);
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  type Op = { kind: ' ' | '-' | '+'; line: string; ai: number; bi: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i]!, ai: i++, bi: j++ });
    } else if (i < n && (j === m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      ops.push({ kind: '-', line: a[i]!, ai: i++, bi: j });
    } else {
      ops.push({ kind: '+', line: b[j]!, ai: i, bi: j++ });
    }
  }
  const CONTEXT = 3;
  const out = [`--- ${labels.from}`, `+++ ${labels.to}`];
  const changed = ops.flatMap((o, idx) => (o.kind === ' ' ? [] : [idx]));
  let g = 0;
  while (g < changed.length) {
    // One hunk: changes no more than 2*CONTEXT unchanged lines apart.
    let last = g;
    while (last + 1 < changed.length && changed[last + 1]! - changed[last]! <= CONTEXT * 2 + 1) {
      last++;
    }
    const start = Math.max(0, changed[g]! - CONTEXT);
    const end = Math.min(ops.length, changed[last]! + CONTEXT + 1);
    const hunk = ops.slice(start, end);
    const aCount = hunk.filter((o) => o.kind !== '+').length;
    const bCount = hunk.filter((o) => o.kind !== '-').length;
    const aStart = hunk[0]!.ai + (aCount ? 1 : 0);
    const bStart = hunk[0]!.bi + (bCount ? 1 : 0);
    out.push(`@@ -${String(aStart)},${String(aCount)} +${String(bStart)},${String(bCount)} @@`);
    for (const o of hunk) out.push(`${o.kind}${o.line}`);
    g = last + 1;
  }
  return out.join('\n') + '\n';
}

/**
 * A last line with no newline carries git's marker, so it differs from the same
 * line with one and a newline-only change still shows a hunk.
 */
function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  else lines[lines.length - 1] += '\n\\ No newline at end of file';
  return lines;
}
