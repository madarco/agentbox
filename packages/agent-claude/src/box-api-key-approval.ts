/**
 * Pre-approve an `api-key` account's key in a running box, before claude is
 * restarted onto it (an account switch, the subscription move of a reassign).
 *
 * Claude Code asks "Do you want to use this API key?" for a key it has not
 * seen, with No as the default, and then ignores the key: a detached session
 * sits on that question. A box is created with its own account's key approved
 * (`approveAccountApiKey` for docker, `scrubCloudClaudeForAccount` for cloud);
 * a switch onto another key needs the same, in the box's own `_claude.json`,
 * on any provider. Only the key's last 20 characters (what claude stores),
 * uploaded as a 0600 file and deleted after: never on argv.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { findAccount, type BoxRecord, type Provider } from '@agentbox/core';
import { decodePastedSecret, readAccounts, readAccountSecret } from '@agentbox/sandbox-core';
import { API_KEY_APPROVAL_SUFFIX } from './docker-sync.js';

/**
 * Node, not jq: no box image installs jq (a box always has node), so the jq
 * version failed in every box and claude then sat on its "use this API key?"
 * question. Adds the suffix read on stdin to `approved` of the file named in
 * argv[1] (sorted and unique, as before) and drops it from `rejected`, into
 * `<file>.tmp`. A file it cannot parse fails the script rather than being
 * replaced. Double quotes only: it is single-quoted on the command line.
 */
export const APPROVE_KEY_NODE =
  'const fs=require("fs");const f=process.argv[1];const k=fs.readFileSync(0,"utf8");' +
  'const j=JSON.parse(fs.readFileSync(f,"utf8"));' +
  'const r=j.customApiKeyResponses&&typeof j.customApiKeyResponses==="object"?j.customApiKeyResponses:(j.customApiKeyResponses={});' +
  'r.approved=[...new Set([...(Array.isArray(r.approved)?r.approved:[]),k])].sort();' +
  'r.rejected=(Array.isArray(r.rejected)?r.rejected:[]).filter((x)=>x!==k);' +
  'fs.writeFileSync(f+".tmp",JSON.stringify(j,null,2)+"\\n");';

/** The in-box script: add the suffix in `file` to the approved list, then delete `file`. */
export function approveKeyScript(file: string): string {
  const q = `'${file.replace(/'/g, `'\\''`)}'`;
  // An upload can land root-owned (docker cp): read and delete it as root when
  // sudo is there. The suffix reaches node on stdin, never on its argv.
  const asroot = `asroot() { if command -v sudo >/dev/null 2>&1; then sudo -n "$@"; else "$@"; fi; }; `;
  return (
    'set -o pipefail; ' +
    asroot +
    `f="$HOME/.claude/_claude.json"; [ -f "$f" ] || echo '{}' > "$f"; ` +
    `asroot cat ${q} | node -e '${APPROVE_KEY_NODE}' "$f" ` +
    `&& mv "$f.tmp" "$f"; rc=$?; asroot rm -f ${q}; exit $rc`
  );
}

/** True when an approval was written; false for an account that is not an API key. */
export async function approveBoxApiKey(
  provider: Provider,
  box: BoxRecord,
  account: string,
): Promise<boolean> {
  const row = findAccount(await readAccounts(), 'claude', account);
  if (row?.kind !== 'api-key') return false;
  const secret = await readAccountSecret('claude', account);
  const pasted = secret ? decodePastedSecret(secret) : null;
  if (pasted?.kind !== 'api-key') return false;
  if (!provider.uploadPath) throw new Error(`provider ${box.provider} cannot upload files`);
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-claude-key-'));
  const local = join(dir, `.claude-key-${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(local, pasted.token.slice(-API_KEY_APPROVAL_SUFFIX), { mode: 0o600 });
    await chmod(local, 0o600);
    const { finalPath } = await provider.uploadPath(box, [local], '/tmp');
    const remote = finalPath.endsWith(basename(local)) ? finalPath : `/tmp/${basename(local)}`;
    const r = await provider.exec(box, ['bash', '-c', approveKeyScript(remote)], {
      user: 'vscode',
    });
    if ((r.exitCode ?? 0) !== 0) {
      throw new Error(
        `could not approve the ${account} API key in ${box.name} (exit ${String(r.exitCode)}): ${(r.stderr ?? '').trim().slice(0, 200)}`,
      );
    }
    return true;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
