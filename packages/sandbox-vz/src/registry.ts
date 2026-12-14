/**
 * A minimal OCI distribution client over `fetch`, enough to pull and push the vz base artifacts
 * (plan Phase 9): manifests by tag, blobs by digest with HTTP Range, monolithic blob uploads.
 * Registry auth is the standard token dance (a 401 names a realm; anonymous, or basic auth with
 * the given user and password, buys a bearer token). No SDK and no `oras` binary: the pull runs
 * in the hub on a user's Mac, where a new dependency or a downloaded binary is a cost, and this
 * is the whole of what is needed.
 */

export interface RegistryAuth {
  user: string;
  password: string;
}

export interface ParsedRef {
  /** `ghcr.io`, `localhost:5005`. */
  host: string;
  /** Repository path, `madarco/agentbox/box`. */
  name: string;
  tag: string;
}

export const OCI_MANIFEST_TYPE = 'application/vnd.oci.image.manifest.v1+json';

export interface OciDescriptor {
  mediaType: string;
  digest: string;
  size: number;
  annotations?: Record<string, string>;
}

export interface OciManifest {
  schemaVersion: 2;
  mediaType?: string;
  artifactType?: string;
  config: OciDescriptor;
  layers: OciDescriptor[];
  annotations?: Record<string, string>;
}

/** `host/name:tag`. The host is required: vz bases have no implicit Docker Hub default. */
export function parseRef(ref: string): ParsedRef {
  const at = ref.indexOf('@');
  if (at >= 0) throw new Error(`vz: '${ref}': digest refs are not supported, use a tag`);
  const slash = ref.indexOf('/');
  if (slash <= 0) throw new Error(`vz: '${ref}' names no registry host`);
  const host = ref.slice(0, slash);
  if (!host.includes('.') && !host.includes(':') && host !== 'localhost') {
    throw new Error(`vz: '${ref}' names no registry host`);
  }
  const rest = ref.slice(slash + 1);
  const colon = rest.lastIndexOf(':');
  if (colon <= 0) throw new Error(`vz: '${ref}' has no tag`);
  const name = rest.slice(0, colon);
  const tag = rest.slice(colon + 1);
  if (
    !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/.test(
      name,
    )
  ) {
    throw new Error(`vz: '${name}' is not a repository name`);
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag))
    throw new Error(`vz: '${tag}' is not a tag`);
  return { host, name, tag };
}

/** Plain HTTP only for a registry on this machine (a test registry); HTTPS everywhere else. */
export function registryBaseUrl(host: string): string {
  const bare = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  const loopback = bare === 'localhost' || bare === '::1' || /^127\./.test(bare);
  return `${loopback ? 'http' : 'https'}://${host}`;
}

/** The parameters of a `WWW-Authenticate: Bearer realm="…",service="…",scope="…"` challenge. */
export function parseBearerChallenge(header: string): Record<string, string> | null {
  const m = /^\s*Bearer\s+(.*)$/i.exec(header);
  if (!m?.[1]) return null;
  const out: Record<string, string> = {};
  for (const p of m[1].matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) {
    if (p[1] && p[2] !== undefined) out[p[1].toLowerCase()] = p[2];
  }
  return out.realm ? out : null;
}

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface RegistryClientOptions {
  host: string;
  name: string;
  auth?: RegistryAuth;
  /** Ask for push rights too (the token scope). */
  push?: boolean;
  fetchImpl?: typeof fetch;
}

export class RegistryClient {
  private token: string | null = null;
  private basic: string | null = null;
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: RegistryClientOptions) {
    this.base = registryBaseUrl(opts.host);
    this.doFetch = opts.fetchImpl ?? fetch;
  }

  static forRef(
    ref: string,
    opts: Omit<RegistryClientOptions, 'host' | 'name'> = {},
  ): { client: RegistryClient; tag: string } {
    const p = parseRef(ref);
    return { client: new RegistryClient({ ...opts, host: p.host, name: p.name }), tag: p.tag };
  }

  private url(path: string): string {
    return `${this.base}/v2/${this.opts.name}/${path}`;
  }

  private authHeader(): Record<string, string> {
    if (this.token) return { authorization: `Bearer ${this.token}` };
    if (this.basic) return { authorization: `Basic ${this.basic}` };
    return {};
  }

  /** One request, retried once after answering a 401 challenge. */
  async request(
    method: string,
    pathOrUrl: string,
    init: { headers?: Record<string, string>; body?: Uint8Array | string } = {},
  ): Promise<Response> {
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : this.url(pathOrUrl);
    const send = () =>
      this.doFetch(url, {
        method,
        headers: { ...init.headers, ...this.authHeader() },
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: 'follow',
      });
    const res = await send();
    if (res.status !== 401) return res;
    if (!(await this.answer(res.headers.get('www-authenticate') ?? ''))) return res;
    await res.body?.cancel();
    return send();
  }

  private async answer(challenge: string): Promise<boolean> {
    const auth = this.opts.auth;
    if (/^\s*Basic/i.test(challenge)) {
      if (!auth) return false;
      this.basic = Buffer.from(`${auth.user}:${auth.password}`).toString('base64');
      return true;
    }
    const bearer = parseBearerChallenge(challenge);
    if (!bearer?.realm) return false;
    const u = new URL(bearer.realm);
    if (bearer.service) u.searchParams.set('service', bearer.service);
    u.searchParams.set(
      'scope',
      bearer.scope ?? `repository:${this.opts.name}:${this.opts.push ? 'pull,push' : 'pull'}`,
    );
    const res = await this.doFetch(u, {
      headers: auth
        ? {
            authorization: `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`,
          }
        : {},
    });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const body = (await res.json()) as { token?: string; access_token?: string };
    const token = body.token ?? body.access_token;
    if (!token) return false;
    this.token = token;
    return true;
  }

  /** The manifest a tag names, or null when the registry says it has none. */
  async getManifest(tag: string): Promise<{ manifest: OciManifest; digest: string | null } | null> {
    const res = await this.request('GET', `manifests/${tag}`, {
      headers: { accept: OCI_MANIFEST_TYPE },
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new RegistryError(`GET manifest ${tag}: HTTP ${String(res.status)}`, res.status);
    }
    const manifest = (await res.json()) as OciManifest;
    return { manifest, digest: res.headers.get('docker-content-digest') };
  }

  async manifestExists(tag: string): Promise<boolean> {
    const res = await this.request('HEAD', `manifests/${tag}`, {
      headers: { accept: OCI_MANIFEST_TYPE },
    });
    await res.body?.cancel();
    if (res.status === 404) return false;
    if (!res.ok)
      throw new RegistryError(`HEAD manifest ${tag}: HTTP ${String(res.status)}`, res.status);
    return true;
  }

  /** A blob, from `offset` on when given (the response is 206, or 200 if Range was ignored). */
  async getBlob(digest: string, offset = 0): Promise<Response> {
    const res = await this.request('GET', `blobs/${digest}`, {
      headers: offset > 0 ? { range: `bytes=${String(offset)}-` } : {},
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new RegistryError(`GET blob ${digest}: HTTP ${String(res.status)}`, res.status);
    }
    return res;
  }

  async blobExists(digest: string): Promise<boolean> {
    const res = await this.request('HEAD', `blobs/${digest}`);
    await res.body?.cancel();
    if (res.status === 404) return false;
    if (!res.ok)
      throw new RegistryError(`HEAD blob ${digest}: HTTP ${String(res.status)}`, res.status);
    return true;
  }

  /** Monolithic upload: POST for a session, then one PUT with the bytes and their digest. */
  async pushBlob(digest: string, data: Uint8Array): Promise<void> {
    const start = await this.request('POST', 'blobs/uploads/');
    await start.body?.cancel();
    if (start.status !== 202) {
      throw new RegistryError(`POST blob upload: HTTP ${String(start.status)}`, start.status);
    }
    const location = start.headers.get('location');
    if (!location) throw new RegistryError('POST blob upload: no Location', start.status);
    const u = new URL(location, `${this.base}/`);
    u.searchParams.set('digest', digest);
    const put = await this.request('PUT', u.href, {
      headers: { 'content-type': 'application/octet-stream' },
      body: data,
    });
    await put.body?.cancel();
    if (put.status !== 201) {
      throw new RegistryError(`PUT blob ${digest}: HTTP ${String(put.status)}`, put.status);
    }
  }

  async putManifest(tag: string, body: string, mediaType = OCI_MANIFEST_TYPE): Promise<void> {
    const res = await this.request('PUT', `manifests/${tag}`, {
      headers: { 'content-type': mediaType },
      body,
    });
    if (res.status !== 201) {
      const text = await res.text().catch(() => '');
      throw new RegistryError(
        `PUT manifest ${tag}: HTTP ${String(res.status)} ${text.slice(0, 300)}`,
        res.status,
      );
    }
    await res.body?.cancel();
  }
}
