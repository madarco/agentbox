import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A create the control box builds, from a teammate's PC: no cloud token and no
 * agent login of its own. Pinned on the source order, as the other create
 * routing tests are: the failures were all "a local step ran before the route
 * was known".
 */
const src = readFileSync(
  join(__dirname, '..', 'src', 'agents', 'command', 'create-action.ts'),
  'utf8',
);

describe('a hub-routed create on a PC with no cloud token or agent login', () => {
  it('resolves the local provider (and its credential setup) only after the hub route', () => {
    const hubCall = src.indexOf('createCloudBoxViaHubAndAdopt({');
    const providerAt = src.indexOf('const provider = await providerForCreate(');
    expect(hubCall).toBeGreaterThan(-1);
    expect(providerAt).toBeGreaterThan(hubCall);
  });

  it('runs the host login check and the sign-in offer only when the box is built here', () => {
    const gate = src.indexOf(
      "const signInLeftToHub = a.signInOfferTiming === 'before-gates' && (await builtOnHub());",
    );
    expect(gate).toBeGreaterThan(-1);
    expect(src).toContain(
      "if (a.signInOfferTiming === 'before-gates' && !signInLeftToHub) {\n    await assertHostLoginWhenNonTty();",
    );
    // A hub route that falls back to a local build checks the host login and
    // makes the offer first.
    expect(src).toContain('if (signInLeftToHub) await assertHostLoginWhenNonTty();');
    expect(src).toContain('if (signInLeftToHub) await offerPortless();');
    expect(src).toContain(
      "if (a.signInOfferTiming === 'before-create' || signInLeftToHub) await offerSignIn();",
    );
  });

  it('a named account skips the host login check, on both create paths', () => {
    const helper = src.indexOf('const assertHostLoginWhenNonTty = async');
    expect(src.indexOf('if (await namesAccount()) return;', helper)).toBeGreaterThan(helper);
    expect(src).toContain(
      'if (!(await namesAccount())) {\n        await assertAgentCredsAvailable({',
    );
  });

  it('-d on the hub route starts the session detached and never attaches', () => {
    const adopted = src.indexOf(
      'await recordCreate({ boxId: adopted.id });\n        // Asked for the LLM proxy',
    );
    const detached = src.indexOf('if (opts.attach === false) {', adopted);
    const startDetached = src.indexOf('await cloudAgentStartDetached({', detached);
    const attach = src.indexOf('await cloudAgentAttach({', adopted);
    expect(adopted).toBeGreaterThan(-1);
    expect(detached).toBeGreaterThan(adopted);
    expect(startDetached).toBeGreaterThan(detached);
    expect(attach).toBeGreaterThan(startDetached);
    const branch = src.slice(detached, attach);
    expect(branch).toContain('return;');
  });
});
