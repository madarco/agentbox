import { describe, expect, it } from 'vitest';
import { actionErrorCode } from '../lib/envelope';
import { controlBoxCopyOf, controlBoxCopyRefusal } from '../app/(boxes)/lib/control-box-copy';

const URL = 'https://hub.example.com';
// A docker:hub box the control box built, as this PC adopted it.
const adopted = { provider: 'remote-docker', cloud: { controlPlaneUrl: URL } };

describe('a docker:hub box adopted from the control box', () => {
  it("is not this PC's hub's to destroy: it names the control box", () => {
    expect(controlBoxCopyOf(adopted, false)).toBe(URL);
  });

  it("is the control box's own box there", () => {
    expect(controlBoxCopyOf(adopted, true)).toBeNull();
  });

  it('leaves boxes this machine built alone', () => {
    expect(controlBoxCopyOf({ provider: 'docker' }, false)).toBeNull();
    expect(
      controlBoxCopyOf(
        { provider: 'remote-docker', cloud: { controlPlaneUrl: URL, hostSeeded: true } },
        false,
      ),
    ).toBeNull();
    // A cloud box went to the control box first even before 0.35.
    expect(
      controlBoxCopyOf({ provider: 'hetzner', cloud: { controlPlaneUrl: URL } }, false),
    ).toBeNull();
  });

  it('answers 404 so a 0.34 CLI retries the control box, where the destroy lands', () => {
    const msg = controlBoxCopyRefusal('web-1', URL);
    expect(actionErrorCode(msg)).toBe('not_found');
    expect(msg).toContain(URL);
  });
});
