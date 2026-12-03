// What a caller below admin must not receive: URLs that carry a credential.
// Applied where the data leaves the hub (`GET /api/v1/boxes`, `/boxes/:id`,
// `/projects`, `/workspaces`, `/workspaces/:id`, `/history/host`, `/activity`, their RPC
// twins, and the dashboard's server-rendered state); an admin or owner, and
// every non-user actor, gets the payload unchanged.
//
// A repo URL keeps its host and path and loses its userinfo
// (`https://user:token@host/...`) everywhere: a box's `originUrl`, a project's
// `originUrl`, a workspace project's and a host project's `repoUrl`.
//
// - `vncUrl`: the noVNC link with the VNC password in its query (keyboard and
//   mouse control of the box, which is admin-only: lib/access-policy.ts).
// - `previewUrls`: token-authed preview URLs of a cloud box.
// - `originUrl`: only its userinfo.
//
// `webUrl` stays: a member opens a box's web page.
import type { Box } from './boxes/types';
import { isRoleHigherOrEqual, type MemberRole } from './permissions';

/**
 * `https://user:token@host/x` -> `https://host/x`. The bare login of an ssh URL
 * (`ssh://git@host/x`) is no secret and stays; anything unparseable is returned
 * as is.
 */
export function stripUserinfo(url: string): string {
  try {
    const u = new URL(url);
    if (!u.password && (!u.username || !/^https?:$/.test(u.protocol))) return url;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return url;
  }
}

export function redactBoxForRole<T extends Box>(box: T, role: MemberRole): T {
  if (isRoleHigherOrEqual(role, 'admin')) return box;
  const out: T = {
    ...box,
    vncUrl: box.vncUrl === undefined ? undefined : null,
    ...(typeof box.originUrl === 'string' ? { originUrl: stripUserinfo(box.originUrl) } : {}),
  };
  delete out.previewUrls;
  return out;
}

export function redactBoxesForRole<T extends Box>(boxes: T[], role: MemberRole): T[] {
  return isRoleHigherOrEqual(role, 'admin') ? boxes : boxes.map((b) => redactBoxForRole(b, role));
}

function stripField<T, K extends keyof T>(row: T, key: K): T {
  const v = row[key];
  return typeof v === 'string' ? { ...row, [key]: stripUserinfo(v) } : row;
}

/**
 * Projects (`HubState.projects`, `GET /projects`): `originUrl`, and each repo URL
 * of a multi-repo project, without userinfo.
 */
export function redactProjectsForRole<
  T extends { originUrl?: string | null; repos?: ReadonlyArray<{ url: string }> },
>(projects: T[], role: MemberRole): T[] {
  if (isRoleHigherOrEqual(role, 'admin')) return projects;
  return projects.map((p) => {
    const out = stripField(p, 'originUrl');
    return p.repos
      ? { ...out, repos: p.repos.map((r) => ({ ...r, url: stripUserinfo(r.url) })) }
      : out;
  });
}

/** A workspace (`GET /workspaces[/:id]`, `HubState.workspaces`): each project's `repoUrl`. */
export function redactWorkspaceForRole<T extends { projects: ReadonlyArray<{ repoUrl?: string }> }>(
  workspace: T,
  role: MemberRole,
): T {
  if (isRoleHigherOrEqual(role, 'admin')) return workspace;
  return { ...workspace, projects: workspace.projects.map((p) => stripField(p, 'repoUrl')) };
}

export function redactWorkspacesForRole<
  T extends { projects: ReadonlyArray<{ repoUrl?: string }> },
>(workspaces: T[], role: MemberRole): T[] {
  if (isRoleHigherOrEqual(role, 'admin')) return workspaces;
  return workspaces.map((w) => redactWorkspaceForRole(w, role));
}

/** `GET /history/host`: each host project's `repoUrl`. */
export function redactHostProjectsForRole<
  T extends { projects?: ReadonlyArray<{ repoUrl?: string }> },
>(view: T, role: MemberRole): T {
  if (isRoleHigherOrEqual(role, 'admin') || !view.projects) return view;
  return { ...view, projects: view.projects.map((p) => stripField(p, 'repoUrl')) };
}

/** Activity events (`GET /activity`): `repoUrl` without userinfo. */
export function redactRepoUrlsForRole<T extends { repoUrl?: string }>(
  rows: T[],
  role: MemberRole,
): T[] {
  if (isRoleHigherOrEqual(role, 'admin')) return rows;
  return rows.map((r) => stripField(r, 'repoUrl'));
}

/**
 * The dashboard's server-rendered state (`app/(dashboard)/layout.tsx`): the
 * boxes, projects and workspaces it serializes into every page.
 */
export function redactHubStateForRole<
  T extends {
    boxes: Box[];
    projects: Array<{ originUrl?: string | null }>;
    workspaces: Array<{ projects: ReadonlyArray<{ repoUrl?: string }> }>;
  },
>(state: T, role: MemberRole): T {
  if (isRoleHigherOrEqual(role, 'admin')) return state;
  return {
    ...state,
    boxes: redactBoxesForRole(state.boxes, role),
    projects: redactProjectsForRole(state.projects, role),
    workspaces: redactWorkspacesForRole(state.workspaces, role),
  };
}
