'use server';

import type { TenantScope } from '@agentbox/core';
import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { isRoleHigherOrEqual } from '../../../lib/permissions';
import { scopeFromHeaders } from '../../../lib/request-scope';
import type {
  ActionResult,
  BoxOpResult,
  BranchList,
  BrowseDirResult,
  CreateBoxInput,
  CreateBoxResult,
  CreateProjectInput,
  HubBackend,
  ProjectResult,
} from '../../../lib/boxes/backend-types';

// Thin server actions. The lifecycle work runs in the Node-only backend on
// globalThis (set by the custom server); here we just dispatch and revalidate.

/**
 * The backend, for an admin or owner; otherwise the refusal to show. Every
 * action here writes or reads the hub host (the folder picker), so none is a
 * member's. proxy.ts refuses a member's server action first; this holds for an
 * action that reaches here some other way.
 */
async function adminBackend(): Promise<HubBackend | string> {
  const { role } = scopeFromHeaders(new Headers(await headers()));
  if (!isRoleHigherOrEqual(role, 'admin')) return 'this needs the Admin role in the organization';
  return globalThis.__AGENTBOX_HUB_BACKEND ?? 'hub backend unavailable (run the hub server)';
}

/** {@link adminBackend}, for an action on box `id` of the caller's organization. */
async function adminBackendForBox(id: string): Promise<HubBackend | string> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return backend;
  return (await backend.boxInOrganization(id, await callerTenant()))
    ? backend
    : `box ${id} not found`;
}

async function callerTenant(): Promise<TenantScope> {
  const { organizationId, teamId } = scopeFromHeaders(new Headers(await headers()));
  return { organizationId, teamId };
}

async function dispatch(
  op: 'pause' | 'resume' | 'stop' | 'destroy',
  id: string,
): Promise<ActionResult> {
  const backend = await adminBackendForBox(id);
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend[op](id);
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

export async function pauseBoxAction(id: string): Promise<ActionResult> {
  return dispatch('pause', id);
}
export async function resumeBoxAction(id: string): Promise<ActionResult> {
  return dispatch('resume', id);
}
export async function stopBoxAction(id: string): Promise<ActionResult> {
  return dispatch('stop', id);
}
export async function destroyBoxAction(id: string): Promise<ActionResult> {
  return dispatch('destroy', id);
}

// Rename a box: set its cosmetic display label (empty string clears it). Pure
// state — the container/branch/URL are untouched.
export async function renameBoxAction(id: string, displayName: string): Promise<ActionResult> {
  const backend = await adminBackendForBox(id);
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend.rename(id, displayName);
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

// Enqueue a background create job for a registered project. Returns the jobId so
// the UI can stream the per-job log; the box appears as `creating` immediately.
export async function createBoxAction(input: CreateBoxInput): Promise<CreateBoxResult> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend.create(input, undefined, await callerTenant());
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

// Read-only: list a project's branches for the create-box base-branch picker.
// No revalidate (nothing mutates).
export async function listBranchesAction(projectId: string): Promise<BranchList> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return { ok: false, error: backend };
  return backend.listBranches(projectId);
}

// Register a folder (absolute path) as a project so boxes can be created in it.
export async function addProjectAction(absPath: string): Promise<ProjectResult> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend.addProject(absPath);
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

// Create `<parent>/<name>` (empty, or `git: true` for a fresh repo) and register
// it — the "I have no workspace yet" path, e.g. hosting a service bot.
export async function createProjectAction(input: CreateProjectInput): Promise<ProjectResult> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend.createProject(input);
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

// Unregister a project (by id) from the hub. The backend refuses if it still has
// boxes; on success the project drops off the dashboard + sidebar.
export async function removeProjectAction(projectId: string): Promise<ActionResult> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend.removeProject(projectId);
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

// Read-only: list a directory on the hub host for the folder picker. No
// revalidate (nothing mutates).
export async function browseDirAction(dir?: string): Promise<BrowseDirResult> {
  const backend = await adminBackend();
  if (typeof backend === 'string') return { ok: false, error: backend };
  return backend.browseDir(dir);
}

// ── box git + service mutations (thin, over the same backend the REST API uses) ──
// revalidate on success so a branch change / restart is reflected in the next
// dashboard snapshot; the git + services panels also refresh via their own fetch.
async function opDispatch(
  id: string,
  fn: (backend: HubBackend) => Promise<BoxOpResult>,
): Promise<BoxOpResult> {
  const backend = await adminBackendForBox(id);
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await fn(backend);
  if (res.ok) revalidatePath('/', 'layout');
  return res;
}

export async function gitCheckoutAction(id: string, branch: string): Promise<BoxOpResult> {
  return opDispatch(id, (b) => b.gitCheckout(id, branch));
}
export async function gitBranchAction(
  id: string,
  name: string,
  from?: string,
): Promise<BoxOpResult> {
  return opDispatch(id, (b) => b.gitNewBranch(id, { name, from }));
}
export async function gitPushAction(
  id: string,
  input?: { remote?: string; force?: boolean },
): Promise<BoxOpResult> {
  return opDispatch(id, (b) => b.gitPush(id, input));
}
export async function gitPullAction(
  id: string,
  input?: { remote?: string; ffOnly?: boolean },
): Promise<BoxOpResult> {
  return opDispatch(id, (b) => b.gitPull(id, input));
}
export async function gitPushHostAction(
  id: string,
  input?: { as?: string; force?: boolean },
): Promise<BoxOpResult> {
  return opDispatch(id, (b) => b.gitPushHost(id, input));
}
export async function restartServiceAction(id: string, name?: string): Promise<ActionResult> {
  const backend = await adminBackendForBox(id);
  if (typeof backend === 'string') return { ok: false, error: backend };
  const res = await backend.restartService(id, name);
  if (res.ok) revalidatePath('/', 'layout');
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}
