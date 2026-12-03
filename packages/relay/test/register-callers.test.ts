import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Source-level guard: every place that registers a box carries its owner.
 *
 * A registration REPLACES the relay's entry, so a caller that builds one by
 * hand without the owner stamp would register a new box with no owner (and
 * the box would show as nobody's). Each caller is listed with the mark that
 * shows it carries the stamp:
 *  - `ownerStampOf`: it copies the stamp from what it was given;
 *  - `registrationFromRecord`: it re-registers from the box record, which has it;
 *  - `mergeRegistrationOrigin`: it is a register handler, which keeps the stored one.
 * A new caller fails until it is listed here, with the mark it uses.
 */

const REPO = join(__dirname, '..', '..', '..');
const ROOTS = ['packages', 'apps'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'test', '.next', 'runtime', 'dist-standalone']);
const CALL = /registerBox\(|\/admin\/register-box['"`]/;

const CALLERS: Record<string, string | null> = {
  'packages/relay/src/server.ts': 'mergeRegistrationOrigin',
  'packages/relay/src/core/handler.ts': 'mergeRegistrationOrigin',
  'packages/sandbox-docker/src/relay.ts': 'ownerStampOf',
  'packages/sandbox-cloud/src/plane-register.ts': 'ownerStampOf',
  'apps/hub/app/(boxes)/lib/box-agent-backend.ts': 'registrationFromRecord',
  // A reassign writes the new owner over the stored registration.
  'apps/hub/app/(boxes)/lib/assign-backend.ts': 'putRegistration',
  // A person's removal leaves their boxes unassigned: it drops the owner on purpose.
  'apps/hub/app/(boxes)/lib/box-removal.ts': 'clearOwner',
  // The store implementations and their RPC: they store what they are given.
  'packages/relay/src/store/store.ts': null,
  'packages/relay/src/store/memory-store.ts': null,
  'packages/relay/src/store/sqlite-store.ts': null,
  'packages/relay/src/store/postgres-store.ts': null,
  'packages/relay/src/store/remote-store.ts': null,
  'packages/relay/src/store/write-through-store.ts': null,
  'packages/relay/src/store/scoped-store.ts': null,
  'packages/relay/src/store/store-rpc.ts': null,
  // The in-container `agentbox-relay register` shim: a re-register of a box the
  // relay already holds, whose owner the handler keeps.
  'packages/relay/src/bin.ts': null,
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** Whole-line comments only: a string such as `'/admin/*'` must not open one. */
function stripComments(src: string): string {
  return src.replace(/^\s*(\/\/|\/\*|\*).*$/gm, '');
}

describe('box registration callers', () => {
  const found = ROOTS.flatMap((r) => sources(join(REPO, r)))
    .filter((p) => CALL.test(stripComments(readFileSync(p, 'utf8'))))
    .map((p) => relative(REPO, p));

  it('lists every caller', () => {
    const unlisted = found.filter((f) => !(f in CALLERS));
    expect(unlisted, 'a new box registration caller: carry the owner, then list it').toEqual([]);
  });

  it('every listed caller still registers, and carries the owner its mark says', () => {
    for (const [file, mark] of Object.entries(CALLERS)) {
      expect(found, `${file} no longer registers a box: drop it from the list`).toContain(file);
      if (mark) {
        const src = stripComments(readFileSync(join(REPO, file), 'utf8'));
        expect(src, `${file} lost ${mark}`).toContain(mark);
      }
    }
  });
});
