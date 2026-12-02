import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { boxSh, createBox, destroyBoxes } from '../lib/box.js';
import { E2E_WORK } from '../lib/env.js';
import { ab, poll } from '../lib/exec.js';
import {
  TEST_REPO,
  TEST_REPO_2,
  branchHeadMessage,
  cloneTestRepo,
  closePr,
  defaultBranchSha,
  gitIn,
  prForHead,
  repoUrl,
} from '../lib/github.js';
import { hubBox, snapshot } from '../lib/hub.js';
import type { Ctx, ScenarioDef } from '../lib/runner.js';

/** The two folders under /workspace: `app` (TEST_REPO, the primary by name) and `lib` (TEST_REPO_2). */
const APP = 'app';
const LIB = 'lib';
const API_PORT = 4101;
const WEB_PORT = 4102;

interface S9Vars {
  /** The folder of clones (step 1); outside the monorepo, see `workDir`. */
  folder: string;
  /** Host HEAD of each clone when the box was created. */
  heads: Record<string, string>;
  /** The commit subject step 1 pushed from each repo. */
  subjects: Record<string, string>;
  checkpoint: string;
}
const v = (ctx: Ctx) => ctx.vars as unknown as S9Vars;

interface BoxRepo {
  path: string;
  repoKey?: string;
  branch: string;
  primary?: boolean;
  pr?: { repo: string; number: number; state: string };
}

/**
 * Fixtures live under the e2e work root, not the run dir: the run dir is inside the
 * agentbox checkout, and a folder of clones there is itself inside a git repo, which
 * neither the folder scan nor the checkouts registry should ever see.
 */
function workDir(ctx: Ctx, name: string): string {
  const d = join(E2E_WORK, ctx.opts.runId, ctx.target.slug, ctx.scenario, name);
  mkdirSync(d, { recursive: true });
  return d;
}

/** A tiny HTTP service that answers with its own cwd, so the check proves which folder it ran in. */
function cwdServer(port: number): string {
  return `node -e 'require("http").createServer((q, s) => s.end(process.cwd())).listen(${String(port)})'`;
}

async function inBox(ctx: Ctx, box: string, script: string): Promise<string> {
  return (await boxSh(ctx, box, script)).stdout.trim();
}

/** The branch and HEAD of the repo at /workspace/<path> (`.` for /workspace itself). */
async function repoAt(
  ctx: Ctx,
  box: string,
  path: string,
): Promise<{ branch: string; head: string }> {
  const out = await inBox(
    ctx,
    box,
    `git -C ${path} rev-parse --abbrev-ref HEAD && git -C ${path} rev-parse HEAD`,
  );
  const [branch = '', head = ''] = out.split('\n').map((l) => l.trim());
  return { branch, head };
}

async function expectRepo(
  ctx: Ctx,
  box: string,
  path: string,
  want: { branch: string; head?: string },
): Promise<void> {
  const got = await repoAt(ctx, box, path);
  if (got.branch !== want.branch)
    throw new Error(`${box}: /workspace/${path} is on "${got.branch}", want "${want.branch}"`);
  if (want.head && got.head !== want.head)
    throw new Error(`${box}: /workspace/${path} HEAD is ${got.head}, want ${want.head}`);
}

/** Commit one file in /workspace/<path> inside the box. */
async function commitInBox(ctx: Ctx, box: string, path: string, subject: string): Promise<void> {
  await boxSh(
    ctx,
    box,
    [
      `cd ${path}`,
      `printf '%s\\n' '${subject}' > e2e-s9.txt`,
      'git add e2e-s9.txt',
      `git -c user.name=agentbox-e2e -c user.email=e2e@agentbox.invalid commit -qm '${subject}'`,
    ].join(' && '),
  );
}

async function expectBranchHead(
  ctx: Ctx,
  repo: string,
  branch: string,
  subject: string,
): Promise<void> {
  const msg = await branchHeadMessage(branch, ctx.log, repo);
  if (msg?.split('\n')[0]?.trim() !== subject)
    throw new Error(`${repo} branch ${branch} head is "${msg ?? '(missing)'}", want "${subject}"`);
}

/** The second repo's own agentbox.yaml, committed in the host clone only (never pushed by itself). */
async function addLibConfig(ctx: Ctx, lib: string): Promise<void> {
  writeFileSync(
    join(lib, 'agentbox.yaml'),
    [
      'services:',
      '  web:',
      `    command: ${JSON.stringify(cwdServer(WEB_PORT))}`,
      '    ready_when:',
      `      port: ${String(WEB_PORT)}`,
      '',
    ].join('\n'),
  );
  await gitIn(lib, ['add', 'agentbox.yaml'], ctx.log);
  await gitIn(
    lib,
    [
      '-c',
      'user.name=agentbox-e2e',
      '-c',
      'user.email=e2e@agentbox.invalid',
      'commit',
      '-qm',
      'e2e: lib agentbox.yaml',
    ],
    ctx.log,
  );
}

/** A container folder whose `repos:` names TEST_REPO (cloned at `app`) and TEST_REPO_2 (never cloned). */
async function neverClonedFolder(ctx: Ctx): Promise<string> {
  const folder = workDir(ctx, 'never-cloned');
  await cloneTestRepo(join(folder, APP), ctx.log);
  writeFileSync(
    join(folder, 'agentbox.yaml'),
    [
      'repos:',
      `  - url: ${repoUrl(TEST_REPO)}`,
      `    path: ${APP}`,
      '    primary: true',
      `  - url: ${repoUrl(TEST_REPO_2)}`,
      `    path: ${LIB}`,
      '',
    ].join('\n'),
  );
  return folder;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

export const s9: ScenarioDef = {
  id: 's9',
  title: 'Multi-repo boxes',
  covers: ['MREPO-001', 'MREPO-002', 'MREPO-003', 'MREPO-004', 'MREPO-005'],
  // The step-1 box lives for the whole scenario; every other step's box is destroyed
  // before the next step creates one.
  boxes: 2,
  steps: [
    {
      name: 'a folder of two clones becomes one box with both repos on its branch',
      covers: ['MREPO-001'],
      fn: async (ctx) => {
        const folder = workDir(ctx, 'folder');
        await cloneTestRepo(join(folder, APP), ctx.log);
        await cloneTestRepo(join(folder, LIB), ctx.log, TEST_REPO_2);
        await addLibConfig(ctx, join(folder, LIB));
        // One service declared here with `cwd:`, the other pulled in from lib's own file.
        writeFileSync(
          join(folder, 'agentbox.yaml'),
          [
            'include:',
            `  - ${LIB}/agentbox.yaml`,
            'services:',
            '  api:',
            `    cwd: ${APP}`,
            `    command: ${JSON.stringify(cwdServer(API_PORT))}`,
            '    ready_when:',
            `      port: ${String(API_PORT)}`,
            '',
          ].join('\n'),
        );
        writeFileSync(join(folder, 'notes.md'), 'loose file next to the clones\n');
        const heads: Record<string, string> = {
          [APP]: await gitIn(join(folder, APP), ['rev-parse', 'HEAD'], ctx.log),
          [LIB]: await gitIn(join(folder, LIB), ['rev-parse', 'HEAD'], ctx.log),
        };
        Object.assign(ctx.vars, {
          folder,
          heads,
          subjects: {},
          checkpoint: `${ctx.box()}-ck`,
        } satisfies S9Vars);

        await createBox(ctx, ctx.box(), folder);
        const branch = `agentbox/${ctx.box()}`;
        for (const p of [APP, LIB]) await expectRepo(ctx, ctx.box(), p, { branch, head: heads[p] });
        // The folder layout: /workspace is not a repo, the loose files are plain files.
        const top = await inBox(
          ctx,
          ctx.box(),
          `test -e .git && echo has-git; cat notes.md; test -f agentbox.yaml && echo has-yaml`,
        );
        if (top.includes('has-git'))
          throw new Error('/workspace is a git repo in a folder of clones');
        if (!top.includes('loose file next to the clones') || !top.includes('has-yaml'))
          throw new Error(`/workspace lacks the folder's loose files:\n${top}`);
      },
    },
    {
      name: 'services from both repos run, each in its own folder',
      covers: ['MREPO-001'],
      fn: async (ctx) => {
        await ab(
          [
            'wait',
            ctx.box(),
            '--units',
            'api',
            `${LIB}:web`,
            '--timeout',
            String(10 * 60_000),
            '-j',
          ],
          { cwd: v(ctx).folder, log: ctx.log, timeoutMs: 11 * 60_000 },
        );
        for (const [port, dir] of [
          [API_PORT, APP],
          [WEB_PORT, LIB],
        ] as const) {
          const body = await poll(
            `the service on :${String(port)}`,
            async () => {
              const r = await boxSh(ctx, ctx.box(), `curl -sf http://127.0.0.1:${String(port)}/`, {
                allowFail: true,
                timeoutMs: 60_000,
              });
              return r.exitCode === 0 ? r.stdout.trim() : undefined;
            },
            { timeoutMs: 120_000, intervalMs: 5000 },
          );
          // A provider may mount /workspace through a symlink, so match the folder's tail.
          if (body !== `/workspace/${dir}` && !body.endsWith(`/${dir}`))
            throw new Error(`:${String(port)} answered "${body}", want "/workspace/${dir}"`);
        }
      },
    },
    {
      name: '`git push` with no `--repo` pushes both repos to their own remotes',
      covers: ['MREPO-001'],
      fn: async (ctx) => {
        const subjects: Record<string, string> = {
          [APP]: `e2e s9 ${ctx.opts.runId} ${ctx.target.slug} ${APP}`,
          [LIB]: `e2e s9 ${ctx.opts.runId} ${ctx.target.slug} ${LIB}`,
        };
        v(ctx).subjects = subjects;
        for (const p of [APP, LIB]) await commitInBox(ctx, ctx.box(), p, subjects[p] ?? '');
        await ab(['git', 'push', ctx.box()], {
          cwd: v(ctx).folder,
          log: ctx.log,
          timeoutMs: 300_000,
        });
        const branch = `agentbox/${ctx.box()}`;
        await expectBranchHead(ctx, TEST_REPO, branch, subjects[APP] ?? '');
        await expectBranchHead(ctx, TEST_REPO_2, branch, subjects[LIB] ?? '');
      },
    },
    {
      name: '`git status` prints one block per repo',
      covers: ['MREPO-001'],
      fn: async (ctx) => {
        const r = await ab(['git', 'status', ctx.box()], { cwd: v(ctx).folder, log: ctx.log });
        const out = r.stdout + r.stderr;
        const missing = [APP, LIB].filter(
          (p) => !new RegExp(`^==> \\S+ \\(/workspace/${p}\\) <==`, 'm').test(out),
        );
        if (missing.length)
          throw new Error(`git status has no block for ${missing.join(', ')}:\n${out}`);
        const blocks = out.match(/^==> .* <==/gm) ?? [];
        if (blocks.length !== 2)
          throw new Error(`git status printed ${String(blocks.length)} blocks, want 2:\n${out}`);
      },
    },
    {
      name: '`git pr create --repo lib` opens the PR on the second repo',
      covers: ['MREPO-001'],
      fn: async (ctx) => {
        const head = `agentbox/${ctx.box()}`;
        await ab(
          [
            'git',
            'pr',
            'create',
            ctx.box(),
            '--repo',
            LIB,
            '--title',
            v(ctx).subjects[LIB] ?? 'e2e s9',
            '--body',
            'Automated AgentBox e2e run (S9). Closed by the run.',
          ],
          { cwd: v(ctx).folder, log: ctx.log, timeoutMs: 180_000 },
        );
        const pr = await prForHead(head, ctx.log, TEST_REPO_2);
        if (pr?.state !== 'OPEN')
          throw new Error(`${TEST_REPO_2}: PR for ${head} is ${pr?.state ?? 'missing'}, want OPEN`);
        const onApp = await prForHead(head, ctx.log, TEST_REPO);
        if (onApp)
          throw new Error(`a PR for ${head} was also opened on ${TEST_REPO}: ${onApp.url}`);
        await closePr(TEST_REPO_2, pr.number, ctx.log);
        const after = await prForHead(head, ctx.log, TEST_REPO_2);
        if (after?.state !== 'CLOSED')
          throw new Error(`PR #${String(pr.number)} is ${after?.state ?? 'missing'} after close`);
        ctx.note(`PR ${pr.url}`);
      },
    },
    {
      name: '`--repo <folder>` adds a checkout from elsewhere to a box made from a repo',
      covers: ['MREPO-002'],
      group: 'repo-flag',
      // A folder source is resolved on this machine; the clouds take the same list
      // through step 1's folder scan and step 3's `repos:`.
      skipOn: (t) => (t.kind === 'docker' ? undefined : 'docker targets only'),
      fn: async (ctx) => {
        const box = ctx.box('f');
        const root = join(workDir(ctx, 'repo-flag'), 'root');
        const second = join(workDir(ctx, 'repo-flag'), 'elsewhere', 'second');
        await cloneTestRepo(root, ctx.log);
        await cloneTestRepo(second, ctx.log, TEST_REPO_2);
        const rootHead = await gitIn(root, ['rev-parse', 'HEAD'], ctx.log);
        const secondHead = await gitIn(second, ['rev-parse', 'HEAD'], ctx.log);

        await createBox(ctx, box, root, ['--repo', `${second}:${LIB}`]);
        const branch = `agentbox/${box}`;
        await expectRepo(ctx, box, '.', { branch, head: rootHead });
        await expectRepo(ctx, box, LIB, { branch, head: secondHead });
        const rootStatus = await inBox(ctx, box, 'git status --porcelain');
        if (new RegExp(`^\\S+\\s+${LIB}/?$`, 'm').test(rootStatus))
          throw new Error(`the root repo sees the extra as untracked:\n${rootStatus}`);

        const subject = `e2e s9 ${ctx.opts.runId} ${ctx.target.slug} repo-flag`;
        await commitInBox(ctx, box, LIB, subject);
        await ab(['git', 'push', box, '--repo', LIB], {
          cwd: root,
          log: ctx.log,
          timeoutMs: 300_000,
        });
        await expectBranchHead(ctx, TEST_REPO_2, branch, subject);
        const onRoot = await branchHeadMessage(branch, ctx.log, TEST_REPO);
        if (onRoot?.split('\n')[0]?.trim() === subject)
          throw new Error(`the extra's commit landed on ${TEST_REPO} ${branch}`);
        await destroyBoxes(ctx, [box]);
      },
    },
    {
      name: '`repos:` naming a repo this PC never cloned: cloned by URL',
      covers: ['MREPO-003'],
      group: 'repos-clone',
      // remote-docker resolves it the same way as a cloud box; the clouds cover it.
      skipOn: (t) => (t.kind === 'cloud' ? undefined : 'cloud targets only'),
      fn: async (ctx) => {
        const box = ctx.box('r');
        const folder = await neverClonedFolder(ctx);
        ctx.trackBox(box);
        const r = await ab(
          ['create', '--provider', ctx.target.providerArg, '-y', '-n', box, '--carry', 'skip'],
          { cwd: folder, log: ctx.log, timeoutMs: 30 * 60_000 },
        );
        const out = r.stdout + r.stderr;
        const cloned = new RegExp(
          `/workspace/${LIB}\\s+cloned from ${escapeRe(repoUrl(TEST_REPO_2))}`,
        );
        if (!cloned.test(out))
          throw new Error(
            `create did not report /workspace/${LIB} as cloned from ${repoUrl(TEST_REPO_2)} (a checkout in the registry?):\n${out.slice(-2000)}`,
          );
        const branch = `agentbox/${box}`;
        await expectRepo(ctx, box, APP, { branch });
        await expectRepo(ctx, box, LIB, {
          branch,
          head: await defaultBranchSha(TEST_REPO_2, ctx.log),
        });

        const subject = `e2e s9 ${ctx.opts.runId} ${ctx.target.slug} repos-clone`;
        await commitInBox(ctx, box, LIB, subject);
        await ab(['git', 'push', box, '--repo', LIB], {
          cwd: folder,
          log: ctx.log,
          timeoutMs: 300_000,
        });
        await expectBranchHead(ctx, TEST_REPO_2, branch, subject);
        await destroyBoxes(ctx, [box]);
      },
    },
    {
      name: '`repos:` naming a repo this PC never cloned: a docker box is refused',
      covers: ['MREPO-003'],
      group: 'repos-clone',
      skipOn: (t) => (t.kind === 'docker' ? undefined : 'docker targets only'),
      fn: async (ctx) => {
        const box = ctx.box('r');
        const folder = await neverClonedFolder(ctx);
        ctx.trackBox(box);
        const r = await ab(
          ['create', '--provider', ctx.target.providerArg, '-y', '-n', box, '--carry', 'skip'],
          { cwd: folder, log: ctx.log, timeoutMs: 10 * 60_000, allowFail: true },
        );
        if (r.exitCode === 0) throw new Error('create exited 0 with a repo docker cannot reach');
        // The documented text (agentbox-yaml.mdx, "repos"), naming the repo by key or URL.
        const msg = new RegExp(
          `docker boxes need a local checkout of (github\\.com/${escapeRe(TEST_REPO_2)}|${escapeRe(repoUrl(TEST_REPO_2))}); clone it or use a cloud provider`,
        );
        if (!msg.test(r.stdout + r.stderr))
          throw new Error(
            `create failed without the documented message:\n${(r.stdout + r.stderr).slice(-2000)}`,
          );
        if (await hubBox(box)) throw new Error(`${box} exists after the refused create`);
      },
    },
    {
      name: 'a checkpoint of the two-repo box restores both repos on the new box branch',
      covers: ['MREPO-004'],
      group: 'checkpoint',
      // A restore puts each repo on the new box's branch at the HOST base ref and keeps
      // only the gitignored warm tree (docs/create-and-checkpoints.md, "Restore"), so the
      // source box's commits are dropped by design; a gitignored marker must survive.
      fn: async (ctx) => {
        const marker = 'e2e-s9-warm.txt';
        const token = (p: string) => `warm ${ctx.opts.runId} ${ctx.target.slug} ${p}`;
        for (const p of [APP, LIB]) {
          await boxSh(
            ctx,
            ctx.box(),
            [
              `cd ${p}`,
              'ex=$(git rev-parse --git-path info/exclude)',
              'mkdir -p "$(dirname "$ex")"',
              `grep -qxF '${marker}' "$ex" 2>/dev/null || printf '%s\\n' '${marker}' >> "$ex"`,
              `printf '%s' '${token(p)}' > ${marker}`,
            ].join(' && '),
          );
          const st = await inBox(
            ctx,
            ctx.box(),
            `git -C ${p} status --porcelain --untracked-files=all`,
          );
          if (st.includes(marker))
            throw new Error(
              `/workspace/${p}/${marker} is not ignored before the checkpoint:\n${st}`,
            );
        }
        await ab(['checkpoint', 'create', ctx.box(), '--name', v(ctx).checkpoint, '-y'], {
          cwd: v(ctx).folder,
          log: ctx.log,
          timeoutMs: 45 * 60_000,
        });
        const box = ctx.box('c');
        await createBox(ctx, box, v(ctx).folder, ['--snapshot', v(ctx).checkpoint]);
        const branch = `agentbox/${box}`;
        for (const p of [APP, LIB]) {
          await expectRepo(ctx, box, p, { branch, head: v(ctx).heads[p] });
          const got = (
            await boxSh(ctx, box, `cat ${p}/${marker}`, { allowFail: true })
          ).stdout.trim();
          if (got !== token(p))
            throw new Error(
              `/workspace/${p}/${marker} in ${box} is "${got}", want "${token(p)}" (the warm tree was not restored)`,
            );
        }
        await destroyBoxes(ctx, [box]);
      },
    },
    {
      name: 'the hub lists both repos of the box, the primary marked; a one-repo box has none',
      covers: ['MREPO-005'],
      group: 'payload',
      fn: async (ctx) => {
        const evidence = join(ctx.dir, 'boxes.json');
        await snapshot(evidence, '/api/v1/boxes');
        ctx.evidence(evidence);
        const b = await hubBox(ctx.box());
        const repos = b?.['repos'] as BoxRepo[] | undefined;
        if (!repos) throw new Error(`${ctx.box()} has no repos in /api/v1/boxes`);
        const paths = repos.map((r) => r.path).sort();
        if (JSON.stringify(paths) !== JSON.stringify([APP, LIB]))
          throw new Error(`repos[] paths are ${JSON.stringify(paths)}, want ["${APP}","${LIB}"]`);
        const primaries = repos.filter((r) => r.primary).map((r) => r.path);
        if (JSON.stringify(primaries) !== JSON.stringify([APP]))
          throw new Error(`primary repos are ${JSON.stringify(primaries)}, want ["${APP}"]`);
        const branch = `agentbox/${ctx.box()}`;
        const off = repos.filter((r) => r.branch !== branch);
        if (off.length) throw new Error(`repos not on ${branch}: ${JSON.stringify(off)}`);
        for (const [path, repo] of [
          [APP, TEST_REPO],
          [LIB, TEST_REPO_2],
        ] as const) {
          const key = repos.find((r) => r.path === path)?.repoKey;
          if (key && !key.endsWith(repo))
            throw new Error(`repos[${path}].repoKey is ${key}, want …${repo}`);
        }

        const single = ctx.box('s');
        const clone = join(workDir(ctx, 'single'), 'repo');
        await cloneTestRepo(clone, ctx.log);
        await createBox(ctx, single, clone);
        const one = await hubBox(single);
        if (!one) throw new Error(`${single} is not listed`);
        if (one['repos'] !== undefined)
          throw new Error(`one-repo box ${single} has repos: ${JSON.stringify(one['repos'])}`);
        await destroyBoxes(ctx, [single]);
      },
    },
  ],
  teardown: async (ctx) => {
    if (v(ctx).checkpoint) {
      await ab(['checkpoint', 'rm', v(ctx).checkpoint, '-y'], {
        cwd: v(ctx).folder,
        log: ctx.log,
        allowFail: true,
        timeoutMs: 600_000,
      });
    }
    // The boxes go before their clones: a docker box's worktrees point into them.
    await destroyBoxes(ctx, ctx.tracked);
    rmSync(join(E2E_WORK, ctx.opts.runId, ctx.target.slug, ctx.scenario), {
      recursive: true,
      force: true,
    });
  },
};
