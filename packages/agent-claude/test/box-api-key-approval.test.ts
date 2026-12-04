import { describe, expect, it } from 'vitest';
import { approveKeyScript } from '../src/box-api-key-approval.js';

describe('approveKeyScript', () => {
  const script = approveKeyScript('/tmp/.claude-key-abc');

  it("adds the key's suffix to the approved list of the box's own _claude.json", () => {
    expect(script).toContain('"$HOME/.claude/_claude.json"');
    expect(script).toContain('.customApiKeyResponses.approved');
    expect(script).toContain('.customApiKeyResponses.rejected');
  });

  it('reads the suffix on stdin, fails on a failed read, and deletes the file', () => {
    expect(script).toContain("cat '/tmp/.claude-key-abc' | jq --rawfile k /dev/stdin");
    expect(script.startsWith('set -o pipefail; ')).toBe(true);
    expect(script).toContain("asroot rm -f '/tmp/.claude-key-abc'");
  });

  it('quotes the path', () => {
    expect(approveKeyScript("/tmp/a'b")).toContain(`'/tmp/a'\\''b'`);
  });
});
