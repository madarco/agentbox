// Project requests (docs/mcp-servers-plan.md, Phase 4): the MCP servers a
// repo's files ask for, reported by the CLI at create time and kept per project
// in custody (`mcp/requests/<hash>.json`) until someone answers. A yes stores
// the server in the library (only when the name is free, holds the same
// server, or holds this project's earlier version) and binds it to the
// project; a no is remembered for that version of the request. Pure over the
// custody slice; the approvals that mirror pending requests live in
// ./request-approvals.ts.
import {
  applyBindingChanges,
  describeMcpRequest,
  MCP_BINDINGS_PATH,
  MCP_REQUESTS_DIR,
  McpLibraryError,
  mcpRequestFingerprint,
  mcpRequestId,
  mcpRequestLibraryAction,
  mcpRequestsPath,
  mcpSecretRefs,
  parseMcpRequestWire,
  putMcpServer,
  readBindings,
  readMcpServer,
  printableMcpText,
  scopeIdProblem,
  withBindingsLock,
  type McpLibraryStore,
  type McpServerDef,
  type McpServerInput,
  type McpServerRecord,
  type McpRequest,
  type McpRequestState,
} from '@agentbox/core';
import type { McpRequestView } from '@agentbox/hub-api';

interface StoredRequest {
  id: string;
  fingerprint: string;
  request: McpRequest;
  state: McpRequestState;
  /** An earlier version of this request had an answer. */
  changed?: boolean;
  reportedAt: string;
  answeredAt?: string;
  answeredBy?: string;
}

interface ProjectRequests {
  schema: 1;
  repoKey: string;
  label?: string;
  organizationId?: string;
  requests: Record<string, StoredRequest>;
}

export class McpRequestError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'forbidden' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'McpRequestError';
  }
}

// One read-modify-write of the requests files at a time in this process. On
// globalThis: the custom server and the Next route chunks load this twice.
const lockHost = globalThis as { __AGENTBOX_MCP_REQUESTS_CHAIN?: Promise<unknown> };
function withRequestsLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = lockHost.__AGENTBOX_MCP_REQUESTS_CHAIN ?? Promise.resolve();
  const run = prev.then(fn, fn);
  lockHost.__AGENTBOX_MCP_REQUESTS_CHAIN = run.catch(() => undefined);
  return run;
}

function dict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

async function readProject(store: McpLibraryStore, path: string): Promise<ProjectRequests | null> {
  const found = await store.get(path);
  if (!found) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(found.data.toString('utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<ProjectRequests>;
  if (typeof r.repoKey !== 'string' || !r.requests || typeof r.requests !== 'object') return null;
  // Re-validated on read: the file is ours, but a definition goes into the
  // library from here, so a hand-edited one must still pass the wire rules.
  const requests = dict<StoredRequest>();
  for (const [name, s] of Object.entries(r.requests)) {
    if (!s || typeof s !== 'object') continue;
    const parsed = parseMcpRequestWire(
      {
        name,
        origin: s.request?.origin,
        ...(s.request?.body?.kind === 'define' ? { def: s.request.body.def } : {}),
      },
      r.repoKey,
      r.organizationId,
    );
    if (!parsed.ok) continue;
    const fingerprint = mcpRequestFingerprint(parsed.value);
    const state: McpRequestState = ['pending', 'approved', 'declined'].includes(s.state)
      ? s.state
      : 'pending';
    requests[name] = {
      id: mcpRequestId(r.repoKey, name, fingerprint, r.organizationId ?? ''),
      fingerprint,
      request: parsed.value,
      // A stored state belongs to the fingerprint it was given for.
      state: s.fingerprint === fingerprint ? state : 'pending',
      ...(s.changed ? { changed: true } : {}),
      reportedAt: typeof s.reportedAt === 'string' ? s.reportedAt : '',
      ...(typeof s.answeredAt === 'string' ? { answeredAt: s.answeredAt } : {}),
      ...(typeof s.answeredBy === 'string' ? { answeredBy: s.answeredBy } : {}),
    };
  }
  return {
    schema: 1,
    repoKey: r.repoKey,
    ...(typeof r.label === 'string' ? { label: r.label } : {}),
    ...(typeof r.organizationId === 'string' ? { organizationId: r.organizationId } : {}),
    requests,
  };
}

async function writeProject(store: McpLibraryStore, doc: ProjectRequests): Promise<void> {
  await store.put(
    mcpRequestsPath(doc.repoKey, doc.organizationId ?? ''),
    Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8'),
  );
}

async function allProjects(store: McpLibraryStore): Promise<ProjectRequests[]> {
  const out: ProjectRequests[] = [];
  for (const e of await store.list(MCP_REQUESTS_DIR)) {
    if (!/^mcp\/requests\/[0-9a-f]{32}\.json$/.test(e.path)) continue;
    const doc = await readProject(store, e.path);
    if (doc) out.push(doc);
  }
  return out;
}

/**
 * Where else `name` is bound (included): another project, a workspace, a box,
 * the global scope. Named for the refusal; null when only `repoKey` binds it.
 */
async function boundElsewhere(
  store: McpLibraryStore,
  name: string,
  repoKey: string,
): Promise<string | null> {
  const doc = await readBindings(store, { kind: 'mcp', strict: true });
  const where: string[] = [];
  if (doc.global[name] === 'include') where.push('every box (global)');
  for (const [id, map] of Object.entries(doc.project)) {
    if (id !== repoKey && map[name] === 'include') where.push(`project ${id}`);
  }
  for (const [id, map] of Object.entries(doc.workspace)) {
    if (map[name] === 'include') where.push(`workspace ${id}`);
  }
  for (const [id, map] of Object.entries(doc.box)) {
    if (map[name] === 'include') where.push(`box ${id}`);
  }
  if (where.length === 0) return null;
  return where.length > 3
    ? `${where.slice(0, 3).join(', ')} and ${String(where.length - 3)} more`
    : where.join(', ');
}

async function libraryAction(store: McpLibraryStore, doc: ProjectRequests, req: McpRequest) {
  const existing = await readMcpServer(store, req.name);
  const action = mcpRequestLibraryAction(doc.repoKey, req, existing?.def ?? null, {
    ...(doc.organizationId ? { organizationId: doc.organizationId } : {}),
    boundElsewhere:
      existing && req.body.kind === 'define'
        ? await boundElsewhere(store, req.name, doc.repoKey)
        : null,
  });
  return { existing, action };
}

async function conflictOf(
  store: McpLibraryStore,
  doc: ProjectRequests,
  req: McpRequest,
): Promise<string | undefined> {
  const { action } = await libraryAction(store, doc, req).catch(() => ({
    action: { action: 'refuse' as const, reason: 'the MCP bindings file cannot be read' },
  }));
  return action.action === 'refuse' ? action.reason : undefined;
}

async function view(
  store: McpLibraryStore,
  doc: ProjectRequests,
  s: StoredRequest,
): Promise<McpRequestView> {
  const req = s.request;
  const conflict = s.state === 'pending' ? await conflictOf(store, doc, req) : undefined;
  let secretKeys: string[] = [];
  if (req.body.kind === 'define') secretKeys = mcpSecretRefs(req.body.def);
  else {
    const existing = await readMcpServer(store, req.name);
    if (existing) secretKeys = mcpSecretRefs(existing.def);
  }
  return {
    id: s.id,
    project: doc.repoKey,
    ...(doc.label ? { projectLabel: doc.label } : {}),
    name: req.name,
    origin: req.origin,
    kind: req.body.kind,
    ...(req.body.kind === 'define' ? { def: req.body.def } : {}),
    summary: describeMcpRequest(req),
    secretKeys,
    state: s.state,
    changed: s.changed === true,
    ...(conflict ? { conflict } : {}),
    reportedAt: s.reportedAt,
    ...(s.answeredAt ? { answeredAt: s.answeredAt } : {}),
  };
}

function checkProject(project: string): void {
  const problem = scopeIdProblem('project', project);
  if (problem) throw new McpRequestError('invalid_request', problem);
}

/**
 * The CLI's report of what a project asks for. Each name's entry is replaced:
 * the same fingerprint keeps its state, a new one is pending again. Names the
 * project stopped asking for are dropped from the file.
 */
export function reportMcpRequests(
  store: McpLibraryStore,
  input: {
    project: string;
    label?: string;
    organizationId?: string;
    requests: readonly unknown[];
  },
  now: Date = new Date(),
): Promise<{ requests: McpRequestView[]; refused: { name: string; reason: string }[] }> {
  checkProject(input.project);
  const repoKey = input.project;
  return withRequestsLock(async () => {
    const refused: { name: string; reason: string }[] = [];
    const parsed: McpRequest[] = [];
    const seen = new Set<string>();
    for (const raw of input.requests) {
      const r = parseMcpRequestWire(raw, repoKey, input.organizationId);
      const name =
        raw && typeof raw === 'object' ? String((raw as { name?: unknown }).name ?? '?') : '?';
      if (!r.ok) {
        refused.push({ name, reason: r.error });
        continue;
      }
      if (seen.has(r.value.name)) {
        refused.push({ name, reason: 'listed twice' });
        continue;
      }
      seen.add(r.value.name);
      parsed.push(r.value);
    }
    // One file per organization and project: another organization's creates of
    // the same repo never see, answer or reset these.
    const organizationId = input.organizationId;
    const path = mcpRequestsPath(repoKey, organizationId ?? '');
    const prev = await readProject(store, path);
    const label = printableMcpText(input.label?.trim() ?? '').slice(0, 128) || prev?.label;
    const doc: ProjectRequests = {
      schema: 1,
      repoKey,
      ...(label ? { label } : {}),
      ...(organizationId ? { organizationId } : {}),
      requests: dict(),
    };
    for (const req of parsed) {
      const fingerprint = mcpRequestFingerprint(req);
      const old = prev?.requests[req.name];
      if (old && old.fingerprint === fingerprint) {
        doc.requests[req.name] = { ...old, request: req };
        continue;
      }
      doc.requests[req.name] = {
        id: mcpRequestId(repoKey, req.name, fingerprint, organizationId ?? ''),
        fingerprint,
        request: req,
        state: 'pending',
        ...(old && (old.state !== 'pending' || old.changed) ? { changed: true } : {}),
        reportedAt: now.toISOString(),
      };
    }
    // A name this report does not carry keeps its answer: what a project asks
    // for depends on the PC (claude's per-project servers), so another PC's
    // create must not reset a remembered no. Only an unanswered one is dropped.
    for (const [name, old] of Object.entries(prev?.requests ?? {})) {
      if (!(name in doc.requests) && old.state !== 'pending') doc.requests[name] = old;
    }
    if (Object.keys(doc.requests).length > 0 || prev) await writeProject(store, doc);
    const views: McpRequestView[] = [];
    for (const s of Object.values(doc.requests)) views.push(await view(store, doc, s));
    return { requests: views.sort((a, b) => a.name.localeCompare(b.name)), refused };
  });
}

export async function listMcpRequests(
  store: McpLibraryStore,
  filter: {
    state?: McpRequestState | 'all';
    project?: string;
    /** Only this organization's requests (a caller's); absent = every one. */
    organizationId?: string;
  } = {},
): Promise<McpRequestView[]> {
  const state = filter.state ?? 'pending';
  const out: McpRequestView[] = [];
  for (const doc of await allProjects(store)) {
    if (!sameOrg(doc, filter.organizationId)) continue;
    if (filter.project && doc.repoKey !== filter.project) continue;
    for (const s of Object.values(doc.requests)) {
      if (state !== 'all' && s.state !== state) continue;
      out.push(await view(store, doc, s));
    }
  }
  return out.sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
}

function sameOrg(doc: ProjectRequests, organizationId: string | undefined): boolean {
  return organizationId === undefined || (doc.organizationId ?? '') === organizationId;
}

/** `GET /mcp-status`'s `requests`: names only, no library reads. */
export async function pendingMcpRequestNames(
  store: McpLibraryStore,
  organizationId?: string,
): Promise<{ name: string; project: string }[]> {
  const out: { name: string; project: string }[] = [];
  for (const doc of await allProjects(store)) {
    if (!sameOrg(doc, organizationId)) continue;
    for (const s of Object.values(doc.requests)) {
      if (s.state === 'pending') out.push({ name: s.request.name, project: doc.repoKey });
    }
  }
  return out;
}

/** Pending requests with the organization that reported them, for the approvals. */
export async function pendingMcpRequests(
  store: McpLibraryStore,
): Promise<{ view: McpRequestView; organizationId?: string }[]> {
  const out: { view: McpRequestView; organizationId?: string }[] = [];
  for (const doc of await allProjects(store)) {
    for (const s of Object.values(doc.requests)) {
      if (s.state !== 'pending') continue;
      out.push({
        view: await view(store, doc, s),
        ...(doc.organizationId ? { organizationId: doc.organizationId } : {}),
      });
    }
  }
  return out;
}

async function findRequest(
  store: McpLibraryStore,
  id: string,
  organizationId: string | undefined,
): Promise<{ doc: ProjectRequests; s: StoredRequest } | null> {
  if (!/^[0-9a-f]{24}$/.test(id)) return null;
  for (const doc of await allProjects(store)) {
    if (!sameOrg(doc, organizationId)) continue;
    for (const s of Object.values(doc.requests)) if (s.id === id) return { doc, s };
  }
  return null;
}

/**
 * This project's earlier version, changed as the request asks: what runs comes
 * from the request; the library's own decisions about the server (on or off,
 * tool policy, timeout, its PC) stay.
 */
function replacedDef(current: McpServerDef, requested: McpServerInput): McpServerInput {
  const next: McpServerInput = { ...current };
  delete (next as Partial<McpServerDef>).version;
  for (const k of ['transport', 'command', 'args', 'url', 'env', 'headers', 'placement'] as const) {
    if (requested[k] === undefined) delete next[k];
    else (next as unknown as Record<string, unknown>)[k] = requested[k];
  }
  if (next.placement !== 'pc') delete next.pcHostId;
  return next;
}

/**
 * Every stored secret goes when a request replaces a server: a value an admin
 * set for the old command or url must not follow a definition someone else
 * approved to another one.
 */
function droppedSecrets(rec: McpServerRecord): Record<string, null> {
  const out: Record<string, null> = {};
  for (const s of rec.secrets) if (s.set) out[s.key] = null;
  return out;
}

async function bindToProject(store: McpLibraryStore, repoKey: string, name: string): Promise<void> {
  await withBindingsLock(async () => {
    const doc = await readBindings(store, { kind: 'mcp', strict: true });
    const next = applyBindingChanges(doc, 'project', repoKey, { [name]: 'include' });
    await store.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(next, null, 2), 'utf8'));
  });
}

/**
 * Answer one version of a request. A yes stores or reuses the library server,
 * then binds it to the project; the library refusing it (another server holds
 * the name) is a conflict and changes nothing.
 */
export function answerMcpRequest(
  store: McpLibraryStore,
  id: string,
  answer: {
    approve: boolean;
    remember?: boolean;
    answeredBy?: string | null;
    /** The caller's organization: another one's request is not found. Absent = any. */
    organizationId?: string;
    /**
     * Whether this caller may answer for the request's project (an admin, or a
     * project the hub knows for the caller's organization). Absent = yes.
     */
    mayAnswer?: (repoKey: string) => Promise<boolean>;
  },
  now: Date = new Date(),
): Promise<{ request: McpRequestView; missingSecrets: string[] }> {
  return withRequestsLock(async () => {
    const found = await findRequest(store, id, answer.organizationId);
    if (!found) {
      throw new McpRequestError(
        'not_found',
        'no such MCP request (it changed since it was listed, or the project no longer asks for it)',
      );
    }
    const { doc, s } = found;
    if (s.state !== 'pending') {
      throw new McpRequestError(
        'conflict',
        `the request for '${s.request.name}' was answered already`,
      );
    }
    if (answer.mayAnswer && !(await answer.mayAnswer(doc.repoKey))) {
      throw new McpRequestError(
        'forbidden',
        `this hub has no box or project of ${doc.repoKey} in your organization, so only an admin can answer its MCP requests`,
      );
    }
    const stamp = {
      answeredAt: now.toISOString(),
      ...(answer.answeredBy ? { answeredBy: answer.answeredBy } : {}),
    };
    let missingSecrets: string[] = [];
    if (answer.approve) {
      const req = s.request;
      const { existing, action } = await libraryAction(store, doc, req);
      if (action.action === 'refuse') throw new McpRequestError('conflict', action.reason);
      // Bound first: a bind that fails leaves no unbound server behind.
      await bindToProject(store, doc.repoKey, req.name);
      let record = existing;
      if (action.action === 'store' && req.body.kind === 'define') {
        try {
          record = await putMcpServer(
            store,
            existing ? replacedDef(existing.def, req.body.def) : req.body.def,
            existing ? { secrets: droppedSecrets(existing) } : {},
          );
        } catch (err) {
          if (err instanceof McpLibraryError) {
            throw new McpRequestError(
              err.code === 'not_found' ? 'conflict' : err.code,
              err.message,
            );
          }
          throw err;
        }
      }
      missingSecrets = (record?.secrets ?? []).filter((x) => !x.set).map((x) => x.key);
      doc.requests[req.name] = { ...s, state: 'approved', ...stamp };
    } else if (answer.remember !== false) {
      doc.requests[s.request.name] = { ...s, state: 'declined', ...stamp };
    } else {
      // Not now: still pending, asked again at the next create.
      return { request: await view(store, doc, s), missingSecrets };
    }
    await writeProject(store, doc);
    return {
      request: await view(store, doc, doc.requests[s.request.name]!),
      missingSecrets,
    };
  });
}

/**
 * A library server was deleted: every approved request naming it is pending
 * again (its binding went with the server), so the next create asks again.
 */
export function reopenMcpRequestsFor(store: McpLibraryStore, name: string): Promise<number> {
  return withRequestsLock(async () => {
    let n = 0;
    for (const doc of await allProjects(store)) {
      const s = doc.requests[name];
      if (!s || s.state !== 'approved') continue;
      doc.requests[name] = { ...s, state: 'pending', changed: true };
      delete doc.requests[name]!.answeredAt;
      delete doc.requests[name]!.answeredBy;
      await writeProject(store, doc);
      n++;
    }
    return n;
  });
}
