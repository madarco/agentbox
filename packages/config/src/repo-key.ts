/**
 * One identity for a repository, wherever it is checked out and however its
 * remote is spelled. Every machine-independent key derives from it: the
 * workspace project id, the custody slug, and the checkouts registry.
 *
 * Pure and dependency-free on purpose: hub route bundles import it, and a
 * package that pulls execa into those bundles breaks the standalone build. The
 * `~/.ssh/config` alias expansion it needs is therefore injected
 * (`expandHost`); `repoKeyAtEdge` in `@agentbox/sandbox-core` supplies it with
 * `ssh -G`, on the machine whose ssh config it is. The hub never expands: a key
 * the PC computed is accepted as sent.
 */
import { createHash } from 'node:crypto';

export interface RepoKeyOptions {
  /**
   * Resolve an ssh host alias to the real host (`ssh -G <alias>`). Called only
   * for non-http(s) remotes, the only ones `~/.ssh/config` applies to. A
   * null/undefined answer keeps the host as written.
   */
  expandHost?: (host: string) => string | null | undefined;
  /**
   * The machine a local-path remote lives on. A path has no portable identity,
   * so its key is `local:<machineId>:<path>` and matches only on that machine;
   * without a machine id a local path has no key at all.
   */
  machineId?: string;
}

/**
 * The forges' ssh-over-443 endpoints: the same repositories as the plain host,
 * reached on another hostname (`Host github.com / HostName ssh.github.com
 * / Port 443` is a common config to get past firewalls).
 */
const SSH_ENDPOINT_FORGE: Readonly<Record<string, string>> = {
  'ssh.github.com': 'github.com',
  'altssh.gitlab.com': 'gitlab.com',
  'altssh.bitbucket.org': 'bitbucket.org',
};

function stripRepoSuffix(s: string): string {
  let out = s;
  while (out.endsWith('/')) out = out.slice(0, -1);
  if (out.toLowerCase().endsWith('.git')) out = out.slice(0, -'.git'.length);
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/**
 * The path of a local-path remote (`/srv/app.git`, `file:///srv/app`), case
 * preserved and without the `.git`/trailing slash, else undefined.
 */
export function localRepoPath(raw: string | undefined | null): string | undefined {
  const url = (raw ?? '').trim();
  let path: string | undefined;
  if (url.startsWith('/')) path = url;
  else if (/^file:\/\//i.test(url)) path = url.replace(/^file:\/\//i, '');
  if (path === undefined) return undefined;
  const out = stripRepoSuffix(path.replace(/\/{2,}/g, '/'));
  return out.length > 0 ? out : undefined;
}

/**
 * `host/path` key of a git remote, or undefined for an empty/unparseable value
 * (which then never matches anything).
 *
 * `git@github.com:Owner/Repo.git`, `https://github.com/owner/repo`,
 * `ssh://git@github.com:22/owner/repo/` all become `github.com/owner/repo`:
 * scheme, user, port, trailing `/` and `.git` dropped, host and path
 * lowercased, every path segment kept (GitLab subgroups survive).
 */
export function repoKey(
  raw: string | undefined | null,
  opts: RepoKeyOptions = {},
): string | undefined {
  // A query or fragment is never part of a repo's identity.
  const url = (raw ?? '').trim().replace(/[?#].*$/, '');
  if (!url) return undefined;
  const local = localRepoPath(url);
  if (local !== undefined) {
    return opts.machineId ? `local:${opts.machineId}:${local}` : undefined;
  }
  let host: string;
  let path: string;
  let aliasable: boolean;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
  if (scheme) {
    const proto = scheme[1]!.toLowerCase();
    const rest = scheme[2]!;
    const slash = rest.indexOf('/');
    if (slash === -1) return undefined;
    const authority = rest.slice(0, slash);
    host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '');
    // Decoded: a URL may percent-encode what the scp form spells literally.
    path = safeDecode(rest.slice(slash + 1));
    aliasable = proto !== 'http' && proto !== 'https';
  } else {
    // `[user@]host:path`, the host possibly a bracketed IPv6 literal.
    const scp = /^(?:[^@/]+@)?(\[[^\]]+\]|[^/:[\]]+):(.+)$/.exec(url);
    if (scp) {
      host = scp[1]!;
      path = scp[2]!;
      aliasable = true;
    } else {
      // Already key-shaped (`github.com/owner/repo`): a key round-trips.
      const slash = url.indexOf('/');
      if (slash <= 0) return undefined;
      host = url.slice(0, slash);
      path = url.slice(slash + 1);
      aliasable = false;
    }
  }
  if (aliasable && opts.expandHost) {
    const expanded = opts.expandHost(host)?.trim();
    if (expanded) host = expanded;
  }
  host = SSH_ENDPOINT_FORGE[host.toLowerCase()] ?? host;
  const cleanPath = stripRepoSuffix(path.replace(/\/{2,}/g, '/').replace(/^\/+/, ''));
  if (!host || !cleanPath) return undefined;
  return `${host}/${cleanPath}`.toLowerCase();
}

/** What `ssh -G` resolved a host to: the subset {@link expandRemoteUrl} uses. */
export interface ResolvedSshHost {
  host: string;
  /** Omitted for the default 22. */
  port?: number;
}

/** An ssh-transport remote, split. `scheme` is null for the scp form. */
export interface SshRemote {
  scheme: string | null;
  /** As written; empty when the URL names none. */
  user: string;
  host: string;
  /** As written in an `ssh://` URL; empty when absent (always for scp). */
  port: string;
  /** After the `:` (scp) or the first `/` (URL), as written. */
  path: string;
}

/**
 * The parts of a remote `~/.ssh/config` applies to (scp form
 * `[user@]host:path`, or `ssh://` / `git+ssh://` / `ssh+git://`), else null:
 * http(s), `git://`, local paths and junk are not ssh.
 */
export function parseSshRemote(raw: string | undefined | null): SshRemote | null {
  const url = (raw ?? '').trim();
  if (!url || localRepoPath(url) !== undefined) return null;
  const urlForm =
    /^([a-z][a-z0-9+.-]*):\/\/(?:([^@/]+)@)?(\[[^\]]+\]|[^/:]+)(?::(\d*))?\/(.*)$/i.exec(url);
  if (urlForm) {
    if (!/^(ssh|git\+ssh|ssh\+git)$/i.test(urlForm[1]!)) return null;
    return {
      scheme: urlForm[1]!,
      user: urlForm[2] ?? '',
      host: urlForm[3]!,
      port: urlForm[4] ?? '',
      path: urlForm[5]!,
    };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return null;
  const scp = /^(?:([^@/]+)@)?(\[[^\]]+\]|[^/:[\]]+):(.+)$/.exec(url);
  if (!scp) return null;
  return { scheme: null, user: scp[1] ?? '', host: scp[2]!, port: '', path: scp[3]! };
}

/** The forges whose ssh user is always `git`. */
const GIT_USER_FORGES = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

/**
 * The ssh remote with its `~/.ssh/config` alias replaced by the host it
 * resolves to: `git@github-work:org/repo.git` → `git@github.com:org/repo.git`.
 * The machine that owns the ssh config computes this; every other machine (a
 * hub, a box) uses the result, because the alias means nothing there.
 *
 * Returned BYTE FOR BYTE when there is nothing to expand: an http(s), `git://`
 * or local-path remote, an unparseable one, a host `resolve` does not know, or
 * a resolved host equal to the one written. The forges' ssh-over-443 endpoints
 * fold back to the forge (`ssh.github.com:443` → `github.com`), so the common
 * `Host github.com / HostName ssh.github.com / Port 443` config leaves the URL
 * alone.
 *
 * The user is the one written; with none, `git` on the big forges (the alias's
 * `User git` is exactly what the expansion would otherwise lose). `ssh -G`'s
 * own user is not used: it prints the local login when the config sets none.
 * A port the alias adds is carried only on an `ssh://` URL: an scp path may be
 * home-relative, and the `ssh://` form cannot say so on every server. Hubs
 * clone over https, where the ssh port does not apply.
 */
export function expandRemoteUrl(
  raw: string,
  resolve: (host: string) => ResolvedSshHost | null | undefined,
): string {
  const r = parseSshRemote(raw);
  if (!r) return raw;
  const resolved = resolve(r.host);
  const resolvedHost = resolved?.host.trim();
  if (!resolvedHost) return raw;
  const forge = SSH_ENDPOINT_FORGE[resolvedHost.toLowerCase()];
  const realHost = forge ?? resolvedHost;
  if (realHost.toLowerCase() === r.host.toLowerCase()) return raw;
  const user = r.user || (GIT_USER_FORGES.has(realHost.toLowerCase()) ? 'git' : '');
  const userAt = user ? `${user}@` : '';
  if (r.scheme === null) return `${userAt}${realHost}:${r.path}`;
  // A port written in the URL beats the config, as it does for ssh itself.
  const port = forge ? '' : r.port || String(resolved?.port ?? '');
  return `${r.scheme}://${userAt}${realHost}${port ? `:${port}` : ''}/${r.path}`;
}

/** The ssh host of a remote `~/.ssh/config` could apply to, else undefined. */
export function sshHostOfRemote(raw: string | undefined | null): string | undefined {
  return parseSshRemote(raw)?.host;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Longest custody slug kept verbatim; longer ones are truncated + hashed. */
const MAX_SLUG = 80;

/**
 * Custody `projects/<slug>` segment for a repo key: `<host>__<seg>__<seg>`,
 * sanitised to custody's `[A-Za-z0-9._-]` charset. Null for a local-path key,
 * which has no machine-independent scope.
 */
export function custodySlugForRepoKey(key: string | undefined | null): string | null {
  if (!key || key.startsWith('local:')) return null;
  const segs = key.split('/').filter((s) => s.length > 0);
  if (segs.length < 2) return null;
  const clean = segs.map((s) => s.replace(/[^A-Za-z0-9._-]/g, '-'));
  const slug = clean.join('__');
  // Verbatim only when it decodes back unambiguously: a segment that lost a
  // character to sanitising, or holds `__` / an edge `_`, could otherwise
  // collide with another repo (`a/b/c` vs `a/b__c`), so it gets a hash suffix.
  const lossy = clean.some((c, i) => c !== segs[i] || c.includes('__') || /^_|_$/.test(c));
  if (!lossy && slug.length <= MAX_SLUG) return slug;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `${slug.slice(0, MAX_SLUG - 17)}-${digest}`;
}

/** Parse `owner`/`repo` (the last two path segments) out of a git remote URL, or null. */
export function ownerRepoFromOriginUrl(originUrl: string): { owner: string; repo: string } | null {
  const url = originUrl.trim();
  if (url.length === 0) return null;
  let path: string | null = null;
  // scp-like: git@host:owner/repo(.git)
  const scp = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(url);
  if (scp) {
    path = scp[1]!;
  } else {
    try {
      // `new URL` percent-encodes the path while the scp branch doesn't.
      path = safeDecode(new URL(url).pathname);
    } catch {
      return null;
    }
  }
  const segments = path
    .replace(/\.git\/?$/, '')
    .split('/')
    .filter((s) => s.length > 0);
  if (segments.length < 2) return null;
  const owner = segments[segments.length - 2]!;
  const repo = segments[segments.length - 1]!;
  if (owner.length === 0 || repo.length === 0) return null;
  return { owner, repo };
}

/**
 * The pre-repo-key custody slug, `owner__repo`, exactly as it was derived
 * before (case kept, host and subgroups dropped). Read side only: custody
 * written by an older CLI or hub lives under it.
 */
export function legacyProjectSlugFromOriginUrl(originUrl: string): string | null {
  const parsed = ownerRepoFromOriginUrl(originUrl);
  if (!parsed) return null;
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-');
  return `${clean(parsed.owner)}__${clean(parsed.repo)}`;
}

/**
 * Every custody slug a reader should try for one repo, best first: the slug of
 * the key the PC computed (alias-expanded), the slug of the key derived from
 * the URL here, a slug the registration carried, then the legacy
 * `owner__repo`. Writers use element 0. Empty when the repo has no remote.
 */
export function custodySlugCandidates(src: {
  repoKey?: string | null;
  originUrl?: string | null;
  projectSlug?: string | null;
}): string[] {
  const out: string[] = [];
  const add = (s: string | null | undefined): void => {
    if (s && !out.includes(s)) out.push(s);
  };
  add(custodySlugForRepoKey(src.repoKey));
  if (src.originUrl) add(custodySlugForRepoKey(repoKey(src.originUrl)));
  add(src.projectSlug);
  if (src.originUrl) add(legacyProjectSlugFromOriginUrl(src.originUrl));
  return out;
}

/**
 * Whether a seed found under the LEGACY `owner__repo` slug belongs to the repo
 * being built. That slug dropped the host and every subgroup, so
 * `github.com/acme/web` and `gitlab.com/x/acme/web` shared it: compare the
 * full path of both keys (subgroups included). The host is not compared,
 * because a legacy seed's origin may be spelled with an ssh alias the reader
 * cannot expand. A manifest with no origin is accepted, as before.
 */
export function legacySeedMatches(
  manifestOriginUrl: string | undefined | null,
  repoUrl: string,
): boolean {
  if (!manifestOriginUrl) return true;
  const path = (k: string | undefined) => (k ? k.slice(k.indexOf('/') + 1) : undefined);
  const a = path(repoKey(manifestOriginUrl));
  return a !== undefined && a === path(repoKey(repoUrl));
}

/**
 * A project's folder inside its repo (`packages/api`), as a create or a
 * checkpoint lookup names it: forward slashes, no leading/trailing slash, no
 * empty, `.` or `..` segment. `''` is the repo root. Returns null for anything
 * else (an absolute path, a traversal, a control character, over 512 chars), so
 * a value read off the wire can be refused rather than trusted.
 */
export function normalizeProjectSubdir(raw: string): string | null {
  const s = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.length === 0) return '';
  if (s.length > 512 || raw.startsWith('/') || /[\0-\x1f]/.test(s)) return null;
  const parts = s.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts.join('/');
}

/**
 * `url` without any secret its userinfo carries, for a value that is sent in a
 * query string or written into a message. An http(s) URL loses its userinfo
 * entirely (`https://user:token@host/o/r` → `https://host/o/r`); any other
 * scheme keeps its user and loses only a password (`ssh://git:pw@host/o/r` →
 * `ssh://git@host/o/r`); an scp form (`git@host:o/r`) and a path are unchanged.
 * The repo key is the same either way: it never reads the userinfo.
 */
export function stripRepoUrlCredentials(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/is.exec(url.trim());
  if (!m) return url.trim();
  const [, scheme, authority, rest] = m as unknown as [string, string, string, string];
  const at = authority.lastIndexOf('@');
  if (at === -1) return url.trim();
  const host = authority.slice(at + 1);
  if (/^https?:\/\/$/i.test(scheme)) return `${scheme}${host}${rest}`;
  const user = authority.slice(0, at).split(':')[0] ?? '';
  return `${scheme}${user ? `${user}@` : ''}${host}${rest}`;
}
