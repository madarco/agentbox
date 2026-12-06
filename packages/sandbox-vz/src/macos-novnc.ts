/**
 * noVNC against macOS Screen Sharing. The server offers `[30, 33, 36, 2, 35]` and noVNC 1.6
 * takes the first type it supports in the server's order, which is 30 (Apple DH): that asks for
 * a macOS account name and password, so the viewer stops at a credentials form although the URL
 * carries the box's VNC password [T]. This makes the guest's noVNC pick classic VNC auth (2)
 * whenever the server offers it and no username was given, which is the per-box password the
 * hub already puts in the viewer URL.
 *
 * Applied to the box's own disk at boot (create and cold start), so boxes from a base baked
 * before this fix get it too. Idempotent: the patched line no longer matches.
 */
const RFB_JS = '/usr/local/share/novnc/core/rfb.js';
const ORIGINAL = '            for (let type of types) {';
const PATCHED =
  '            for (let type of (types.includes(2) && !(this._rfbCredentials && this._rfbCredentials.username) ? [2] : types)) {';

function sedEscape(s: string): string {
  return s.replace(/[\\/&.[\]*^$]/g, '\\$&');
}

const MARKER = '_rfbCredentials.username) ? [2] : types';

/**
 * The guest command (run as the box user, sudo for the root-owned file). Exit 0 when done or
 * already done; otherwise exit 1 with the reason on stderr, which the boot log shows. The edit is
 * checked afterwards, because a noVNC whose line differs would leave sed matching nothing.
 */
export function macosNovncAuthPatchCommand(file: string = RFB_JS): string {
  const expr = `s/^${sedEscape(ORIGINAL)}$/${PATCHED.replace(/[\\/&]/g, '\\$&')}/`;
  return [
    `test -f ${file} || { echo 'no noVNC at ${file}' >&2; exit 1; }`,
    `grep -qF '${MARKER}' ${file} && exit 0`,
    `sudo -n sed -i '' '${expr}' ${file} || exit 1`,
    `grep -qF '${MARKER}' ${file} || { echo 'the security-type loop in ${file} has changed; noVNC was left as it is' >&2; exit 1; }`,
  ].join('\n');
}

export const MACOS_NOVNC_RFB_JS = RFB_JS;
