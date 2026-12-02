import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';

/**
 * `include:` in the top `agentbox.yaml`: pull in other repos' own files.
 *
 * Shared by the in-box supervisor (`loadConfig`) and the host-side readers
 * (`carry:`, `tools:`), so both resolve the same list the same way. Paths are
 * relative to the folder of the top file (`/workspace` in a box, the project
 * root on the host), one level only.
 */
export interface IncludeEntry {
  /** As written, normalized: `web/agentbox.yaml`. Used in messages. */
  file: string;
  /** Folder of the file, relative to the root; `''` for a file at the root. */
  folder: string;
  /** Unit-name prefix: the folder with `/` turned into `-`; `''` at the root. */
  prefix: string;
}

export interface IncludedFile extends IncludeEntry {
  text: string;
}

export class IncludeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncludeError';
  }
}

const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Validate the raw `include:` value. Shape errors throw (a typo must fail loud,
 * like the rest of the schema); a repeated entry is a warning.
 */
export function parseIncludeList(
  raw: unknown,
  warnings: string[],
  topFile = 'agentbox.yaml',
): IncludeEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new IncludeError('include must be a list of paths relative to the top agentbox.yaml');
  }
  const out: IncludeEntry[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const where = `include[${String(i)}]`;
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new IncludeError(`${where} must be a non-empty path string`);
    }
    const written = item.trim();
    if (written.startsWith('/') || isAbsolute(written)) {
      throw new IncludeError(`${where} "${written}" must be relative to the top agentbox.yaml`);
    }
    const parts = written.split(/[\\/]+/).filter((p) => p.length > 0 && p !== '.');
    if (parts.includes('..')) {
      throw new IncludeError(`${where} "${written}" must not contain ".."`);
    }
    for (const p of parts) {
      if (!SEGMENT_RE.test(p)) {
        throw new IncludeError(
          `${where} "${written}": path segment "${p}" must match [A-Za-z0-9_.-]+`,
        );
      }
    }
    if (parts.length === 0) throw new IncludeError(`${where} "${written}" names no file`);
    const file = parts.join('/');
    if (file === topFile) {
      warnings.push(`${where} "${written}" is the top file itself — ignored`);
      continue;
    }
    if (seen.has(file)) {
      warnings.push(`${where} "${written}" is listed twice — ignored`);
      continue;
    }
    seen.add(file);
    const folder = posix.dirname(file) === '.' ? '' : posix.dirname(file);
    out.push({ file, folder, prefix: folder.replace(/\//g, '-') });
  }
  return out;
}

/**
 * Read the files a parsed top document includes, relative to `rootDir`.
 * A missing file is a warning, never a failed boot. A path that resolves
 * outside `rootDir` through a symlink is refused.
 */
export async function readIncludedFiles(
  topDoc: unknown,
  rootDir: string,
  warnings: string[],
  topFile = 'agentbox.yaml',
): Promise<IncludedFile[]> {
  if (!isPlainObject(topDoc) || topDoc.include === undefined || topDoc.include === null) return [];
  const entries = parseIncludeList(topDoc.include, warnings, topFile);
  if (entries.length === 0) return [];
  let realRoot: string;
  try {
    realRoot = await realpath(rootDir);
  } catch {
    realRoot = rootDir;
  }
  const out: IncludedFile[] = [];
  for (const e of entries) {
    const abs = join(rootDir, e.file);
    let real: string;
    try {
      real = await realpath(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        warnings.push(`include "${e.file}" not found — skipped`);
        continue;
      }
      throw err;
    }
    const rel = relative(realRoot, real);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
      throw new IncludeError(`include "${e.file}" resolves outside ${rootDir}`);
    }
    let text: string;
    try {
      text = await readFile(real, 'utf8');
    } catch (err) {
      // `include: [web]` (the folder, not its file) or an unreadable file:
      // a config mistake, named, rather than a raw EISDIR from the daemon.
      const code = (err as NodeJS.ErrnoException).code ?? 'error';
      throw new IncludeError(`include "${e.file}" cannot be read as a file (${code})`);
    }
    out.push({ ...e, text });
  }
  return out;
}

/**
 * Read `<rootDir>/agentbox.yaml` plus what it includes, for the host-side
 * readers. Never throws on a missing or malformed include list: those come
 * back as `warnings` (the supervisor and the docker create preflight refuse a
 * malformed list; a host reader only reports it).
 */
export async function readConfigTexts(
  rootDir: string,
): Promise<{ top: string; included: IncludedFile[]; warnings: string[] }> {
  const warnings: string[] = [];
  let top = '';
  try {
    top = await readFile(join(rootDir, 'agentbox.yaml'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { top, included: [], warnings };
  }
  let doc: unknown;
  try {
    doc = parseYaml(top);
  } catch {
    return { top, included: [], warnings };
  }
  try {
    return { top, included: await readIncludedFiles(doc, rootDir, warnings), warnings };
  } catch (err) {
    if (err instanceof IncludeError) {
      return { top, included: [], warnings: [...warnings, err.message] };
    }
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
