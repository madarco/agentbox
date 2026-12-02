import { parse as parseYaml } from 'yaml';
import { readConfigTexts } from './include.js';

/**
 * The host-side `repos:` block of the top `agentbox.yaml` (multi-repo plan
 * §4.1): the repos a box holds, read by the host before the box exists. The
 * supervisor never reads it.
 *
 * Folder of clones: it lists every repo. Root repo: it lists the extras (the
 * root is implicit). Only the top file counts; an included file's `repos:` is
 * ignored with a warning.
 */
export interface RepoDecl {
  /** The repo's URL (any form git accepts, a local path included). */
  url: string;
  /** Folder under `/workspace`: one segment. Defaults to the repo's name. */
  path: string;
  /** Branch the box branch starts from. */
  base?: string;
  /** The primary repo of a folder of clones. */
  primary?: boolean;
}

export class ReposConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReposConfigError';
  }
}

const ITEM_KEYS = new Set(['url', 'path', 'base', 'primary']);

/** One folder name under `/workspace`: no `/`, no leading dot (so no `.`/`..`). */
export const REPO_PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * A branch name git would accept as a base, loosely: no whitespace, no control
 * characters, none of the characters git refuses in a ref, not starting with
 * `-` (it would read as an option).
 */
export function isValidRepoBase(base: string): boolean {
  if (base.length === 0 || base.startsWith('-') || base.includes('..')) return false;
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    if (code < 0x21 || code === 0x7f) return false;
    if ('~^:?*[\\'.includes(ch)) return false;
  }
  return !base.endsWith('/') && !base.endsWith('.lock') && !base.includes('@{');
}

/**
 * The folder a URL is checked out in by default, as `git clone` names it:
 * the last path segment without `.git`. Undefined when that is not a valid
 * `path` (the entry must then name one).
 */
export function defaultRepoPath(url: string): string | undefined {
  const trimmed = url.trim().replace(/[?#].*$/, '');
  const noSlash = trimmed.replace(/\/+$/, '');
  const last = noSlash.split(/[/:]/).pop() ?? '';
  const name = last.replace(/\.git$/i, '');
  return REPO_PATH_RE.test(name) ? name : undefined;
}

/**
 * A URL a committed file may name: https, ssh, or scp-style `[user@]host:path`.
 * Never a local path, `file:`, or a `<transport>::` remote helper: a file in
 * a cloned repo must not be able to copy another repo on this disk into a box.
 */
export function isNetworkRepoUrl(url: string): boolean {
  const u = url.trim();
  if (u.includes('::') || /[\s\0]/.test(u)) return false;
  // Any `scheme://` but these two (`file://`, `http://`, `git://`, ...) is out.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return /^(https|ssh):\/\/[^/\s]+\/./i.test(u);
  // scp form: a host of two or more characters (`C:` is a Windows drive), no `/`
  // before the `:`, and a path after it.
  return /^([^@/:]+@)?[A-Za-z0-9][A-Za-z0-9.-]+:[^:]+$/.test(u);
}

export function parseReposRaw(raw: unknown): RepoDecl[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ReposConfigError('repos must be a list of { url, path?, base?, primary? }');
  }
  const out: RepoDecl[] = [];
  const paths = new Set<string>();
  let primaries = 0;
  for (const [i, item] of raw.entries()) {
    const where = `repos[${String(i)}]`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new ReposConfigError(`${where} must be a mapping with a url`);
    }
    const rec = item as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!ITEM_KEYS.has(key)) {
        throw new ReposConfigError(
          `${where} has unknown key "${key}" (allowed: url, path, base, primary)`,
        );
      }
    }
    if (typeof rec.url !== 'string' || rec.url.trim().length === 0) {
      throw new ReposConfigError(`${where}.url must be a non-empty string`);
    }
    const url = rec.url.trim();
    let path: string;
    if (rec.path === undefined || rec.path === null) {
      const derived = defaultRepoPath(url);
      if (!derived) {
        throw new ReposConfigError(`${where}: cannot name a folder from "${url}"; set path`);
      }
      path = derived;
    } else {
      if (typeof rec.path !== 'string' || !REPO_PATH_RE.test(rec.path.trim())) {
        throw new ReposConfigError(
          `${where}.path must be one folder name under /workspace (letters, digits, . _ -, not starting with a dot)`,
        );
      }
      path = rec.path.trim();
    }
    if (paths.has(path)) {
      throw new ReposConfigError(`${where}.path "${path}" is used by another repo`);
    }
    paths.add(path);
    const decl: RepoDecl = { url, path };
    if (rec.base !== undefined && rec.base !== null) {
      if (typeof rec.base !== 'string' || !isValidRepoBase(rec.base.trim())) {
        throw new ReposConfigError(`${where}.base must be a branch name`);
      }
      decl.base = rec.base.trim();
    }
    if (rec.primary !== undefined && rec.primary !== null) {
      if (typeof rec.primary !== 'boolean') {
        throw new ReposConfigError(`${where}.primary must be true or false`);
      }
      if (rec.primary) {
        primaries += 1;
        decl.primary = true;
      }
    }
    out.push(decl);
  }
  if (primaries > 1) throw new ReposConfigError('repos: at most one entry may be primary');
  return out;
}

export function parseReposSection(text: string): RepoDecl[] | undefined {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new ReposConfigError(
      `yaml parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (doc === null || doc === undefined) return undefined;
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ReposConfigError('top-level config must be a mapping');
  }
  const raw = (doc as Record<string, unknown>)['repos'];
  return raw === undefined || raw === null ? undefined : parseReposRaw(raw);
}

/**
 * The `repos:` of `<projectRoot>/agentbox.yaml`, or undefined when the top file
 * has none (the folder scan decides). A malformed block throws. An included
 * file that sets `repos:` is reported through `onWarn` and ignored.
 */
export async function loadReposSpec(
  projectRoot: string,
  onWarn: (message: string) => void = () => {},
): Promise<RepoDecl[] | undefined> {
  const { top, included } = await readConfigTexts(projectRoot);
  for (const inc of included) {
    let doc: unknown;
    try {
      doc = parseYaml(inc.text);
    } catch {
      continue;
    }
    if (doc && typeof doc === 'object' && !Array.isArray(doc) && 'repos' in doc) {
      onWarn(`${inc.file}: repos: is only read from the top agentbox.yaml; ignored`);
    }
  }
  if (top.length === 0) return undefined;
  return parseReposSection(top);
}
