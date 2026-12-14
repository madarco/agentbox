import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageDockerContextFiles } from '../src/prepare.js';
import { resolveDockerContextFilesForDaytona } from '../src/prepared-state.js';
import { resolveDockerfileContext } from '../src/dockerfile-context.js';

/**
 * Every source a Dockerfile COPYs (flags skipped, the destination dropped).
 * Only single-stage local COPYs: `--from=` copies come from another stage.
 */
function copySources(dockerfile: string): string[] {
  const out: string[] = [];
  for (const raw of dockerfile.split('\n')) {
    const line = raw.trim();
    if (!/^COPY\s/i.test(line)) continue;
    const args = line.split(/\s+/).slice(1);
    if (args.some((a) => a.startsWith('--from='))) continue;
    const paths = args.filter((a) => !a.startsWith('--'));
    out.push(...paths.slice(0, -1));
  }
  return out;
}

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('the whole-Dockerfile.box fallback context', () => {
  // The fallback runs whenever the GHCR image for this context is not
  // published, which is most nightly builds. Every COPY must find its file.
  it('holds every file Dockerfile.box COPYs, at the path it COPYs it from', () => {
    const ctx = resolveDockerfileContext();
    const files = resolveDockerContextFilesForDaytona();
    expect(ctx, 'Dockerfile.box context').not.toBeNull();
    expect(files, 'docker context files (run `pnpm build` first)').not.toBeNull();
    dir = mkdtempSync(join(tmpdir(), 'agentbox-daytona-ctx-test-'));
    stageDockerContextFiles(files!, dir);
    const sources = copySources(readFileSync(ctx!.dockerfile, 'utf8'));
    expect(sources.length).toBeGreaterThan(10);
    const missing = sources.filter((src) => !existsSync(join(dir!, src)));
    expect(missing).toEqual([]);
  });

  it('refuses a context file the map has no staged path for', () => {
    dir = mkdtempSync(join(tmpdir(), 'agentbox-daytona-ctx-test-'));
    expect(() => stageDockerContextFiles([{ rel: 'nope', abs: '/dev/null' }], dir!)).toThrow(
      /no staged path/,
    );
  });
});
