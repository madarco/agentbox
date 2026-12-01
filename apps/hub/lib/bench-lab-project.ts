// The project every lab benchmark box is built from (docs/bench-lab-plan.md,
// Phase 1): a hub-owned git repo with one commit and an `agentbox.yaml` that
// declares nothing, so no boot build runs and every measurement is of a quiet
// box. Registered as a project, so `hub.create` takes the file-queue path with a
// local folder: docker builds a worktree, the clouds seed from a git bundle, and
// no repo host or token is involved.
import { STATE_DIR } from '@agentbox/config';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const AGENTBOX_YAML = `# AgentBox lab benchmark project (docs/bench-lab-plan.md). Declares no tasks
# or services on purpose: a boot build would make every lab box a busy one.
`;

const README = `# AgentBox lab benchmark

Created by the AgentBox hub for its lab benchmark runs. Each run creates a box
from this folder, runs one short agent turn, measures the box and destroys it.
Nothing here is edited by the runs; deleting the folder is safe (the hub
recreates it).
`;

/** The lab project's folder on this machine, under the hub's state dir. */
const LAB_PROJECT_DIR = path.join(STATE_DIR, 'hub', 'bench-lab', 'project');
const LAB_PROJECT_SUFFIX = '/.agentbox/hub/bench-lab/project';

/**
 * Is `dir` a hub's lab folder, this one's or another machine's (a lab box a PC
 * registered here)? It is a project only so that a create can build from it, so
 * it is never listed as one.
 */
export function isLabProjectDir(dir: string): boolean {
  return dir === LAB_PROJECT_DIR || dir.endsWith(LAB_PROJECT_SUFFIX);
}

/** Make the lab project folder if it is missing; its path. */
export async function ensureLabProjectDir(root: string): Promise<string> {
  const dir = path.join(root, 'project');
  if (existsSync(path.join(dir, '.git')) && existsSync(path.join(dir, 'agentbox.yaml'))) {
    return dir;
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'agentbox.yaml'), AGENTBOX_YAML);
  await writeFile(path.join(dir, 'README.md'), README);
  await writeFile(path.join(dir, '.gitignore'), '.agentbox/\n');
  const git = (...args: string[]) => run('git', args, { cwd: dir });
  if (!existsSync(path.join(dir, '.git'))) await git('init', '-q', '-b', 'main');
  await git('add', '-A');
  // A fixed identity: the hub machine may have no git user configured.
  await run(
    'git',
    [
      '-c',
      'user.name=AgentBox lab',
      '-c',
      'user.email=lab@agent-box.sh',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'lab benchmark project',
    ],
    { cwd: dir },
  );
  return dir;
}
