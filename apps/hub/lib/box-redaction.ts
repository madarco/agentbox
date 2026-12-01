// What a caller below admin must not receive in a Box payload: URLs that carry
// a credential. Applied where boxes leave the hub (`GET /api/v1/boxes`,
// `GET /api/v1/boxes/:id`, the dashboard's server-rendered state); an admin or
// owner, and every non-user actor, gets the payload unchanged.
//
// - `vncUrl`: the noVNC link with the VNC password in its query (keyboard and
//   mouse control of the box, which is admin-only: lib/access-policy.ts).
// - `previewUrls`: token-authed preview URLs of a cloud box.
// - `originUrl`: only its userinfo (`https://user:token@host/...`).
//
// `webUrl` stays: a member opens a box's web page.
import type { Box } from './boxes/types';
import { isRoleHigherOrEqual, type MemberRole } from './permissions';

/** `https://user:token@host/x` -> `https://host/x`; anything unparseable is returned as is. */
export function stripUserinfo(url: string): string {
  try {
    const u = new URL(url);
    if (!u.username && !u.password) return url;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return url;
  }
}

export function redactBoxForRole<T extends Box>(box: T, role: MemberRole): T {
  if (isRoleHigherOrEqual(role, 'admin')) return box;
  const { previewUrls: _previewUrls, ...rest } = box;
  return {
    ...rest,
    vncUrl: box.vncUrl === undefined ? undefined : null,
    ...(typeof box.originUrl === 'string' ? { originUrl: stripUserinfo(box.originUrl) } : {}),
  } as T;
}

export function redactBoxesForRole<T extends Box>(boxes: T[], role: MemberRole): T[] {
  return isRoleHigherOrEqual(role, 'admin') ? boxes : boxes.map((b) => redactBoxForRole(b, role));
}
