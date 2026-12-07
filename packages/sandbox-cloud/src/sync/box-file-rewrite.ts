/**
 * Read one file in a cloud box, rewrite it on the host, write it back. Used at
 * create by agents whose config a base baked before boxes stopped receiving
 * the host's MCP servers may still carry (docs/mcp-servers-plan.md, Phase 1):
 * the rewrite runs here, so a base that ships an older ctl is cleaned too.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudBackend, CloudHandle } from '@agentbox/core';

function shellSingle(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export type BoxFileRewriteOutcome = 'rewritten' | 'unchanged' | 'missing' | 'failed';

/**
 * `rewrite` gets the file's text and returns the new text, or null to leave it.
 * Best-effort: never throws, and a failed write leaves the box's file as it was
 * (the new text is moved into place only once it is fully there).
 */
export async function rewriteBoxFile(
  backend: CloudBackend,
  handle: CloudHandle,
  path: string,
  rewrite: (text: string) => string | null,
): Promise<BoxFileRewriteOutcome> {
  const q = shellSingle(path);
  try {
    // base64, so the text survives any transport's output handling byte for byte.
    const read = await backend.exec(handle, `[ -f ${q} ] || exit 3; base64 < ${q} | tr -d '\\n'`);
    if (read.exitCode === 3) return 'missing';
    if (read.exitCode !== 0) return 'failed';
    const text = Buffer.from(read.stdout.trim(), 'base64').toString('utf8');
    const next = rewrite(text);
    if (next === null || next === text) return 'unchanged';
    const dir = await mkdtemp(join(tmpdir(), 'agentbox-box-file-'));
    try {
      const local = join(dir, 'file');
      await writeFile(local, next);
      const remote = `/tmp/agentbox-rewrite-${String(process.pid)}-${String(Date.now())}`;
      await backend.uploadFile(handle, local, remote);
      const tmp = shellSingle(`${path}.agentbox-tmp`);
      const done = await backend.exec(
        handle,
        // Only a fully written copy replaces the file: a failed `cat` leaves
        // the box's config as it was.
        `if cat ${shellSingle(remote)} > ${tmp}; then ` +
          `chmod --reference=${q} ${tmp} 2>/dev/null; mv ${tmp} ${q}; rc=$?; ` +
          `else rc=1; rm -f ${tmp}; fi; rm -f ${shellSingle(remote)}; exit $rc`,
      );
      return done.exitCode === 0 ? 'rewritten' : 'failed';
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } catch {
    return 'failed';
  }
}
