import { describe, expect, it } from 'vitest';
import { parseBoxRepos } from '../src/commands/recover.js';

describe('parseBoxRepos (recover --adopt)', () => {
  it('records every repo in the box, root first, without host paths or origins', () => {
    const out = parseBoxRepos(
      '/workspace/web\tagentbox/b1\n/workspace\tagentbox/b1\n/workspace/api\tfix\n',
    );
    expect(out.map((w) => [w.kind, w.containerPath, w.branch, w.relPathFromWorkspace])).toEqual([
      ['root', '/workspace', 'agentbox/b1', ''],
      ['nested', '/workspace/api', 'fix', 'api'],
      ['nested', '/workspace/web', 'agentbox/b1', 'web'],
    ]);
    expect(out.every((w) => w.hostMainRepo === '' && !('originUrl' in w))).toBe(true);
  });

  it('a folder of clones has no root entry; junk lines are dropped', () => {
    const out = parseBoxRepos('/workspace/a\tm\n/etc\tx\n/workspace/a/b\ty\nnoise\n');
    expect(out.map((w) => w.containerPath)).toEqual(['/workspace/a']);
  });

  it('records nothing when a repo is on a detached HEAD', () => {
    expect(parseBoxRepos('/workspace\t\n/workspace/api\tm\n')).toEqual([]);
  });

  it('rejects `.`, `..` and names with control characters', () => {
    const out = parseBoxRepos(
      '/workspace/..\tm\n/workspace/.\tm\n/workspace/a\x1bb\tm\n/workspace/ok\tm\n',
    );
    expect(out.map((w) => w.containerPath)).toEqual(['/workspace/ok']);
  });
});
