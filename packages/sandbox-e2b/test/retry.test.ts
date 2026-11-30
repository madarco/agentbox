import { describe, expect, it } from 'vitest';
import { isRetriable } from '../src/retry.js';

describe('e2b isRetriable', () => {
  it("treats the SDK's handshake timeout as an ambiguous connection failure", () => {
    // A DOMException in Node is not always `instanceof Error`; match by name.
    const domTimeout = new DOMException(
      'Request handshake timed out after 60000ms',
      'TimeoutError',
    );
    expect(isRetriable(domTimeout, true)).toBe(true);
    expect(isRetriable(domTimeout, false)).toBe(false);
  });

  it('does not retry a command that ran past its own timeout', () => {
    // The SDK names that TimeoutError too; re-running a long command (a seed
    // tar, a chown -R) that legitimately timed out would repeat its effects.
    const cmdTimeout = Object.assign(new Error('context deadline exceeded'), {
      name: 'TimeoutError',
    });
    expect(isRetriable(cmdTimeout, true)).toBe(false);
  });

  it('never retries a missing sandbox', () => {
    const nf = Object.assign(new Error('gone'), { name: 'SandboxNotFoundError' });
    expect(isRetriable(nf, true)).toBe(false);
  });
});
