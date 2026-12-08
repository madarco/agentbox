import { log } from '@clack/prompts';
import {
  agentConfigVolume,
  isLocalDockerBox,
  liveActivity,
  usageBreakdown,
  usageSummary,
} from '@agentbox/core';
import { AGENT_SYNC_SPECS, resolveProviderDescriptor } from '@agentbox/sandbox-core';
import {
  inspectBox,
  projectCheckpointImageBytes,
  readBoxStatus,
  type BoxRecord,
  type InspectedBox,
} from '@agentbox/sandbox-docker';
import { renderEndpointLines } from '../endpoints-render.js';
import { fmtBytes, fmtMemory } from '../fmt.js';
import { providerForBox } from '../provider/registry.js';
import { probeBoxState } from '../lib/box-live-state.js';
import { agentboxAliasFor, readAgentboxSshAlias } from '@agentbox/sandbox-core';
import { watchRender } from '../watch.js';
import { hubBoxState, type HubApiBox } from '../control-plane/hub-api-client.js';
import { clip } from '../lib/sessions-format.js';
import { providerTakesLocation } from '../lib/cloud-sizing.js';
import { fetchBoxListing } from '../control-plane/hub-list.js';
import { fetchLive, renderLiveSections, renderPersistedSections } from './_status-render.js';
import { handleLifecycleError } from './_errors.js';
import type { BoxMcpStatusView } from '@agentbox/hub-api';
import { fetchBoxMcpQuiet } from './mcp-box.js';

export interface InspectRunOptions {
  json?: boolean;
  watch?: boolean;
  interval?: string;
  /** `--json` also carries the box's library MCP servers (`status` asks for it). */
  mcp?: boolean;
}

function fmtLimit(n: number | null | undefined, unit: string): string {
  return n && n > 0 ? `${String(n)}${unit}` : 'unlimited';
}

async function renderText(i: InspectedBox): Promise<string> {
  const lim = i.record.resourceLimits;
  // checkpoint image size only when this box was started from one; otherwise
  // skip the row (no image -> no number to show, and projectCheckpointImageBytes
  // needs an explicit checkpoint name to resolve).
  const ckptName = i.record.checkpointSource?.ref;
  const projectRoot = i.record.projectRoot ?? i.record.workspacePath;
  const ckptBytes = ckptName ? await projectCheckpointImageBytes(projectRoot, ckptName) : null;
  const lines: string[] = [
    `id            ${i.record.id}`,
    `name          ${i.record.name}`,
    `container     ${i.record.container}`,
    `image         ${i.record.image}`,
    `state         ${i.state}`,
    `workspace     ${i.record.workspacePath}  (container fs at /workspace)`,
    `project       ${i.record.projectRoot ?? '(unset — pre-feature box)'}`,
    `n             ${typeof i.record.projectIndex === 'number' ? String(i.record.projectIndex) : '(none)'}`,
    `claude config ${i.record.claudeConfigVolume ?? '(none)'}`,
    `claude session ${renderClaudeSession(i)}`,
    `claude activity ${renderClaudeActivity(i)}`,
    `codex config  ${i.record.codexConfigVolume ?? '(none)'}`,
    `codex session ${renderCodexSession(i)}`,
    `codex activity ${renderCodexActivity(i)}`,
    `opencode cfg  ${i.record.opencodeConfigVolume ?? '(none)'}`,
    `opencode sess ${renderOpencodeSession(i)}`,
    ...renderOtherAgents(i),
    `shells        ${renderShells(i)}`,
    `persisted     ${renderPersisted(i)}`,
    `playwright    ${i.record.withPlaywright ? 'yes' : 'no'}`,
    `env files     ${i.record.withEnv ? 'yes' : 'no'}`,
    'endpoints',
    ...renderEndpoints(i),
    `mem limit     ${lim?.memoryBytes ? fmtBytes(lim.memoryBytes) : 'unlimited'}`,
    `cpu limit     ${fmtLimit(lim?.cpus, '')}`,
    `pids limit    ${fmtLimit(lim?.pidsLimit, '')}`,
    `disk limit    ${lim?.disk ? `${lim.disk} (best-effort; no-op on overlay2/macOS)` : 'unlimited'}`,
    `snapshot dir  ${i.record.snapshotDir ?? '(none)'}`,
    `snapshot size ${fmtBytes(i.snapshotSizeBytes)}`,
    `checkpoint    ${renderCheckpoint(i, ckptBytes)}`,
    `host export   ${i.hostPaths.mergedExport}  (run \`agentbox open\` to refresh)`,
    `created       ${i.record.createdAt}`,
    ...(await hubLiveLines(i.record)),
  ];

  // Append the same service/task/port detail plain `status` shows: live from the
  // in-box daemon when running, else the persisted snapshot.
  const live = await fetchLive(i.state, i.record.container);
  if (live) {
    // Label the source: the `persisted` row above shows snapshot counts, so
    // flag these sections as live to explain any disagreement with it.
    lines.push('', '(live from agentbox-ctl)', '', ...renderLiveSections(live));
  } else if (i.persistedStatus) {
    lines.push('', `(persisted snapshot from ${i.persistedStatus.timestamp})`, '');
    lines.push(...renderPersistedSections(i.persistedStatus));
  }
  return lines.join('\n');
}

/**
 * One row per agent WITHOUT a hand-written block above.
 *
 * The three rows above read `InspectedBox`'s legacy named session fields, which
 * exist only for claude/codex/opencode. Rather than grow a fourth set of named
 * fields through `inspectBox` for every agent added, anything else is rendered
 * generically off the keyed maps — which also covers an agent installed by
 * `agentbox agent add`, that can never have a named field at all.
 */
function renderOtherAgents(i: InspectedBox): string[] {
  const legacy = new Set(['claude', 'codex', 'opencode']);
  const out: string[] = [];
  for (const spec of AGENT_SYNC_SPECS) {
    if (legacy.has(spec.id) || spec.hidden) continue;
    const volume = agentConfigVolume(i.record, spec.id) ?? '(none)';
    const entry = i.persistedStatus?.agents?.[spec.id];
    const activity = entry
      ? `${entry.state}${entry.sessionTitle ? ` — ${entry.sessionTitle}` : ''}`
      : '(none)';
    out.push(`${spec.id.padEnd(8)} cfg  ${volume}`, `${spec.id.padEnd(8)} act  ${activity}`);
  }
  return out;
}

/**
 * The box's row on the hub, for what only the hub knows: the session title,
 * working-on line and tokens (docs/agent-live-status-plan.md). Matched by id
 * only: names repeat across projects.
 *
 * Read-only and quiet: a stopped local hub is never started (that would print
 * its spinner into `--json` and spawn a daemon from a status read), and a
 * cached listing is not live status. Either way: no row, no block.
 */
export async function hubRowFor(box: Pick<BoxRecord, 'id'>): Promise<HubApiBox | null> {
  try {
    // Every hub's rows: a box this machine runs beside a control box is listed
    // by this machine's hub. Only a live row is status.
    const { sources } = await fetchBoxListing({ quiet: true });
    for (const source of sources) {
      const row = source.boxes.find((b) => b.id === box.id);
      if (row) return source.stale ? null : row;
    }
    return null;
  } catch {
    return null;
  }
}

async function hubLiveLines(box: Pick<BoxRecord, 'id'>): Promise<string[]> {
  return renderAgentLiveLines(await hubRowFor(box));
}

/**
 * `--json`'s view of the same: the hub's `agentStatus`, or null without a hub,
 * and a running vz box's `memory` when the hub has it.
 */
async function hubLiveJson(
  box: Pick<BoxRecord, 'id'>,
): Promise<{ agentLive: HubApiBox['agentStatus'] | null; memory?: HubApiBox['memory'] }> {
  const row = await hubRowFor(box);
  return { agentLive: row?.agentStatus ?? null, ...(row?.memory ? { memory: row.memory } : {}) };
}

/** `memory        3.6 / 8 GB` for a running vz box the hub could read; nothing otherwise. */
export function memoryLines(row: Pick<HubApiBox, 'memory'> | null): string[] {
  return row?.memory ? [`memory        ${fmtMemory(row.memory)}`] : [];
}

const LIVE_LABEL_WIDTH = 16;

/**
 * One block per agent the hub has live status for; nothing when none. The
 * agent's state and working-on line only while the box runs: a paused or
 * stopped box keeps its last snapshot, which can still say `working`.
 */
export function renderAgentLiveLines(b: HubApiBox | null): string[] {
  const out: string[] = [];
  const running = b !== null && hubBoxState(b) === 'running';
  for (const [agent, e] of Object.entries(b?.agentStatus ?? {})) {
    const activity = running ? liveActivity(e) : undefined;
    const usage = usageSummary(e.usage);
    if (!e.sessionTitle && !activity && !usage) continue;
    const label = `${clip(agent, LIVE_LABEL_WIDTH - 7)} (hub)`;
    const state = running && e.state ? clip(e.state, 40) : '';
    out.push(`${label.padEnd(LIVE_LABEL_WIDTH)}${state}`.trimEnd());
    if (e.sessionTitle) out.push(`  title         ${clip(e.sessionTitle, 200)}`);
    if (activity) out.push(`  working on    ${clip(activity, 200)}`);
    if (usage) {
      out.push(`  tokens        ${usage}`);
      const detail = usageBreakdown(e.usage)
        .filter(([k]) => k !== 'cost')
        .map(([k, v]) => `${k} ${v}`)
        .join(', ');
      out.push(`                ${detail}`);
    }
  }
  return out;
}

function renderCheckpoint(i: InspectedBox, sizeBytes: number | null): string {
  const src = i.record.checkpointSource;
  if (!src || !i.record.checkpointImage) return '(none)';
  const sizePart = sizeBytes !== null ? ` ${fmtBytes(sizeBytes)}` : '';
  return `${src.ref} (${src.type}, chain ${src.chain.length}) → ${i.record.checkpointImage}${sizePart}`;
}

function renderClaudeSession(i: InspectedBox): string {
  if (i.claudeSession === null) return '(n/a — box not running)';
  if (!i.claudeSession.running) return `not running ("${i.claudeSession.sessionName}")`;
  const since = i.claudeSession.startedAt ? ` since ${i.claudeSession.startedAt}` : '';
  return `running ("${i.claudeSession.sessionName}")${since}`;
}

function renderCodexSession(i: InspectedBox): string {
  if (i.codexSession === null) return '(n/a — box not running)';
  if (!i.codexSession.running) return `not running ("${i.codexSession.sessionName}")`;
  const since = i.codexSession.startedAt ? ` since ${i.codexSession.startedAt}` : '';
  const title = i.persistedStatus?.codex?.sessionTitle;
  return `running ("${i.codexSession.sessionName}")${since}${title ? ` — ${title}` : ''}`;
}

function renderCodexActivity(i: InspectedBox): string {
  const c = i.persistedStatus?.codex;
  if (!c) return '(none)';
  return `${c.state}${c.updatedAt ? ` (updated ${c.updatedAt})` : ''}`;
}

function renderOpencodeSession(i: InspectedBox): string {
  if (i.opencodeSession === null) return '(n/a — box not running)';
  if (!i.opencodeSession.running) return `not running ("${i.opencodeSession.sessionName}")`;
  const since = i.opencodeSession.startedAt ? ` since ${i.opencodeSession.startedAt}` : '';
  const title = i.persistedStatus?.opencode?.sessionTitle;
  return `running ("${i.opencodeSession.sessionName}")${since}${title ? ` — ${title}` : ''}`;
}

function renderClaudeActivity(i: InspectedBox): string {
  const c = i.persistedStatus?.claude;
  if (!c) return '(none)';
  return `${c.state}${c.updatedAt ? ` (updated ${c.updatedAt})` : ''}`;
}

function renderShells(i: InspectedBox): string {
  if (i.state !== 'running') return '(n/a — box not running)';
  const s = i.shellSessions;
  if (s.length === 0) return 'none';
  return `${String(s.length)} (${s.map((x) => x.label).join(', ')})`;
}

function renderPersisted(i: InspectedBox): string {
  const s = i.persistedStatus;
  if (!s) return '(none)';
  return (
    `${s.timestamp} ` +
    `(${String(s.services.length)} svc, ${String(s.tasks.length)} tasks, ${String(s.ports.length)} ports)`
  );
}

function renderEndpoints(i: InspectedBox): string[] {
  const lines = renderEndpointLines(i.endpoints, process.stdout);
  return lines.length > 0 ? lines : ['  (none)'];
}

/**
 * `agentbox inspect` for cloud boxes: skips the Docker-specific probes
 * (`docker exec`, `docker inspect`, tmux session info) and renders what the
 * cloud provider can cheaply give us — state via probeState, endpoints from
 * preview URLs, persisted box-status snapshot mirrored from the in-sandbox
 * relay.
 */
async function renderCloudText(box: BoxRecord): Promise<string> {
  const provider = await providerForBox(box);
  const [state, row] = await Promise.all([
    // A hub that did not answer is not a destroyed box: say so, never `missing`.
    probeBoxState(provider, box).catch(
      (err: unknown) => `unknown (${err instanceof Error ? err.message : String(err)})`,
    ),
    hubRowFor(box),
  ]);
  const persisted = await readBoxStatus(box);
  const alias = agentboxAliasFor(box.name);
  const sshAlias = await readAgentboxSshAlias(alias);
  const lim = box.resourceLimits;
  const lines: string[] = [
    `id            ${box.id}`,
    `name          ${box.name}`,
    `provider      ${box.provider ?? 'docker'}`,
    `sandboxId     ${box.cloud?.sandboxId ?? '(none)'}`,
    ...cloudPlacementLines(box),
    `image         ${box.image}`,
    `state         ${state}`,
    ...memoryLines(row),
    `workspace     ${box.workspacePath}  (sandbox fs at /workspace)`,
    `project       ${box.projectRoot ?? '(unset)'}`,
    `n             ${typeof box.projectIndex === 'number' ? String(box.projectIndex) : '(none)'}`,
    `claude activity ${renderClaudeActivityCloud(persisted)}`,
    `codex activity ${renderCodexActivityCloud(persisted)}`,
    `web port      ${box.cloud?.webPort ?? '(none)'}`,
    `web preview   ${webPreviewLine(box)}`,
    `relay preview ${box.cloud?.relayPreviewUrl ?? '(unresolved)'}`,
    `bridge token  ${box.cloud?.bridgeToken ? '(set)' : '(unset)'}`,
    `ssh alias     ${alias}${sshAlias ? '' : ` (run \`agentbox shell ${box.name} --ssh-config\` to write it)`}`,
    `ssh identity  ${sshAlias?.identityFile ?? '(none — write the alias first)'}`,
    `playwright    ${box.withPlaywright ? 'yes' : 'no'}`,
    `env files     ${box.withEnv ? 'yes' : 'no'}`,
    `mem limit     ${lim?.memoryBytes ? fmtBytes(lim.memoryBytes) : 'unlimited'}`,
    `cpu limit     ${fmtLimit(lim?.cpus, '')}`,
    `pids limit    ${fmtLimit(lim?.pidsLimit, '')}`,
    `persisted     ${persisted ? `${persisted.timestamp} (${String(persisted.services.length)} svc, ${String(persisted.tasks.length)} tasks, ${String(persisted.ports.length)} ports)` : '(none)'}`,
    `created       ${box.createdAt}`,
    ...renderAgentLiveLines(row),
  ];

  // Cloud boxes have no host container to `docker exec` into, so the persisted
  // snapshot (mirrored by the host poller) is the only source for task/service
  // detail. Surface it instead of just the count line above.
  if (persisted) {
    lines.push('', ...renderPersistedSections(persisted));
  }
  return lines.join('\n');
}

/**
 * `size` / `location` as recorded at create. Each line appears only where the
 * provider has the knob (or the record carries a value): remote-docker has no
 * size, vercel/e2b no location. The location is where the box landed when the
 * provider reported it, else the one asked for.
 */
export function cloudPlacementLines(box: Pick<BoxRecord, 'provider' | 'cloud'>): string[] {
  const provider = box.provider ?? 'docker';
  const descriptor = resolveProviderDescriptor(provider);
  const lines: string[] = [];
  const size = box.cloud?.size ?? box.cloud?.landedSize;
  if (size || descriptor?.sizes?.length) {
    // A bake-time size (daytona snapshots, e2b templates) is the baked one, not a default.
    const unset = descriptor?.sizeAppliesAt === 'bake' ? '(set at bake)' : '(provider default)';
    lines.push(`size          ${size ?? unset}`);
  }
  const location = box.cloud?.landedLocation ?? box.cloud?.location;
  if (location || providerTakesLocation(provider)) {
    lines.push(`location      ${location ?? '(provider default)'}`);
  }
  return lines;
}

function webPreviewLine(box: BoxRecord): string {
  const port = box.cloud?.webPort;
  if (port === undefined) return '(none)';
  const url = box.cloud?.previewUrls?.[port];
  return url ?? '(unresolved — re-run `agentbox url` to refresh)';
}

function renderClaudeActivityCloud(persisted: Awaited<ReturnType<typeof readBoxStatus>>): string {
  const c = persisted?.claude;
  if (!c) return "(none — host poller hasn't mirrored status yet)";
  return `${c.state}${c.updatedAt ? ` (updated ${c.updatedAt})` : ''}`;
}

function renderCodexActivityCloud(persisted: Awaited<ReturnType<typeof readBoxStatus>>): string {
  const c = persisted?.codex;
  if (!c) return '(none)';
  return `${c.state}${c.updatedAt ? ` (updated ${c.updatedAt})` : ''}`;
}

/** `{mcp}` for the JSON output when a hub answered. */
async function mcpField(
  view: Promise<BoxMcpStatusView | null>,
): Promise<{ mcp?: BoxMcpStatusView }> {
  const v = await view;
  return v ? { mcp: v } : {};
}

// `agentbox inspect` was folded into `agentbox status --inspect`; this is the
// extracted body, called by status.ts with an already-resolved box.
export async function runInspect(box: BoxRecord, opts: InspectRunOptions): Promise<void> {
  try {
    if (opts.json && opts.watch) {
      log.error('cannot combine --json with --watch');
      process.exit(2);
    }
    const isCloud = !isLocalDockerBox(box);
    if (opts.watch) {
      await watchRender(
        async () =>
          isCloud ? await renderCloudText(box) : await renderText(await inspectBox(box.id)),
        opts.interval,
      );
      return;
    }
    if (isCloud) {
      // Provider-level inspect gives us state + endpoints; for JSON we surface
      // the box record + a probeState (cheap), avoiding heavy SDK round-trips.
      if (opts.json) {
        const live = hubLiveJson(box);
        const mcp = opts.mcp ? fetchBoxMcpQuiet(box) : Promise.resolve(null);
        const provider = await providerForBox(box);
        const state = await probeBoxState(provider, box).catch(() => 'unknown' as const);
        const persisted = await readBoxStatus(box);
        process.stdout.write(
          JSON.stringify(
            {
              record: box,
              state,
              persistedStatus: persisted,
              ...(await live),
              ...(await mcpField(mcp)),
            },
            null,
            2,
          ) + '\n',
        );
      } else {
        process.stdout.write((await renderCloudText(box)) + '\n');
      }
      return;
    }
    if (opts.json) {
      const [result, live, mcp] = await Promise.all([
        inspectBox(box.id),
        hubLiveJson(box),
        mcpField(opts.mcp ? fetchBoxMcpQuiet(box) : Promise.resolve(null)),
      ]);
      process.stdout.write(JSON.stringify({ ...result, ...live, ...mcp }, null, 2) + '\n');
      return;
    }
    process.stdout.write((await renderText(await inspectBox(box.id))) + '\n');
  } catch (err) {
    handleLifecycleError(err);
  }
}
