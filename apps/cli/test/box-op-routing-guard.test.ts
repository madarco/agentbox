import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A box op must reach the hub that OWNS the box (`withOwningHub`), not just the
 * configured one. `agentbox git` on a vz box beside a control box called
 * `withHubClient({})`, which is the control box, which never registered the box:
 * every op failed with `box <id> not found` (docs/plans/local-hub-exception-plan.md,
 * Phase 2).
 *
 * Source-level: under `src/commands/`, a `withHubClient(...)` call whose callback
 * uses `box.id` must pick its hub from the box (`preferLocal: …(box)`), or be
 * listed below with the reason it may stay on one hub.
 */
const COMMANDS = join(__dirname, '..', 'src', 'commands');

/** File: why its box-taking `withHubClient` call may stay single-hub. */
const SINGLE_HUB: Record<string, string> = {
  // A local-owned box is refused first (`localBoxAssignRefusal`); the rest go to
  // the box's recorded control plane, the hub with users.
  'assign.ts': 'refuses local-owned boxes, then uses the box plane',
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

/** The call starting at `at`, to its matching close paren. */
function callText(src: string, at: number): string {
  let depth = 0;
  for (let i = src.indexOf('(', at); i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(at, i + 1);
  }
  return src.slice(at);
}

function boxTakingCalls(): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  for (const path of tsFiles(COMMANDS)) {
    const src = readFileSync(path, 'utf8');
    for (
      let at = src.indexOf('withHubClient(');
      at !== -1;
      at = src.indexOf('withHubClient(', at + 1)
    ) {
      const text = callText(src, at);
      if (/\bbox\.id\b/.test(text)) {
        out.push({
          file: relative(COMMANDS, path),
          line: src.slice(0, at).split('\n').length,
          text,
        });
      }
    }
  }
  return out;
}

describe('box ops reach the owning hub', () => {
  it('finds the calls it guards (the scan is not vacuous)', () => {
    expect(boxTakingCalls().length).toBeGreaterThan(0);
  });

  it('no command sends a box op to the configured hub alone', () => {
    const bad = boxTakingCalls()
      .filter((c) => /^withHubClient\(\s*\{\s*\}/.test(c.text))
      .map((c) => `${c.file}:${String(c.line)}`);
    expect(bad, 'use withOwningHub(box, …) for a box op').toEqual([]);
  });

  it('every other box-taking call picks its hub from the box, or is allowlisted', () => {
    const bad = boxTakingCalls()
      .filter((c) => !(c.file in SINGLE_HUB))
      .filter((c) => !/^withHubClient\(\s*\{\s*preferLocal:\s*\w+\(box\)/.test(c.text))
      .map((c) => `${c.file}:${String(c.line)}`);
    expect(bad, 'use withOwningHub(box, …), or allowlist the file with a reason').toEqual([]);
  });
});
