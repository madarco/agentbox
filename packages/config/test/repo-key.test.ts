import { describe, expect, it } from 'vitest';
import {
  custodySlugForRepoKey,
  expandRemoteUrl,
  localRepoPath,
  parseSshRemote,
  repoKey,
  sshHostOfRemote,
  stripRepoUrlCredentials,
} from '../src/repo-key.js';

describe('repoKey', () => {
  // The spike's disagreement table (docs/box-sources-plan.md §1.3): every
  // spelling of one repo must land on one key.
  it.each([
    ['git@github.com:Madarco/AgentBox.git', 'github.com/madarco/agentbox'],
    ['https://github.com/madarco/agentbox', 'github.com/madarco/agentbox'],
    ['ssh://git@github.com:22/madarco/agentbox.git', 'github.com/madarco/agentbox'],
    ['ssh://git@github.com/madarco/agentbox/', 'github.com/madarco/agentbox'],
    ['https://user:secret@github.com/madarco/agentbox.git', 'github.com/madarco/agentbox'],
    ['https://github.com:443/madarco/agentbox', 'github.com/madarco/agentbox'],
    ['git://github.com/madarco/agentbox.git', 'github.com/madarco/agentbox'],
    ['github.com/madarco/agentbox', 'github.com/madarco/agentbox'],
  ])('%s -> %s', (url, key) => {
    expect(repoKey(url)).toBe(key);
  });

  it('keeps the host, so github and gitlab are two repos', () => {
    expect(repoKey('https://gitlab.com/madarco/agentbox.git')).toBe('gitlab.com/madarco/agentbox');
    expect(repoKey('https://gitlab.com/madarco/agentbox.git')).not.toBe(
      repoKey('https://github.com/madarco/agentbox.git'),
    );
  });

  it('keeps GitLab subgroups and drops a non-standard port', () => {
    expect(repoKey('ssh://git@gitlab.example.com:2222/group/sub/repo.git')).toBe(
      'gitlab.example.com/group/sub/repo',
    );
    expect(repoKey('git@gitlab.example.com:group/sub/repo.git')).toBe(
      'gitlab.example.com/group/sub/repo',
    );
  });

  it('expands an ssh alias only for non-http(s) remotes', () => {
    const expandHost = (h: string) => (h === 'github-work' ? 'github.com' : null);
    expect(repoKey('git@github-work:madarco/agentbox.git', { expandHost })).toBe(
      'github.com/madarco/agentbox',
    );
    expect(repoKey('ssh://git@github-work/madarco/agentbox', { expandHost })).toBe(
      'github.com/madarco/agentbox',
    );
    expect(repoKey('https://github-work/madarco/agentbox', { expandHost })).toBe(
      'github-work/madarco/agentbox',
    );
    // Unexpanded, the alias stays as written: the hub never guesses.
    expect(repoKey('git@github-work:madarco/agentbox.git')).toBe('github-work/madarco/agentbox');
  });

  it("maps the forges' ssh-over-443 endpoints to the forge", () => {
    expect(repoKey('ssh://git@ssh.github.com:443/acme/web.git')).toBe('github.com/acme/web');
    expect(repoKey('ssh://git@altssh.gitlab.com:443/g/r.git')).toBe('gitlab.com/g/r');
    expect(repoKey('ssh://git@altssh.bitbucket.org:443/o/r.git')).toBe('bitbucket.org/o/r');
  });

  it('keys a local path by machine, case preserved', () => {
    expect(repoKey('/Users/me/src/AgentBox.git', { machineId: 'm1' })).toBe(
      'local:m1:/Users/me/src/AgentBox',
    );
    expect(repoKey('file:///srv/repos/app/', { machineId: 'm1' })).toBe('local:m1:/srv/repos/app');
    expect(repoKey('/Users/me/src/agentbox')).toBeUndefined();
  });

  it('has no key for empty or unparseable values', () => {
    expect(repoKey('')).toBeUndefined();
    expect(repoKey(undefined)).toBeUndefined();
    expect(repoKey('https://github.com')).toBeUndefined();
    expect(repoKey('nonsense')).toBeUndefined();
  });

  it('drops a query or fragment, and parses a bracketed IPv6 scp host', () => {
    expect(repoKey('https://github.com/acme/web.git?ref=main#readme')).toBe('github.com/acme/web');
    expect(repoKey('git@[::1]:acme/web.git')).toBe('[::1]/acme/web');
    expect(repoKey('ssh://git@[::1]:2222/acme/web.git')).toBe('[::1]/acme/web');
  });

  it('is idempotent', () => {
    const k = repoKey('git@github.com:Madarco/AgentBox.git')!;
    expect(repoKey(k)).toBe(k);
  });
});

describe('localRepoPath', () => {
  it('strips .git and trailing slashes, keeps case', () => {
    expect(localRepoPath('/Srv/App.git/')).toBe('/Srv/App');
    expect(localRepoPath('git@github.com:o/r')).toBeUndefined();
  });
});

describe('custodySlugForRepoKey', () => {
  it('is case-insensitive and keeps host + subgroups (the old slug did neither)', () => {
    expect(custodySlugForRepoKey(repoKey('git@github.com:Madarco/AgentBox.git'))).toBe(
      'github.com__madarco__agentbox',
    );
    expect(custodySlugForRepoKey(repoKey('https://gitlab.com/madarco/agentbox'))).toBe(
      'gitlab.com__madarco__agentbox',
    );
    expect(custodySlugForRepoKey('gitlab.example.com/group/sub/repo')).toBe(
      'gitlab.example.com__group__sub__repo',
    );
  });

  it('sanitises to the custody charset, hash-suffixed so it cannot collide', () => {
    expect(custodySlugForRepoKey('host/o w/r+x')).toMatch(/^host__o-w__r-x-[0-9a-f]{16}$/);
    expect(custodySlugForRepoKey('host/o w/r+x')).not.toBe(custodySlugForRepoKey('host/o-w/r-x'));
    expect(custodySlugForRepoKey('host/o-w/r-x')).toBe('host__o-w__r-x');
  });

  it('keeps a subgroup path apart from a segment holding __', () => {
    expect(custodySlugForRepoKey('gitlab.com/a/b/c')).toBe('gitlab.com__a__b__c');
    expect(custodySlugForRepoKey('gitlab.com/a/b__c')).not.toBe('gitlab.com__a__b__c');
    expect(custodySlugForRepoKey('gitlab.com/a_/b')).not.toBe(
      custodySlugForRepoKey('gitlab.com/a/_b'),
    );
    expect(custodySlugForRepoKey('github.com/my_org/my_repo')).toBe('github.com__my_org__my_repo');
  });

  it('caps a long slug with a hash suffix, still unique and stable', () => {
    const a = `host/${'a'.repeat(120)}/one`;
    const b = `host/${'a'.repeat(120)}/two`;
    const sa = custodySlugForRepoKey(a)!;
    expect(sa.length).toBeLessThanOrEqual(80);
    expect(sa).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(sa).not.toBe(custodySlugForRepoKey(b));
    expect(custodySlugForRepoKey(a)).toBe(sa);
  });

  it('has no slug for a local key or nothing', () => {
    expect(custodySlugForRepoKey('local:m1:/srv/app')).toBeNull();
    expect(custodySlugForRepoKey(undefined)).toBeNull();
  });
});

describe('expandRemoteUrl', () => {
  const cfg: Record<string, { host: string; port?: number }> = {
    'github-second': { host: 'github.com' },
    'github.com-work': { host: 'github.com' },
    'gl-work': { host: 'gitlab.com' },
    'bb-work': { host: 'bitbucket.org' },
    gh443: { host: 'ssh.github.com', port: 443 },
    'github.com': { host: 'ssh.github.com', port: 443 },
    corp: { host: 'git.corp.example', port: 2222 },
  };
  const resolve = (h: string) => cfg[h] ?? { host: h };

  it.each([
    ['git@github-second:org/repo.git', 'git@github.com:org/repo.git'],
    ['git@github.com-work:org/repo', 'git@github.com:org/repo'],
    ['ssh://git@github-second/org/repo.git', 'ssh://git@github.com/org/repo.git'],
    ['git+ssh://git@github-second/org/repo.git', 'git+ssh://git@github.com/org/repo.git'],
    ['git@gl-work:group/sub/repo.git', 'git@gitlab.com:group/sub/repo.git'],
    ['git@bb-work:team/repo.git', 'git@bitbucket.org:team/repo.git'],
    ['git@gh443:org/repo.git', 'git@github.com:org/repo.git'],
    ['ssh://git@gh443:443/org/repo.git', 'ssh://git@github.com/org/repo.git'],
    // scp keeps its form (its path may be home-relative), so the alias's port
    // is not carried; an ssh:// URL carries it.
    ['git@corp:repos/app.git', 'git@git.corp.example:repos/app.git'],
    ['ssh://git@corp/org/repo.git', 'ssh://git@git.corp.example:2222/org/repo.git'],
    ['ssh://git@corp:22/org/repo.git', 'ssh://git@git.corp.example:22/org/repo.git'],
    // A userless alias keeps the `git` user its config supplied, on a forge.
    ['github-second:org/repo.git', 'git@github.com:org/repo.git'],
    ['corp:repos/app.git', 'git.corp.example:repos/app.git'],
  ])('%s -> %s', (url, out) => {
    expect(expandRemoteUrl(url, resolve)).toBe(out);
  });

  it.each([
    'git@github.com:Org/Repo.git',
    'git@GitHub.com:org/repo.git',
    'https://github-second/org/repo.git',
    'http://github-second/org/repo',
    '/srv/repo.git',
    'file:///srv/repo',
    'git://github-second/org/repo.git',
    'not a url',
    '',
    '  git@github.com:org/repo.git  ',
  ])('leaves %j byte for byte', (url) => {
    expect(expandRemoteUrl(url, resolve)).toBe(url);
  });

  it('leaves the url alone when the host does not resolve', () => {
    expect(expandRemoteUrl('git@github-second:org/repo.git', () => null)).toBe(
      'git@github-second:org/repo.git',
    );
  });

  it('agrees with repoKey on the expanded url', () => {
    const url = 'git@github-second:Org/Repo.git';
    expect(repoKey(expandRemoteUrl(url, resolve))).toBe(
      repoKey(url, { expandHost: (h) => resolve(h).host }),
    );
  });

  it('parseSshRemote splits both forms and refuses the rest', () => {
    expect(parseSshRemote('git@gh:o/r')).toEqual({
      scheme: null,
      user: 'git',
      host: 'gh',
      port: '',
      path: 'o/r',
    });
    expect(parseSshRemote('ssh://me@h:2222/o/r')).toEqual({
      scheme: 'ssh',
      user: 'me',
      host: 'h',
      port: '2222',
      path: 'o/r',
    });
    expect(parseSshRemote('git://h/o/r')).toBeNull();
    expect(parseSshRemote('https://h/o/r')).toBeNull();
  });

  it('sshHostOfRemote names only ssh-form hosts', () => {
    expect(sshHostOfRemote('git@github-second:o/r')).toBe('github-second');
    expect(sshHostOfRemote('ssh://git@corp:2222/o/r')).toBe('corp');
    expect(sshHostOfRemote('https://github.com/o/r')).toBeUndefined();
    expect(sshHostOfRemote('/srv/x')).toBeUndefined();
  });
});

describe('stripRepoUrlCredentials', () => {
  it('drops an http(s) userinfo entirely', () => {
    expect(stripRepoUrlCredentials('https://user:ghp_secret@github.com/acme/widgets.git')).toBe(
      'https://github.com/acme/widgets.git',
    );
    expect(stripRepoUrlCredentials('http://x-access-token:t0k@git.example.com/a/b')).toBe(
      'http://git.example.com/a/b',
    );
    expect(stripRepoUrlCredentials('https://token@github.com/acme/widgets')).toBe(
      'https://github.com/acme/widgets',
    );
  });

  it('keeps an ssh user and drops only its password', () => {
    expect(stripRepoUrlCredentials('ssh://git@github.com:22/acme/widgets')).toBe(
      'ssh://git@github.com:22/acme/widgets',
    );
    expect(stripRepoUrlCredentials('ssh://git:pw@github.com/acme/widgets')).toBe(
      'ssh://git@github.com/acme/widgets',
    );
  });

  it('leaves the scp form, a plain URL and a path alone', () => {
    for (const u of [
      'git@github.com:acme/widgets.git',
      'https://github.com/acme/widgets',
      '/srv/git/widgets.git',
    ]) {
      expect(stripRepoUrlCredentials(u)).toBe(u);
    }
  });

  it('never changes the repo key', () => {
    const raw = 'https://user:ghp_secret@github.com/acme/widgets.git';
    expect(repoKey(stripRepoUrlCredentials(raw))).toBe(repoKey(raw));
  });
});
