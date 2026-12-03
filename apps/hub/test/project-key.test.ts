import { describe, expect, it } from 'vitest';
import { projectBaseName } from '@agentbox/config';
import { workspaceProjectId, workspaceProjectIds } from '@agentbox/relay';
import {
  HUB_WORKER_CLONE_PREFIX,
  deriveRepoLabel,
  isHubWorkerClone,
  isLabRegistration,
  registrationNameSource,
  registrationProjectKey,
} from '../app/(projects)/lib/project-key';

const CLONE = `/tmp/${HUB_WORKER_CLONE_PREFIX}f9d4a8ab-e57d-428c-9464-f5eca4bef594`;

describe('isHubWorkerClone', () => {
  it('recognizes the control box per-job checkout', () => {
    expect(isHubWorkerClone(CLONE)).toBe(true);
  });

  it('leaves a real project folder alone', () => {
    expect(isHubWorkerClone('/Users/marco/Projects/agentbox-test-repo')).toBe(false);
    // A folder that merely lives in /tmp is still a folder.
    expect(isHubWorkerClone('/tmp/my-scratch-repo')).toBe(false);
  });
});

describe('registrationProjectKey', () => {
  const repoReg = {
    name: 'wispy-fox',
    originUrl: 'https://github.com/madarco/agentbox-test-repo.git',
    projectSlug: 'madarco__agentbox-test-repo',
  };

  it('groups a PC box by its host folder', () => {
    const k = registrationProjectKey({
      ...repoReg,
      worktrees: [{ hostMainRepo: '/Users/marco/Projects/agentbox-test-repo' }],
    });
    expect(k.repo).toBe('agentbox-test-repo');
  });

  // The bug: the control box records its throwaway clone as `hostMainRepo`, so
  // grouping by it named the card after a directory that is already deleted —
  // and made the card vanish with the box that produced it.
  it('ignores a worker clone and groups by the repo instead', () => {
    const k = registrationProjectKey({ ...repoReg, worktrees: [{ hostMainRepo: CLONE }] });
    expect(k.repo).toBe('madarco/agentbox-test-repo');
    expect(k.repo).not.toContain(HUB_WORKER_CLONE_PREFIX);
  });

  // Two boxes of the same repo, built by different create jobs, must land on ONE
  // card — otherwise every create still spawns its own project.
  it('gives every box of a repo the same id, whatever job built it', () => {
    const a = registrationProjectKey({ ...repoReg, worktrees: [{ hostMainRepo: `${CLONE}-a` }] });
    const b = registrationProjectKey({
      ...repoReg,
      worktrees: [{ hostMainRepo: `/tmp/${HUB_WORKER_CLONE_PREFIX}totally-different-job` }],
    });
    expect(a.id).toBe(b.id);
  });

  it('keys on the slug, so two owners of the same repo name stay apart', () => {
    const mine = registrationProjectKey({
      name: 'x',
      projectSlug: 'madarco__app',
      originUrl: 'https://github.com/madarco/app.git',
      worktrees: [{ hostMainRepo: CLONE }],
    });
    const theirs = registrationProjectKey({
      name: 'y',
      projectSlug: 'acme__app',
      originUrl: 'https://github.com/acme/app.git',
      worktrees: [{ hostMainRepo: CLONE }],
    });
    expect(mine.id).not.toBe(theirs.id);
  });

  // The join that was broken: the workspace hashed the NORMALISED origin and the
  // registration hashed the slug, so a Store-only box's project id was never in
  // its own workspace's ids and `wsByProject` / `box-prs` missed it.
  it('gives a registration the project id its workspace lists for that repo', () => {
    const repoUrl = 'git@github.com:madarco/agentbox-test-repo.git';
    const project = {
      id: workspaceProjectId('pc', '/Users/marco/Projects/agentbox-test-repo', repoUrl),
      name: 'agentbox-test-repo',
      repoUrl,
    };
    const ws = {
      projects: [project],
      hosts: {
        pc: {
          root: '/Users/marco/Projects',
          projectRoots: { [project.id]: '/Users/marco/Projects/agentbox-test-repo' },
          seenAt: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    const key = registrationProjectKey({
      name: 'wispy-fox',
      // The https spelling, from a control box that never cloned it.
      originUrl: 'https://github.com/madarco/agentbox-test-repo',
      projectSlug: 'madarco__agentbox-test-repo',
      worktrees: [{ hostMainRepo: CLONE }],
    });
    expect(workspaceProjectIds(ws, 'vps')).toContain(key.id);
    expect(workspaceProjectIds(ws, 'pc')).toContain(key.id);
  });

  it('falls back to the box name when there is no repo identity at all', () => {
    const k = registrationProjectKey({ name: 'lonely-box', worktrees: [{ hostMainRepo: CLONE }] });
    expect(k.repo).toBe('lonely-box');
  });
});

describe('deriveRepoLabel', () => {
  it('reads owner/repo from https and ssh remotes', () => {
    expect(deriveRepoLabel('https://github.com/madarco/agentbox.git')).toBe('madarco/agentbox');
    expect(deriveRepoLabel('git@github.com:madarco/agentbox.git')).toBe('madarco/agentbox');
  });

  it('passes an unrecognizable remote through', () => {
    expect(deriveRepoLabel('weird')).toBe('weird');
  });
});

describe('the /workspace a PC sends for a box it adopted with no checkout', () => {
  const adopted = {
    name: 'wispy-fox',
    originUrl: 'https://github.com/o/r.git',
    worktrees: [{ hostMainRepo: '/workspace' }],
  };

  it('is the path inside the box, so the repo keys and names the project', () => {
    const reg = { ...adopted, backend: 'e2b' };
    const onHub = { ...adopted, backend: 'e2b', worktrees: [{ hostMainRepo: CLONE }] };
    expect(registrationProjectKey(reg)).toEqual(registrationProjectKey(onHub));
    expect(projectBaseName(registrationNameSource(reg))).toBe('o/r');
  });

  it('groups by repo even when an older CLI stamped it as the origin folder', () => {
    const stamped = { ...adopted, backend: 'e2b', originFolder: '/workspace' };
    expect(projectBaseName(registrationNameSource(stamped))).toBe('o/r');
  });

  it('stays a folder for a docker box', () => {
    expect(projectBaseName(registrationNameSource({ ...adopted, backend: 'docker' }))).toBe(
      'workspace',
    );
  });
});

describe('a lab box registered by another machine', () => {
  it('is recognised, and named after the lab rather than its `project` folder', () => {
    const reg = {
      name: 'lab-1',
      worktrees: [{ hostMainRepo: '/Users/u/.agentbox/hub/bench-lab/project' }],
    };
    expect(isLabRegistration(reg)).toBe(true);
    expect(projectBaseName(registrationNameSource(reg))).toBe('bench-lab');
    expect(isLabRegistration({ name: 'b', worktrees: [{ hostMainRepo: '/u/app/project' }] })).toBe(
      false,
    );
  });
});
