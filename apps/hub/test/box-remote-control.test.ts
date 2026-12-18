import { describe, expect, it } from 'vitest';
import { remoteControlUrlOf } from '../app/(boxes)/lib/box-view';

describe('the Remote Control link in the Box payload', () => {
  const url = 'https://antigravity.google.com/r/0c1d2e3f-aaaa-bbbb-cccc-1234567890ab-v2';

  it("passes only a link the agent's registry row says it prints", () => {
    expect(remoteControlUrlOf('antigravity', url)).toBe(url);
    expect(remoteControlUrlOf('antigravity', 'https://evil.example/r/abc')).toBeUndefined();
    expect(remoteControlUrlOf('antigravity', `${url}.evil.example`)).toBeUndefined();
    expect(remoteControlUrlOf('antigravity', undefined)).toBeUndefined();
  });

  it('drops a link from an agent with no Remote Control, or one this hub does not know', () => {
    expect(remoteControlUrlOf('claude', url)).toBeUndefined();
    expect(remoteControlUrlOf('not-an-agent', url)).toBeUndefined();
  });
});
