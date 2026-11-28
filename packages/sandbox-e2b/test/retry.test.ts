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

  it('never retries a missing sandbox', () => {
    const nf = Object.assign(new Error('gone'), { name: 'SandboxNotFoundError' });
    expect(isRetriable(nf, true)).toBe(false);
  });
});
