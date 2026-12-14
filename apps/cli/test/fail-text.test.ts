// What a queue worker logs for a failed job: a client streams these lines.
import { describe, expect, it } from 'vitest';
import { UserFacingError } from '@agentbox/core';
import { failText } from '../src/commands/_fail-text.js';

describe('failText', () => {
  it('a message written for a person is the message alone, no stack', () => {
    const err = new UserFacingError('Hetzner has no capacity for "cx23" in "fsn1" right now.');
    expect(failText(err)).toBe('Hetzner has no capacity for "cx23" in "fsn1" right now.');
  });

  it('a bug keeps its stack', () => {
    const err = new TypeError('x is undefined');
    expect(failText(err)).toContain('TypeError: x is undefined');
    expect(failText(err)).toMatch(/\n\s+at /);
  });

  it('a stack that dropped the message gets it back', () => {
    const err = new Error('the build failed');
    err.stack = 'at template.copy (file.ts:1:1)';
    expect(failText(err)).toBe('Error: the build failed\nat template.copy (file.ts:1:1)');
  });
});
