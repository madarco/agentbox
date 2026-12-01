// Launch a box in a host app by re-shelling the installed CLI, which owns the SSH
// alias, deep link and terminal logic. A localhost hub on macOS only.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canOpenInHostApps } from '../../(system)/lib/open-targets';
import type { ActionResult, HubBackend, OpenInApp } from '../../../lib/boxes/backend-types';

const execFileAsync = promisify(execFile);

/**
 * Turn an execFile rejection from a re-shelled `agentbox` command into a
 * human-readable error. The CLI reports failures through clack `log.error`,
 * which lands on stdout wrapped in gutter glyphs and ANSI codes, so prefer
 * stdout over stderr, strip the decoration, and drop empty lines.
 */
function cleanCliError(e: { stderr?: string; stdout?: string; message?: string }): string {
  const raw = e.stdout?.trim() || e.stderr?.trim() || e.message || 'command failed';
  const cleaned = raw
    .replace(/[\u0000-\u001f]+/g, '\n') // ANSI/control bytes (incl. ESC) -> line breaks
    .replace(/\[[0-9;]*m/g, '') // leftover ANSI colour codes
    .split('\n')
    .map((line) => line.replace(/^[^\p{L}\p{N}'"(]+/u, '').trim()) // drop leading gutter glyphs/punct
    .filter((line) => line.length > 0)
    .join(' ');
  return cleaned || 'command failed';
}

export const openInBackend: Pick<HubBackend, 'openIn'> = {
  async openIn(id, app: OpenInApp): Promise<ActionResult> {
    if (!canOpenInHostApps()) {
      return { ok: false, error: 'open-in actions require a local hub running on macOS' };
    }
    const entry = process.env['AGENTBOX_CLI_ENTRY'];
    if (!entry)
      return { ok: false, error: 'hub is missing AGENTBOX_CLI_ENTRY; cannot launch host apps' };
    try {
      // Re-shell `agentbox open <id> --in <app>` (routes vscode -> code, the
      // rest to their host-app launchers). It launches and returns; the timeout
      // guards against a hung launcher, not the app staying open.
      await execFileAsync(process.execPath, [entry, 'open', id, '--in', app], {
        timeout: 20_000,
      });
      return { ok: true };
    } catch (err) {
      // execFile rejects on non-zero exit. The CLI prints its real error via
      // clack (stdout, with gutter glyphs), not stderr — clean that up so the
      // UI shows the reason (e.g. the codex "only Hetzner boxes qualify" gate)
      // rather than execFile's generic "Command failed: node …".
      const e = err as { stderr?: string; stdout?: string; message?: string };
      return { ok: false, error: cleanCliError(e) };
    }
  },
};
