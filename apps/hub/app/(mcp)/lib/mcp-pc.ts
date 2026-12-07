// Hub <-> PC MCP servers (docs/mcp-servers-plan.md, Phase 1b): the Settings >
// MCP servers page's comparison of the library with one machine's agent
// configs, and *Pull to Hub* / *Send to <machine>*.
//
// The machine answers for itself through its relay's `pcmcp.*` host actions:
// the hub's own machine in-process, an enrolled device through host-reach
// routing (the skills page's machines). Nothing about a machine is stored here.
// The comparison is the CLI TUI's (`compareMcpServers` in @agentbox/sandbox-core).
// Secret values cross only in pull (machine -> custody) and send (custody ->
// machine); the comparison sees digests made with a nonce of this request.
import { randomBytes } from 'node:crypto';
import {
  canonicalMcpJson,
  listMcpServers,
  McpLibraryError,
  mcpSecretPath,
  mcpSecretRefs,
  MCP_SECRETS_PREFIX,
  parseMcpServerInput,
  putMcpServer,
  readMcpServer,
  type McpLibraryStore,
  type McpServerDef,
  type McpServerInput,
} from '@agentbox/core';
import {
  compareMcpServers,
  defaultMcpPlacement,
  libraryMcpName,
  mcpShape,
  valueDigests,
  mcpSecretDigest,
  mcpValueDigestKey,
  sha256Hex,
  type McpCompareSide,
  type McpInstallTarget,
} from '@agentbox/sandbox-core';
import { mcpGrantPin, mcpPinDifferences, type McpGrantPin } from '@agentbox/config';
import type {
  McpCompareRowView,
  McpCompareView,
  McpPullResultView,
  McpSendResultView,
} from '@agentbox/hub-api';

export interface McpMachine {
  id: string;
  label: string;
  self: boolean;
  online: boolean;
}

/** A machine's answer to one `pcmcp.*` action, or why it gave none. */
export type McpPcReach =
  | { kind: 'result'; exitCode: number; stdout: string; stderr: string }
  | { kind: 'unreachable'; detail?: string; timedOut?: boolean };

export interface McpPcBackendDeps {
  store(): McpLibraryStore | null;
  /** The skills page's machines (enrolled devices + the hub's own machine). */
  machines(): Promise<McpMachine[]>;
  runSelf(method: string, params: unknown): Promise<McpPcReach>;
  /** Absent: this hub routes to no device. */
  runDevice?(
    deviceId: string,
    label: string,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<McpPcReach>;
  /** A server's definition or secrets changed: drop its open upstream sessions. */
  serversChanged?(names: string[]): void;
  compareTimeoutMs?: number;
  deviceActionTimeoutMs?: number;
}

export interface McpPcBackend {
  compare(machineId: string): Promise<McpCompareView>;
  pull(machineId: string, names: string[]): Promise<McpPullResultView[]>;
  send(
    machineId: string,
    names: string[],
    targets: McpInstallTarget[],
    opts?: { overwrite?: boolean },
  ): Promise<McpSendResultView[]>;
}

/** As the skills comparison: a device runs its actions in order, so never wait forever. */
export const MCP_COMPARE_TIMEOUT_MS = 20_000;
/** How long a comparison vouches for what a pull may store. */
export const COMPARE_SNAPSHOT_MS = 15 * 60_000;
/** The PC's confirm counts as a no after 2 min; this is that plus room. */
export const MCP_DEVICE_ACTION_TIMEOUT_MS = 180_000;

/**
 * Start `start` and give up after `ms`. Giving up aborts its signal, which
 * withdraws a device action still parked in the queue (behind a confirm, say),
 * so a late yes there can no longer run it.
 */
function withTimeout(
  start: (signal: AbortSignal) => Promise<McpPcReach>,
  ms: number,
  detail: string,
): Promise<McpPcReach> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    start(ac.signal),
    new Promise<McpPcReach>((done) => {
      timer = setTimeout(() => {
        ac.abort();
        done({ kind: 'unreachable', detail, timedOut: true });
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function reachError(r: McpPcReach, label: string): string {
  if (r.kind === 'unreachable') return r.detail ?? `${label} is offline`;
  if (r.exitCode === 77) return r.stderr.trim() || `declined on ${label}`;
  return r.stderr.trim() || `failed on ${label} (exit ${String(r.exitCode)})`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const strArray = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;

/** What the Server column shows: the command line or the url, never a value of env. */
export function mcpTarget(
  def: Pick<McpServerInput, 'transport' | 'command' | 'args' | 'url'>,
): string {
  if (def.transport !== 'stdio') return def.url ?? '';
  return [def.command ?? '', ...(def.args ?? [])].join(' ').slice(0, 200);
}

interface PcSide extends McpCompareSide {
  def: McpServerInput;
  agents: string[];
  file: string;
  secretKeys: string[];
}

/** A machine's `pcmcp.inventory` answer, checked before any of it is shown. */
export function parseInventory(v: unknown): {
  servers: PcSide[];
  skipped: { name: string; file: string; reason: string }[];
  grants: { name: string; pin: McpGrantPin }[] | null;
  grantsError?: string;
} {
  if (!isRecord(v) || !Array.isArray(v.servers)) throw new Error('not an inventory');
  const servers: PcSide[] = [];
  for (const s of v.servers) {
    if (!isRecord(s) || typeof s.name !== 'string') continue;
    // A device's definition is checked as the library checks one, so a
    // malformed entry is left out rather than failing the whole comparison.
    const parsed = parseMcpServerInput(s.def, { allowPlainSecrets: true });
    if (!parsed.ok || parsed.value.name !== s.name) continue;
    const def = parsed.value;
    const digests = isRecord(s.digests)
      ? Object.fromEntries(
          Object.entries(s.digests).filter((e): e is [string, string] => typeof e[1] === 'string'),
        )
      : undefined;
    servers.push({
      name: s.name,
      def,
      agents: strArray(s.agents) ?? [],
      file: typeof s.file === 'string' ? s.file : '',
      secretKeys: strArray(s.secretKeys) ?? [],
      ...(digests ? { digests } : {}),
    });
  }
  const skipped = Array.isArray(v.skipped)
    ? v.skipped.filter(isRecord).map((x) => ({
        name: String(x.name ?? '?'),
        file: String(x.file ?? ''),
        reason: String(x.reason ?? ''),
      }))
    : [];
  // An older PC sends no grants: unknown, not "none".
  const grants = Array.isArray(v.grants)
    ? v.grants
        .filter(isRecord)
        .filter((g) => typeof g.name === 'string' && isRecord(g.pin))
        .map((g) => ({ name: g.name as string, pin: g.pin as unknown as McpGrantPin }))
    : null;
  return {
    servers,
    skipped,
    grants,
    ...(typeof v.grantsError === 'string' ? { grantsError: v.grantsError.slice(0, 200) } : {}),
  };
}

/** Each pc-placement server's grant state on the machine that answered. */
function grantStates(
  defs: readonly McpServerDef[],
  grants: readonly { name: string; pin: McpGrantPin }[],
): NonNullable<McpCompareView['grants']> {
  return defs
    .filter((d) => d.placement === 'pc')
    .map((d) => {
      const g = grants.find((x) => x.name === d.name);
      if (!g) return { name: d.name, state: 'none' as const };
      let differences: string[];
      try {
        differences = mcpPinDifferences(g.pin, mcpGrantPin(d));
      } catch {
        differences = ['definition'];
      }
      return differences.length === 0
        ? { name: d.name, state: 'granted' as const }
        : { name: d.name, state: 'changed' as const, differences };
    });
}

/** Server -> stored secret key -> custody sha256, in one custody listing. */
async function storedSecretHashes(
  store: McpLibraryStore,
): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>();
  for (const e of await store.list(MCP_SECRETS_PREFIX.replace(/\/$/, ''))) {
    if (!e.path.startsWith(MCP_SECRETS_PREFIX)) continue;
    const [server, key, ...rest] = e.path.slice(MCP_SECRETS_PREFIX.length).split('/');
    if (!server || !key || rest.length > 0) continue;
    const m = out.get(server) ?? {};
    m[key] = e.sha256;
    out.set(server, m);
  }
  return out;
}

const PLACEMENTS = new Set(['box', 'hub', 'pc']);
const TRANSPORTS = new Set(['stdio', 'http', 'sse']);

export function createMcpPcBackend(deps: McpPcBackendDeps): McpPcBackend {
  const store = (): McpLibraryStore => {
    const s = deps.store();
    if (!s) throw new McpLibraryError('invalid_request', 'custody is not enabled on this hub');
    return s;
  };

  const machineOrThrow = async (id: string): Promise<McpMachine> => {
    const m = (await deps.machines()).find((x) => x.id === id);
    if (!m) throw new McpLibraryError('not_found', `no machine '${id}' on this hub`);
    return m;
  };

  const run = (
    m: McpMachine,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<McpPcReach> => {
    if (m.self) return deps.runSelf(method, params);
    if (!m.online || !deps.runDevice) {
      return Promise.resolve({ kind: 'unreachable', detail: `${m.label} is offline` });
    }
    return deps.runDevice(m.id, m.label, method, params, signal);
  };

  const act = (m: McpMachine, method: string, params: unknown): Promise<McpPcReach> =>
    m.self
      ? run(m, method, params)
      : withTimeout(
          (signal) => run(m, method, params, signal),
          deps.deviceActionTimeoutMs ?? MCP_DEVICE_ACTION_TIMEOUT_MS,
          `no answer from ${m.label} in time (was the confirm there answered?)`,
        );

  const gaveUp = (m: McpMachine): string => `not tried: ${m.label} stopped answering`;

  /** The last comparison per machine: what a pull may store (shape and value digests). */
  const lastCompare = new Map<
    string,
    {
      at: number;
      nonce: string;
      servers: Map<string, { shape: string; digests: Record<string, string> }>;
    }
  >();

  return {
    async compare(machineId) {
      const machine = await machineOrThrow(machineId);
      const s = store();
      const listing = await listMcpServers(s);
      const nonce = randomBytes(24).toString('base64url');
      const r = await withTimeout(
        (signal) => run(machine, 'pcmcp.inventory', { nonce }, signal),
        deps.compareTimeoutMs ?? MCP_COMPARE_TIMEOUT_MS,
        `${machine.label} did not answer in time (a confirm may be waiting there)`,
      );
      const hubRow = (def: McpServerDef): NonNullable<McpCompareRowView['hub']> => ({
        placement: def.placement,
        enabled: def.enabled !== false,
        version: def.version,
        transport: def.transport,
        target: mcpTarget(def),
      });
      let inv: ReturnType<typeof parseInventory> | null = null;
      let error: string | undefined;
      if (r.kind === 'result' && r.exitCode === 0) {
        try {
          inv = parseInventory(JSON.parse(r.stdout));
        } catch {
          error = `${machine.label} answered with something that is not an MCP inventory`;
        }
      } else {
        error = reachError(r, machine.label);
      }
      if (!inv) {
        return {
          machine: { ...machine, online: machine.online && r.kind === 'result' },
          ...(error ? { error } : {}),
          rows: listing.servers.map(({ def }) => ({
            name: def.name,
            status: 'unknown' as const,
            agents: def.agents ?? [],
            hub: hubRow(def),
          })),
          outOfSync: 0,
          skipped: [],
        };
      }
      lastCompare.set(machine.id, {
        at: Date.now(),
        nonce,
        servers: new Map(
          inv.servers.map((x) => [x.name, { shape: mcpShape(x.def), digests: x.digests ?? {} }]),
        ),
      });
      const hubSides: (McpCompareSide & { def: McpServerDef })[] = [];
      const allHashes = await storedSecretHashes(s);
      for (const { def } of listing.servers) {
        const hashes = allHashes.get(def.name) ?? {};
        const digests: Record<string, string> = {};
        for (const field of ['env', 'headers'] as const) {
          for (const [k, v] of Object.entries(def[field] ?? {})) {
            const sha = 'literal' in v ? sha256Hex(v.literal) : hashes[v.secret];
            if (sha) digests[mcpValueDigestKey(field, k)] = mcpSecretDigest(nonce, sha);
          }
        }
        hubSides.push({ name: def.name, def, digests });
      }
      const rows = compareMcpServers(inv.servers, hubSides).map((c): McpCompareRowView => {
        const pc = c.pc;
        const hub = c.hub;
        // The machine has that name in an entry the scan could not read: a
        // send must replace it, so the row says so.
        const unreadable =
          c.status === 'hub-only'
            ? inv.skipped.find((x) => libraryMcpName(x.name) === c.name)
            : undefined;
        return {
          name: c.name,
          status: c.status,
          ...(c.differs ? { differs: c.differs } : {}),
          ...(unreadable ? { pcUnreadable: `${unreadable.file}: ${unreadable.reason}` } : {}),
          agents: pc ? pc.agents : (hub?.def.agents ?? []),
          ...(hub ? { hub: hubRow(hub.def) } : {}),
          ...(pc && TRANSPORTS.has(pc.def.transport)
            ? {
                pc: {
                  transport: pc.def.transport,
                  target: mcpTarget(pc.def),
                  file: pc.file,
                  secretKeys: pc.secretKeys,
                  placement: PLACEMENTS.has(pc.def.placement) ? pc.def.placement : 'box',
                },
              }
            : {}),
        };
      });
      return {
        machine,
        rows,
        outOfSync: rows.filter((x) => x.status !== 'same').length,
        skipped: inv.skipped,
        ...(inv.grants && !inv.grantsError
          ? {
              grants: grantStates(
                listing.servers.map((x) => x.def),
                inv.grants,
              ),
            }
          : {}),
        ...(inv.grantsError ? { grantsError: inv.grantsError } : {}),
      };
    },

    async pull(machineId, names) {
      const machine = await machineOrThrow(machineId);
      const s = store();
      const out: McpPullResultView[] = [];
      const changed: string[] = [];
      let stalled = false;
      for (const name of names) {
        if (stalled) {
          out.push({ name, status: 'failed', reason: gaveUp(machine) });
          continue;
        }
        const snap = lastCompare.get(machine.id);
        const seen =
          snap && Date.now() - snap.at < COMPARE_SNAPSHOT_MS ? snap.servers.get(name) : undefined;
        if (!seen) {
          out.push({
            name,
            status: 'failed',
            reason: `compare with ${machine.label} again first: a pull stores only what a comparison showed`,
          });
          continue;
        }
        const r = await act(machine, 'pcmcp.export', { name });
        if (r.kind !== 'result' || r.exitCode !== 0) {
          if (r.kind === 'unreachable' && r.timedOut) stalled = true;
          out.push({ name, status: 'failed', reason: reachError(r, machine.label) });
          continue;
        }
        try {
          const got: unknown = JSON.parse(r.stdout);
          if (!isRecord(got) || !isRecord(got.def) || got.def.name !== name) {
            throw new Error(`${machine.label}'s answer for ${name} is not that server`);
          }
          const secrets = isRecord(got.secrets) ? got.secrets : {};
          if (!Object.values(secrets).every((v) => typeof v === 'string')) {
            throw new Error(`${machine.label}'s answer for ${name} has a secret that is not text`);
          }
          // Only what runs comes from the machine: placement, PC, tool policy,
          // timeout, on / off and owners are the hub's (a device answering
          // `placement: hub` with an internal url and every tool allowed would
          // otherwise have the hub call it).
          const d = got.def;
          const parsed = parseMcpServerInput({
            name,
            transport: d.transport,
            ...(d.command !== undefined ? { command: d.command } : {}),
            ...(d.args !== undefined ? { args: d.args } : {}),
            ...(d.url !== undefined ? { url: d.url } : {}),
            ...(d.env !== undefined ? { env: d.env } : {}),
            ...(d.headers !== undefined ? { headers: d.headers } : {}),
            placement: 'box',
            source: { kind: 'manual' },
          });
          if (!parsed.ok) throw new Error(parsed.error);
          const shape = parsed.value;
          const refs = mcpSecretRefs(shape);
          if (Object.keys(secrets).some((k) => !refs.includes(k))) {
            throw new Error(
              `${machine.label}'s answer for ${name} has a secret the definition does not use`,
            );
          }
          // What is stored must be what the comparison showed.
          if (
            mcpShape(shape) !== seen.shape ||
            canonicalMcpJson(
              valueDigests(snap!.nonce, shape, secrets as Record<string, string>),
            ) !== canonicalMcpJson(seen.digests)
          ) {
            throw new Error(
              `${name} changed on ${machine.label} since the comparison: compare again, then pull`,
            );
          }
          const existing = await readMcpServer(s, name);
          const ex = existing?.def;
          const def: Record<string, unknown> = {
            name,
            transport: shape.transport,
            ...(shape.command !== undefined ? { command: shape.command } : {}),
            ...(shape.args !== undefined ? { args: shape.args } : {}),
            ...(shape.url !== undefined ? { url: shape.url } : {}),
            ...(shape.env !== undefined ? { env: shape.env } : {}),
            ...(shape.headers !== undefined ? { headers: shape.headers } : {}),
            // A new server gets the seed's default, decided here.
            placement: ex ? ex.placement : defaultMcpPlacement(shape),
            ...(ex?.pcHostId ? { pcHostId: ex.pcHostId } : {}),
            ...(ex?.tools ? { tools: ex.tools } : {}),
            ...(ex?.enabled === false ? { enabled: false } : {}),
            ...(ex?.timeoutMs !== undefined ? { timeoutMs: ex.timeoutMs } : {}),
            ...(ex?.userId !== undefined ? { userId: ex.userId } : {}),
            ...(ex?.teamId !== undefined ? { teamId: ex.teamId } : {}),
            agents: strArray(got.agents) ?? [],
            source: {
              kind: 'pc-scan',
              hostId: machine.id,
              file: typeof got.file === 'string' ? got.file.slice(0, 4096) : '',
            },
          };
          // A key the machine's copy no longer references goes with it.
          const changes: Record<string, string | null> = { ...(secrets as Record<string, string>) };
          for (const old of existing?.secrets ?? []) {
            if (!(old.key in changes)) changes[old.key] = null;
          }
          const rec = await putMcpServer(s, def, { name, secrets: changes });
          if (rec.def.version !== existing?.def.version) {
            changed.push(name);
            out.push({ name, status: 'imported' });
          } else {
            out.push({ name, status: 'unchanged' });
          }
        } catch (err) {
          out.push({
            name,
            status: 'failed',
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (changed.length > 0) deps.serversChanged?.(changed);
      return out;
    },

    async send(machineId, names, targets, opts = {}) {
      const machine = await machineOrThrow(machineId);
      const s = store();
      const out: McpSendResultView[] = [];
      let stalled = false;
      for (const name of names) {
        const rec = await readMcpServer(s, name);
        if (!rec) {
          out.push({ name, status: 'failed', reason: `no MCP server '${name}' on the hub` });
          continue;
        }
        const secrets: Record<string, string> = {};
        const missing: string[] = [];
        for (const key of mcpSecretRefs(rec.def)) {
          const found = await s.get(mcpSecretPath(name, key));
          if (found) secrets[key] = found.data.toString('utf8');
          else missing.push(key);
        }
        if (missing.length > 0) {
          out.push({
            name,
            status: 'failed',
            reason: `set its ${missing.join(', ')} on the hub first`,
          });
          continue;
        }
        if (stalled) {
          out.push({ name, status: 'failed', reason: gaveUp(machine) });
          continue;
        }
        // What the PC writes needs the definition only, not the hub's bookkeeping.
        const def: Record<string, unknown> = { ...rec.def };
        delete def.version;
        delete def.userId;
        delete def.teamId;
        const r = await act(machine, 'pcmcp.install', {
          name,
          def,
          secrets,
          targets,
          ...(opts.overwrite ? { overwrite: true } : {}),
        });
        if (r.kind !== 'result' || r.exitCode !== 0) {
          if (r.kind === 'unreachable' && r.timedOut) stalled = true;
          out.push({ name, status: 'failed', reason: reachError(r, machine.label) });
          continue;
        }
        try {
          const got: unknown = JSON.parse(r.stdout);
          const list = isRecord(got) && Array.isArray(got.targets) ? got.targets : null;
          if (!list) throw new Error('unreadable');
          out.push({
            name,
            status: 'sent',
            targets: list.filter(isRecord).map((t) => ({
              target: t.target as McpInstallTarget,
              file: String(t.file ?? ''),
              status: t.status as NonNullable<McpSendResultView['targets']>[number]['status'],
              ...(typeof t.reason === 'string' ? { reason: t.reason } : {}),
            })),
          });
        } catch {
          out.push({
            name,
            status: 'failed',
            reason: `${machine.label} sent an unreadable answer`,
          });
        }
      }
      return out;
    },
  };
}
