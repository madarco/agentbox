// The Add server modal's form state and the two pure steps around it: a pasted
// JSON entry into the form, and the form into the PUT body. Kept out of the
// component so they are unit-tested.
import type { McpPlacement, McpTransport } from './api';

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// The seed's rule for a key that names a credential (core `looksLikeSecretKey`).
const SECRET_KEY_RE = /key|token|secret|passw(or)?d|credential|auth|cookie|session|private/i;

export interface ValueRow {
  key: string;
  value: string;
  secret: boolean;
}

export interface FormState {
  name: string;
  transport: McpTransport;
  command: string;
  args: string;
  url: string;
  rows: ValueRow[];
  placement: McpPlacement;
  pcHostId: string;
}

export const EMPTY: FormState = {
  name: '',
  transport: 'stdio',
  command: '',
  args: '',
  url: '',
  rows: [],
  placement: 'box',
  pcHostId: '',
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** A pasted entry into the form: `{name: entry}`, `{mcpServers: {...}}`, or one entry. */
export function parsePastedEntry(text: string, fallbackName: string): FormState {
  const doc: unknown = JSON.parse(text);
  if (!isRecord(doc)) throw new Error('paste a JSON object');
  let name = fallbackName;
  let entry: Record<string, unknown> = doc;
  const servers = isRecord(doc.mcpServers)
    ? doc.mcpServers
    : isRecord(doc.servers)
      ? doc.servers
      : null;
  const pick = (m: Record<string, unknown>) => {
    const keys = Object.keys(m);
    if (keys.length !== 1 || !isRecord(m[keys[0]!])) {
      throw new Error('paste one server at a time');
    }
    name = keys[0]!;
    entry = m[keys[0]!] as Record<string, unknown>;
  };
  if (servers) pick(servers);
  else if (typeof doc.command !== 'string' && typeof doc.url !== 'string') pick(doc);
  const rowsOf = (m: unknown): ValueRow[] =>
    isRecord(m)
      ? Object.entries(m)
          .filter((e): e is [string, string] => typeof e[1] === 'string')
          .map(([key, value]) => ({ key, value, secret: SECRET_KEY_RE.test(key) }))
      : [];
  const libName = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+/, '')
    .slice(0, 64);
  if (typeof entry.url === 'string') {
    return {
      ...EMPTY,
      name: libName,
      transport: entry.type === 'sse' ? 'sse' : 'http',
      url: entry.url,
      rows: rowsOf(entry.headers),
      placement: 'hub',
    };
  }
  if (typeof entry.command !== 'string') throw new Error('an entry needs a command or a url');
  const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : [];
  return {
    ...EMPTY,
    name: libName,
    transport: 'stdio',
    command: entry.command,
    args: args.join('\n'),
    rows: rowsOf(entry.env),
  };
}

/** The PUT body: the definition plus the values marked secret. */
export function bodyOf(f: FormState, enabled: boolean): Record<string, unknown> {
  const values: Record<string, { literal: string } | { secret: string }> = {};
  const secrets: Record<string, string> = {};
  for (const r of f.rows) {
    const key = r.key.trim();
    if (!key) continue;
    if (r.secret) {
      values[key] = { secret: key };
      if (r.value) secrets[key] = r.value;
    } else {
      values[key] = { literal: r.value };
    }
  }
  const remote = f.transport !== 'stdio';
  const args = f.args
    .split('\n')
    .map((a) => a.trim())
    .filter(Boolean);
  return {
    name: f.name,
    transport: f.transport,
    ...(remote
      ? { url: f.url.trim() }
      : { command: f.command.trim(), ...(args.length ? { args } : {}) }),
    ...(Object.keys(values).length ? { [remote ? 'headers' : 'env']: values } : {}),
    placement: f.placement,
    ...(f.placement === 'pc' && f.pcHostId ? { pcHostId: f.pcHostId } : {}),
    source: { kind: 'manual' },
    enabled,
    ...(Object.keys(secrets).length ? { secrets } : {}),
  };
}
