/**
 * "Is this agy token file a real login?" The file is
 * `{token: {access_token, refresh_token, expiry, ...}, auth_method, ...}`; a
 * login can only be renewed with its refresh token, so that is the test.
 */

import { readFile } from 'node:fs/promises';

export async function antigravityTokenIsReal(path: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      token?: { refresh_token?: unknown };
    };
    const rt = parsed.token?.refresh_token;
    return typeof rt === 'string' && rt.length > 0;
  } catch {
    return false;
  }
}
