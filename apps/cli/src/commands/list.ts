import { log } from '@clack/prompts';
import {
  LEGACY_AGENT_STATUS_KEYS,
  isSshForwardProvider,
  type AgentStatusEntry,
} from '@agentbox/core';
import { execa } from 'execa';
import { findProjectRoot, projectBaseName } from '@agentbox/config';
import { repoMatchKey } from '@agentbox/relay';
import { readState, serviceAgentForBox } from '@agentbox/sandbox-core';
import { Command } from 'commander';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { boxLabel } from '../box-label.js';
import { fmtMemoryShort } from '../fmt.js';
import { hyperlink } from '../hyperlink.js';
import {
  hubBoxAgentStatus,
  hubBoxFolder,
  hubBoxProjectKey,
  hubBoxProjectName,
  hubBoxState,
} from '../control-plane/hub-api-client.js';
import { clip } from '../lib/sessions-format.js';
import { subscriptionText } from '../lib/credentials-view.js';
import type { HubApiBox } from '../control-plane/hub-api-client.js';
import {
  cacheAge,
  fetchBoxListing,
  type BoxListing,
  type HubListing,
  type ListedHubBox,
} from '../control-plane/hub-list.js';
import { hubUnauthorizedHint } from '../control-plane/unauthorized-hint.js';
import { hubHeading } from '../control-plane/hub-targets.js';
import { withWatchOptions, watchRender, type WatchableOptions } from '../watch.js';
import type { AgentId } from '@agentbox/core';

interface ListOptions extends WatchableOptions {
  json?: boolean;
  global?: boolean;
  live?: boolean;
  cmux?: boolean;
  herdr?: boolean;
}

/** A table cell: the (possibly OSC-8-wrapped) text to print + its visible width. */
interface Cell {
  text: string;
  width: number;
}

const plain = (s: string): Cell => ({ text: s, width: s.length });

/** The display label for a box: its cosmetic `displayName`, else `name`, else
 *  the hub-computed `task`, else the id. `name` is absent on the hosted path. */
function boxLabelOf(b: HubApiBox): string {
  return boxLabel({ name: b.name ?? b.task ?? b.id, displayName: b.displayName ?? undefined });
}

/**
 * Shorten `s` to `n` visible chars, keeping the head and the final path
 * segment with `…` in the middle (`/Users/marco/Pr…/test-workspace`). Falls
 * back to a plain head+ellipsis when the tail alone won't fit.
 */
function middleTruncate(s: string, n: number): string {
  if (s.length <= n) return s;
  if (n <= 1) return s.length > 0 ? '…' : '';
  const slash = s.lastIndexOf('/');
  const tail = slash >= 0 ? s.slice(slash) : '';
  // Need room for at least one head char + ellipsis + the whole tail.
  if (tail.length > 0 && tail.length + 2 <= n) {
    const head = s.slice(0, n - 1 - tail.length);
    return `${head}…${tail}`;
  }
  return s.slice(0, n - 1) + '…';
}

/**
 * Compact, clickable URL for the box: the box's web endpoint when present, else
 * its VNC desktop, followed by a `(VNC)` link when both exist. Display is the
 * bare `host[:port]` (no scheme, no query) so the VNC password in the query
 * string stays out of the table; the OSC-8 target keeps the full URL so a click
 * still works. Both endpoints come off the hub's Box payload (Step 3), not a
 * client-side provider probe.
 */
function urlCell(
  b: HubApiBox,
  stream: NodeJS.WriteStream,
  hub: HubLinkTarget | undefined,
  forwardLinks?: ForwardLinks,
): Cell {
  const web = b.webUrl ?? undefined;
  const forward = forwardLinks ? forwardLinkTargets(b, forwardLinks.local, true) : null;
  const vnc = (forward ? forward.vnc : vncLinkTarget(b, hub)) ?? undefined;
  // The DISPLAYED host is always a direct box URL — never the hub's own host,
  // which a minted `(VNC)` link points at.
  const primary = web ?? b.vncUrl ?? undefined;
  // ...but the CLICK may go somewhere else. See `webLinkTarget`.
  const primaryHref = forward
    ? (forward.web ?? undefined)
    : ((web ? webLinkTarget(b, hub) : undefined) ?? primary);

  const parts: Cell[] = [];
  if (primary) {
    let display: string;
    try {
      display = new URL(primary).host;
    } catch {
      display = primary;
    }
    // A forward box with no hub here to resolve it: its recorded URL is a port on
    // the control box's loopback, so print the host without a link.
    const href = forward ? primaryHref : (primaryHref ?? primary);
    parts.push({
      text: href ? hyperlink(display, href, stream) : display,
      width: display.length,
    });
  }
  if (vnc && vnc !== primary) {
    const label = '(VNC)';
    parts.push({ text: hyperlink(label, vnc, stream), width: label.length });
  }
  if (parts.length === 0) return plain('');
  const sep = ' ';
  return {
    text: parts.map((p) => p.text).join(sep),
    width: parts.reduce((a, p) => a + p.width, 0) + sep.length * (parts.length - 1),
  };
}

export type HubLinkTarget = NonNullable<HubListing['target']>;

/** This machine's hub, and the boxes adopted into its state, for {@link forwardLinkTargets}. */
export interface ForwardLinkHub {
  target: Pick<HubLinkTarget, 'url' | 'apiKey'>;
  /**
   * Local record id by the control box's box id, and by `sandbox:<sandboxId>`:
   * a re-adopt matched on the sandbox keeps the record's own id, which this
   * machine's hub knows the box by.
   */
  adopted: ReadonlyMap<string, string>;
}

/** {@link ForwardLinkHub.adopted} from this machine's records. */
export function adoptedIndex(
  boxes: readonly { id: string; cloud?: { sandboxId?: string } }[],
): Map<string, string> {
  const index = new Map<string, string>();
  for (const b of boxes) {
    index.set(b.id, b.id);
    if (b.cloud?.sandboxId) index.set(`sandbox:${b.cloud.sandboxId}`, b.id);
  }
  return index;
}

/** Passed for a section listed by a control box on another machine; `local` may be absent. */
interface ForwardLinks {
  local?: ForwardLinkHub;
}

/**
 * The link targets of an SSH-forward box (hetzner, DO) listed by a control box on
 * another machine (`remoteSection`), or null for any other row (the usual
 * targets apply). Its recorded URLs are ports
 * on the control box's loopback, so both clicks go to THIS machine's hub, which
 * opens its own forward: its `/boxes/:id/web` and `/vnc` redirects. Only for a
 * box adopted here (that hub knows no other) and running; otherwise no link.
 */
export function forwardLinkTargets(
  b: HubApiBox,
  local: ForwardLinkHub | undefined,
  remoteSection: boolean,
): { web: string | null; vnc: string | null } | null {
  if (!remoteSection) return null;
  if (!(b.sshForwardLinks ?? isSshForwardProvider(b.provider))) return null;
  const localId =
    local?.adopted.get(b.id) ??
    (b.sandboxId ? local?.adopted.get(`sandbox:${b.sandboxId}`) : undefined);
  if (!local || localId === undefined || effectiveState(b) !== 'running') {
    return { web: null, vnc: null };
  }
  const base = local.target.url.replace(/\/+$/, '');
  const q = local.target.apiKey ? `?token=${encodeURIComponent(local.target.apiKey)}` : '';
  const link = (kind: 'web' | 'vnc') => `${base}/boxes/${encodeURIComponent(localId)}/${kind}${q}`;
  return { web: b.webUrl ? link('web') : null, vnc: b.vncEnabled === true ? link('vnc') : null };
}

/**
 * The `(VNC)` link target for a box: its static `vncUrl` when the payload has
 * one (docker / hetzner, which register a Portless alias), else a link into the
 * OWNING hub's `/boxes/:id/vnc` redirect, which mints a fresh signed URL
 * server-side at click time.
 *
 * That indirection is the whole point: a cloud provider's signed preview URL
 * expires within the hour, so a URL printed into a table row would be dead by
 * the time it's clicked. Null when VNC is off, the box isn't running, or we have
 * no live hub to link into (a stale/cached listing).
 */
export function vncLinkTarget(b: HubApiBox, hub: HubLinkTarget | undefined): string | null {
  if (b.vncUrl) return b.vncUrl;
  if (!hub || b.vncEnabled !== true) return null;
  if (effectiveState(b) !== 'running') return null;
  // `?token=` is how proxy.ts authorizes a click on a token-gated localhost hub:
  // it swaps the param for the session cookie and redirects to the clean URL.
  // A remote control box runs the password profile, where the API key gates only
  // /api/v1 — so omit it there rather than printing a secret that buys nothing,
  // and let the click land on /signin instead.
  const base = hub.url.replace(/\/+$/, '');
  const q = hub.mode === 'local' && hub.apiKey ? `?token=${encodeURIComponent(hub.apiKey)}` : '';
  return `${base}/boxes/${encodeURIComponent(b.id)}/vnc${q}`;
}

/**
 * Where a click on the web URL should actually land.
 *
 * For a TUI agent's box the recorded `webUrl` is the answer. For a SERVICE agent
 * it is not, for two independent reasons, and the box list is exactly where both
 * bite:
 *
 *  - its UI needs a sign-in token the recorded URL does not carry, so a direct
 *    click opens an unauthenticated page;
 *  - on an SSH-forward provider (hetzner, digitalocean) the recorded port is a
 *    snapshot, and the live forward can differ by the time the row is clicked.
 *
 * So the click goes through the owning hub's `/boxes/:id/web`, which resolves
 * live and appends the agent's `#token=` — the same indirection, and the same
 * reasoning, as {@link vncLinkTarget}. The DISPLAYED text stays the direct box
 * host either way: the hub's own host in the table would tell the reader
 * nothing about where their box is.
 *
 * Falls back to the direct URL when there is no live hub to link into (a stale
 * or cached listing) or the box is not running — a redirect would only 409.
 */
export function webLinkTarget(b: HubApiBox, hub: HubLinkTarget | undefined): string | null {
  const web = b.webUrl ?? null;
  if (!web) return null;
  // NOT `b.agent` alone: the hub fills that from `lastAgent`, which is
  // "whichever agent ran most recently" and is overwritten by an `agentbox
  // claude` inside an OpenClaw box while its gateway keeps serving. Reading only
  // that would decide the box has no UI to sign in to — the exact failure
  // `serviceAgentForBox` exists to prevent, so use it, over every agent the
  // payload knows about.
  const agents = Object.keys(hubBoxAgentStatus(b));
  const service = serviceAgentForBox({ lastAgent: b.agent, agents });
  if (!service) return web;
  // LOCAL hubs only. `/boxes/:id/web` landed 2026-09-08, two weeks after
  // `/boxes/:id/vnc`, so a control box deployed in between serves the VNC
  // redirect but 404s this one — and unlike `agentbox url`, a printed link
  // cannot catch that and fall back. A local hub is spawned from this CLI's own
  // bundle, so it always has the route. A remote hub keeps the direct URL,
  // which is what it had before this change.
  if (!hub || hub.mode !== 'local' || effectiveState(b) !== 'running') return web;
  // `?token=` is how proxy.ts authorizes a click on a token-gated localhost hub.
  const base = hub.url.replace(/\/+$/, '');
  const q = hub.apiKey ? `?token=${encodeURIComponent(hub.apiKey)}` : '';
  return `${base}/boxes/${encodeURIComponent(b.id)}/web${q}`;
}

/** The project's name, linked to its folder when that is on this machine. */
function projectCell(b: HubApiBox, target: number, stream: NodeJS.WriteStream): Cell {
  const display = middleTruncate(hubBoxProjectName(b) ?? '', target);
  const folder = hubBoxFolder(b);
  if (!folder || !existsSync(folder)) return plain(display);
  return {
    text: hyperlink(display, pathToFileURL(folder).href, stream),
    width: display.length,
  };
}

/**
 * The merged AGENT column: every agent reporting in this box, annotated with its
 * activity state (working/idle/…) or named bare when it is up but silent.
 * Comma-joined when more than one; `-` when none.
 *
 * `state === 'unknown'` is treated as "no activity" — the supervisor seeds that
 * default, so showing it would put a spurious `claude:unknown` on nearly every
 * row. An agent that is up but silent is inferred from a session title (the hub
 * Box carries no per-agent running flag), which is a slightly weaker signal than
 * the old local shell probe but the best the payload exposes.
 *
 * Iterates the status map, so an agent this build has never heard of still shows
 * up. It used to name the three built-ins one at a time, which is why OpenCode —
 * whose plugin has always reported a real state — could only ever render as a
 * bare `opencode`.
 */
function agentSummary(b: HubApiBox): string {
  // A non-running box can't have a live agent; its persisted status (the source
  // of these fields) is the last snapshot before it stopped, so showing
  // `claude:idle` next to `paused`/`stopped` would be contradictory.
  if (effectiveState(b) !== 'running') return '-';
  const agents: string[] = [];
  for (const [agent, entry] of sortedAgentStatus(b)) {
    if (entry.state !== 'unknown') agents.push(`${agent}:${entry.state}`);
    else if (entry.sessionTitle) agents.push(agent);
  }
  return agents.length > 0 ? agents.join(', ') : '-';
}

/**
 * The SUBSCRIPTION column: the account each agent runs on, `default` for an
 * agent on its own default login, else `<agent> <account>` (a borrower shows
 * its lender's, e.g. `codex default`). Read off the Box payload alone (the hub's
 * `subscriptions`, or `accounts` from an older hub): no request per box.
 */
export function subscriptionSummary(
  b: Pick<HubApiBox, 'subscriptions' | 'accounts' | 'agents' | 'lastAgent'>,
): string {
  const subs =
    b.subscriptions ??
    Object.fromEntries(
      (b.agents?.length ? b.agents : b.lastAgent ? [b.lastAgent] : []).map((a) => [
        a,
        `${a}/${b.accounts?.[a] ?? 'default'}`,
      ]),
    );
  const cells = [
    ...new Set(
      Object.entries(subs).map(([agent, sub]) =>
        sub === `${agent}/default` ? 'default' : subscriptionText(sub),
      ),
    ),
  ];
  return cells.length > 0 ? cells.join(', ') : '-';
}

/**
 * The working-on line under a box row: one per agent that is `working` and has
 * a hub-derived activity, cut to the terminal width. Only `working`, narrower
 * than the hub web's rule on purpose: `ls` is a glance at what is running, and a
 * box waiting on you already says so in the AGENT column.
 */
export function workingOnLines(b: HubApiBox, width: number): string[] {
  if (effectiveState(b) !== 'running' || !b.agentStatus) return [];
  const out: string[] = [];
  for (const [agent] of sortedAgentStatus(b)) {
    const raw = b.agentStatus[agent];
    if (raw?.state !== 'working' || !raw.activity) continue;
    // One column short of the width, so a full line never wraps on terminals
    // that wrap at the last column.
    out.push(`   ${clip(`> ${agent}: ${raw.activity}`, Math.max(8, width - 4))}`);
  }
  return out;
}

/**
 * The Remote Control line under a box row: one per agent that printed a
 * takeover link (antigravity's `--remote-control`). Never clipped: a cut link
 * does not open.
 */
export function remoteControlLines(b: HubApiBox): string[] {
  if (effectiveState(b) !== 'running') return [];
  return sortedAgentStatus(b)
    .filter(([, e]) => e.remoteControlUrl)
    .map(([agent, e]) => `   ${agent} remote control: ${e.remoteControlUrl}`);
}

/**
 * A box's agents in a stable display order: the built-ins first, in their
 * historical claude > codex > opencode precedence, then anything else
 * alphabetically. Order matters because it decides which agent `primaryAgent`
 * picks and how the AGENT column reads, and it must not jitter between polls.
 */
function sortedAgentStatus(b: HubApiBox): Array<[string, AgentStatusEntry]> {
  const rank = (id: string): number => {
    const i = LEGACY_AGENT_STATUS_KEYS.indexOf(id);
    return i === -1 ? LEGACY_AGENT_STATUS_KEYS.length : i;
  };
  return Object.entries(hubBoxAgentStatus(b)).sort(
    ([a], [c]) => rank(a) - rank(c) || a.localeCompare(c),
  );
}

// ---- compact rendering for the cmux dock sidebar (`--cmux`) ----------------
// A narrow (~22-col) Ghostty section can't fit the wide table, so we render two
// short lines per box (name, then a coloured glyph + agent + activity) modeled
// on the dashboard sidebar's `activityCell`. The colour map mirrors
// `mapActivityToWorkspace` in terminal/cmux-status.ts (blue=working,
// amber=needs-input, red=error, dim=idle).

type CmuxAgent = AgentId;

/** 256-colour SGR codes, keyed by the activity colour bucket. */
const CMUX_COLOR: Record<'blue' | 'amber' | 'red' | 'dim', string> = {
  blue: '38;5;39',
  amber: '38;5;214',
  red: '38;5;196',
  dim: '38;5;245',
};

function colorize(s: string, bucket: keyof typeof CMUX_COLOR): string {
  return `\x1b[${CMUX_COLOR[bucket]}m${s}\x1b[0m`;
}

/** Truncate keeping the *tail* (the distinguishing `…-78b94c78` suffix of a box
 *  name), prepending `…` when it had to cut. Mirrors the dashboard's
 *  `ellipsizeHead`. */
function tailKeep(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max) return s;
  if (max === 1) return '…';
  return '…' + s.slice(s.length - (max - 1));
}

/** Resolve a box's primary agent + activity for the compact view. Takes the
 *  first agent with positive evidence in {@link sortedAgentStatus} order, which
 *  preserves the historical claude > codex > opencode priority and matches the
 *  dashboard's `resolveAgent`; `unknown` is not positive evidence, so it never
 *  pins claude over a running codex. */
export function primaryAgent(b: HubApiBox): {
  agent?: CmuxAgent;
  activity?: string;
} {
  const entries = sortedAgentStatus(b);
  const found = entries.find(([, e]) => e.state !== 'unknown' || e.sessionTitle);
  if (found) return { agent: found[0] as CmuxAgent, activity: found[1].state };
  // No positive evidence — fall back to claude's fields (a plain box shows its
  // glyph with no label).
  return { agent: 'claude', activity: b.claudeActivity };
}

/** Glyph + short label + colour bucket for an activity state. */
function activityView(a: string | undefined): {
  glyph: string;
  label: string;
  bucket: keyof typeof CMUX_COLOR;
} {
  switch (a) {
    case 'working':
      return { glyph: '●', label: 'working', bucket: 'blue' };
    case 'compacting':
      return { glyph: '●', label: 'compacting', bucket: 'blue' };
    case 'idle':
      return { glyph: '○', label: 'idle', bucket: 'dim' };
    case 'waiting':
    case 'question':
      return { glyph: '◐', label: 'needs input', bucket: 'amber' };
    case 'end-plan':
      return { glyph: '◐', label: 'plan ready', bucket: 'amber' };
    case 'error':
      return { glyph: '✖', label: 'error', bucket: 'red' };
    default: // unknown / undefined — running but no hook has fired yet
      return { glyph: '○', label: '', bucket: 'dim' };
  }
}

/** The status line (line 2) for a box in the compact view. */
export function cmuxStatusCell(b: HubApiBox, color: boolean): string {
  // A non-running box (a paused/stopped container, or a synthetic `job:` box that
  // carries no `state` — only a `creating`/`error` status) shows its bracketed
  // effective state instead of an agent. `state` wins when present (so a paused
  // box reads `[paused]`, not `[running]`); the `status` fallback covers the
  // plane view and job rows.
  const eff = effectiveState(b);
  if (eff !== 'running') {
    const s = `[${eff}]`;
    return color ? colorize(s, 'dim') : s;
  }
  const { agent, activity } = primaryAgent(b);
  const v = activityView(activity);
  const text = `${v.glyph} ${agent ?? 'agent'}${v.label ? ' ' + v.label : ''}`;
  return color ? colorize(text, v.bucket) : text;
}

/** Dim, dashed group header: `── name ──`, head-truncated to the panel width. */
function projectHeader(label: string, color: boolean, width: number): string {
  const max = Math.max(1, width - 6); // room for the `── ` + ` ──` frame
  const name = label.length > max ? label.slice(0, Math.max(1, max - 1)) + '…' : label;
  const h = `── ${name} ──`;
  return color ? colorize(h, 'dim') : h;
}

/** The panel is global, so group boxes by project under a dashed header, then
 *  two lines per box: `<index> <name>` and an indented status cell. Groups keep
 *  first-seen order and are separated by a blank line. When `linkNames` is set
 *  (the Herdr overlay), each box name is an OSC 8 hyperlink to
 *  `agentbox://web/<id>` so a Ctrl+click opens the box's web app. */
export function renderCmuxRows(
  boxes: HubApiBox[],
  color: boolean,
  width: number,
  linkNames = false,
): string {
  const groups = new Map<string, HubApiBox[]>();
  for (const b of boxes) {
    const key = hubBoxProjectKey(b);
    const arr = groups.get(key);
    if (arr) arr.push(b);
    else groups.set(key, [b]);
  }
  const lines: string[] = [];
  let first = true;
  for (const group of groups.values()) {
    if (!first) lines.push('');
    first = false;
    lines.push(projectHeader(hubBoxProjectName(group[0]!) ?? 'other', color, width));
    for (const b of group) {
      const idx = b.projectIndex ? `${String(b.projectIndex)} ` : '';
      const disp = tailKeep(boxLabelOf(b), Math.max(1, width - idx.length));
      // force OSC 8: the Herdr overlay always supports it and the link is what
      // drives Ctrl+click routing, so don't gate on terminal detection. The URL
      // uses the box's unique id (not its name — the overlay is global and names
      // can repeat across projects) so the click resolves to the right box.
      const name = linkNames ? hyperlink(disp, `agentbox://web/${b.id}`, undefined, true) : disp;
      lines.push(`${idx}${name}`);
      lines.push('  ' + cmuxStatusCell(b, color));
    }
  }
  return lines.join('\n');
}

/** Short empty-state message tuned for the narrow panel (fits ~22 cols). */
export function cmuxEmptyMessage(): string {
  return 'no boxes · agentbox create';
}

async function buildCmuxText(live: boolean, color: boolean, linkNames = false): Promise<string> {
  // The dock/overlay is global: it runs from the config base (home), not the
  // focused project, so per-project scoping can't follow the active workspace.
  // Always show every box across all projects, every hub's in one list.
  const { boxes, listing } = await scopedBoxes(true, live);
  if (boxes.length === 0) return cmuxEmptyMessage();
  // Re-read width each tick so a resized panel re-truncates.
  const width = process.stdout.columns ?? 30;
  return renderCmuxRows(await locallyIndexed(boxes, listing.sources), color, width, linkNames);
}

/**
 * STATE for a box: its raw provider runtime state (running | paused | stopped),
 * or — for a synthetic `job:` box with no `state` — its lifecycle `status`
 * (creating | error). The hub is the single authority; there is no client-side
 * merge and so no `on hub` / `orphan` qualifier anymore.
 */
function stateCell(b: HubApiBox): string {
  // Trailing `*` marks a persistent (always-on) box; the legend under the table
  // explains it, so the column stays narrow.
  return b.persistent ? `${effectiveState(b)}*` : effectiveState(b);
}

/**
 * A box's effective runtime state, used by every renderer that gates on
 * "is it running". Prefers the host-only raw provider `state`, falling back to
 * the topology-agnostic lifecycle `status` — the read-only Postgres/plane view
 * carries `status` but no `state`, and a synthetic `job:` box only ever has
 * `status`. Keeping STATE, AGENT and the cmux glyph on this one notion stops a
 * plane box reading `running` in STATE yet `-`/`[running]` in the agent slot.
 */
function effectiveState(b: HubApiBox): string {
  return hubBoxState(b);
}

/** The OWNER cell: the owner, and a reassign that did not finish (nobody attaches then). */
export function ownerCell(b: Pick<HubApiBox, 'owner' | 'assignIncomplete'>): string {
  const name = b.owner?.name ?? '-';
  return b.assignIncomplete ? `${name} (assign incomplete)` : name;
}

function renderTable(
  boxes: HubApiBox[],
  stream: NodeJS.WriteStream,
  hub?: HubLinkTarget,
  forwardLinks?: ForwardLinks,
): string {
  const color = !!stream.isTTY && !process.env.NO_COLOR;
  // Only a hub with users names owners; a one-person hub keeps today's columns.
  const owners = boxes.some((b) => b.owner);
  // Only when a running vz box carries a reading: every other listing keeps its columns.
  const memory = boxes.some((b) => b.memory);
  const header = [
    'N',
    'NAME',
    'STATE',
    ...(owners ? ['OWNER'] : []),
    'AGENT',
    'SUBSCRIPTION',
    'SHELLS',
    'PROVIDER',
    ...(memory ? ['MEM'] : []),
    'URL',
    'PROJECT',
  ];
  const projectCol = header.length - 1;
  const lead: Cell[][] = boxes.map((b) => [
    plain(typeof b.projectIndex === 'number' ? String(b.projectIndex) : ''),
    plain(boxLabelOf(b)),
    plain(stateCell(b)),
    ...(owners ? [plain(ownerCell(b))] : []),
    // One column for every agent (claude / codex / opencode) — see agentSummary.
    plain(agentSummary(b)),
    plain(subscriptionSummary(b)),
    // Live shell-session count from the hub payload; `-` for none (or a
    // non-docker box, which carries no shell count).
    plain(b.shellCount && b.shellCount > 0 ? String(b.shellCount) : '-'),
    plain(b.provider),
    ...(memory ? [plain(b.memory ? fmtMemoryShort(b.memory) : '-')] : []),
    urlCell(b, stream, hub, forwardLinks),
  ]);
  const leadHeader = header.slice(0, projectCol).map(plain);

  // Widths for the fixed columns (everything but PROJECT).
  const fixedCols = leadHeader.map((_, i) => i);
  const fixedWidths = fixedCols.map((col) =>
    Math.max(leadHeader[col]?.width ?? 0, ...lead.map((r) => r[col]?.width ?? 0)),
  );

  // PROJECT budget: whatever's left of the terminal after the fixed columns
  // + the 2-space separators. Never below a usable floor.
  const term = stream.columns && stream.columns > 0 ? stream.columns : 120;
  const fixedTotal = fixedWidths.reduce((a, b) => a + b, 0) + header.length * 2;
  const naturalProject = Math.max(
    header[projectCol]?.length ?? 0,
    ...boxes.map((b) => (hubBoxProjectName(b) ?? '').length),
  );
  const projectWidth = Math.min(naturalProject, Math.max(16, term - fixedTotal));

  const widths = [...fixedWidths, projectWidth];
  const rows: Cell[][] = boxes.map((b, idx) => [
    ...(lead[idx] as Cell[]),
    projectCell(b, projectWidth, stream),
  ]);
  const all: Cell[][] = [[...leadHeader, plain(header[projectCol] as string)], ...rows];

  const padCell = (cell: Cell, col: number): string => {
    const target = widths[col] ?? 0;
    return cell.text + ' '.repeat(Math.max(0, target - cell.width));
  };

  const table = all
    .flatMap((row, idx) => {
      const line = row
        .map((cell, i) => padCell(cell ?? plain(''), i))
        .join('  ')
        .trimEnd();
      const box = idx > 0 ? boxes[idx - 1] : undefined;
      const sub = box ? [...workingOnLines(box, term), ...remoteControlLines(box)] : [];
      return [line, ...sub.map((l) => (color ? colorize(l, 'dim') : l))];
    })
    .join('\n');
  // Only when it applies: a legend on every listing is noise for the common
  // all-expendable fleet.
  if (!boxes.some((b) => b.persistent)) return table;
  const legend = '* persistent (always-on): never auto-paused or pruned; restarted after a reboot';
  return `${table}\n${color ? colorize(legend, 'dim') : legend}`;
}

/**
 * The boxes `list` should render: scoped to the cwd's project by default
 * (consistent with every other box-arg command), or all boxes under `--global`.
 * Pre-feature boxes have no `projectRoot`, so they surface only under `--global`.
 *
 * Every box comes from a hub's `/api/v1/boxes`: the configured hub, plus this
 * machine's own hub for the boxes it runs beside a control box elsewhere
 * (`mergeListingSources`). The hub is the source of truth for docker, cloud and
 * in-flight `job:` boxes alike. A registered box the hub knows but this laptop
 * never adopted has no local `projectRoot`, so it is scoped by its registered
 * origin URL instead.
 */
/**
 * Does a box belong to the cwd's project? Two keys:
 *  - `projectRoot === root`: an exact same-machine folder match (a local hub, an
 *    exposed loopback hub, or a box adopted onto this laptop).
 *  - repo identity (`originUrl`): the cross-machine key, used ONLY when the box's
 *    `projectRoot` can't be interpreted here — it's absent (a registered box), or
 *    it's `projectRootForeign` (a path that does not exist on this filesystem, so
 *    it must be a remote hub's own path). Gating origin matching on that is what
 *    keeps two local clones of one repo apart (their folders both exist locally,
 *    so neither is `foreign`) while still surfacing a genuinely remote hub's
 *    boxes — whose `projectRoot` never resolves locally regardless of how the hub
 *    is reached (a real hostname, or an SSH tunnel to loopback).
 */
export function boxInProject(
  b: HubApiBox,
  ctx: {
    root: string;
    origin: string | undefined;
    projectRootForeign: boolean;
    /** The cwd folder of clones' multi-repo project: its boxes have no folder here. */
    projectId?: string;
  },
): boolean {
  if (b.projectRoot === ctx.root) return true;
  if (ctx.projectId !== undefined && b.projectId === ctx.projectId) return true;
  const originMatches =
    ctx.origin !== undefined &&
    b.originUrl != null &&
    repoMatchKey(b.originUrl) !== undefined &&
    repoMatchKey(b.originUrl) === repoMatchKey(ctx.origin);
  return originMatches && (b.projectRoot == null || ctx.projectRootForeign);
}

async function scopedBoxes(
  all: boolean,
  live: boolean,
): Promise<{
  boxes: ListedHubBox[];
  projectRoot: string;
  scoped: boolean;
  listing: BoxListing;
}> {
  const listing = await fetchBoxListing({ live });
  const boxes = listing.boxes;
  if (all) return { boxes, projectRoot: '', scoped: false, listing };
  const { root } = await findProjectRoot(process.cwd());
  const origin = await readCwdOriginUrl(root);
  // A folder of clones has no origin: its boxes belong to the multi-repo
  // project a create from it linked, and were built from clones elsewhere.
  const projectId =
    origin === undefined && boxes.some((b) => b.projectId?.startsWith('mr-'))
      ? await cwdFolderProjectId(root)
      : undefined;
  const scoped = boxes.filter((b) =>
    boxInProject(b, {
      root,
      origin,
      ...(projectId ? { projectId } : {}),
      // A projectRoot that names no directory on THIS machine is the control
      // box's own path — the box came from a hub on another machine, so scope it
      // by repo identity. A local folder (local hub / loopback-exposed hub) does
      // exist, so it scopes by folder. This one filesystem probe disambiguates
      // both loopback cases the URL host alone cannot (exposed-here vs tunneled).
      projectRootForeign:
        b.projectRoot != null && b.projectRoot !== root && !existsSync(b.projectRoot),
    }),
  );
  return { boxes: scoped, projectRoot: root, scoped: true, listing };
}

/** The cwd folder of clones' multi-repo project on the hub, if a create linked one. */
async function cwdFolderProjectId(root: string): Promise<string | undefined> {
  const { withHubClientQuiet } = await import('../control-plane/with-hub.js');
  const { folderProjectId } = await import('../control-plane/hub-repos.js');
  const r = await withHubClientQuiet({}, (client) => folderProjectId(client, root));
  return r.ok ? r.value : undefined;
}

/** The cwd project's `origin` remote, for scoping registered hub boxes. */
async function readCwdOriginUrl(root: string): Promise<string | undefined> {
  const r = await execa('git', ['-C', root, 'remote', 'get-url', 'origin'], { reject: false });
  const url = (r.stdout ?? '').trim();
  return r.exitCode === 0 && url.length > 0 ? url : undefined;
}

/**
 * The N column as this computer resolves it. `agentbox attach <n>` looks the
 * number up in THIS machine's state (a box adopted here gets an index in the
 * cwd's project), so a remote hub's own index, which numbers each box inside
 * the hub's throwaway clone folder and so reads `1` on every row, is no use
 * here. A box this machine knows shows its local index; a box it does not
 * shows none, unless the listing came from the local hub, whose state is this
 * machine's. Pure.
 */
export function withLocalIndices<B extends HubApiBox>(
  boxes: readonly B[],
  local: ReadonlyMap<string, number | undefined>,
  hubIsLocal: boolean | ((box: B) => boolean),
): B[] {
  const fromLocalHub = (b: B): boolean =>
    typeof hubIsLocal === 'function' ? hubIsLocal(b) : hubIsLocal;
  return boxes.map((b) => {
    const index = local.has(b.id) ? local.get(b.id) : fromLocalHub(b) ? b.projectIndex : undefined;
    if (index === b.projectIndex) return b;
    const rest = { ...b };
    delete rest.projectIndex;
    return typeof index === 'number' ? { ...rest, projectIndex: index } : rest;
  });
}

/** {@link withLocalIndices} over this machine's state.json, each row judged by its own hub. */
async function locallyIndexed(
  boxes: ListedHubBox[],
  sources: readonly HubListing[],
): Promise<ListedHubBox[]> {
  const state = await readState().catch(() => ({ boxes: [] }));
  const local = new Map(state.boxes.map((b) => [b.id, b.projectIndex] as const));
  const localHub = new Set(
    sources.filter((s) => s.target?.mode === 'local').map((s) => s.hub.name),
  );
  return withLocalIndices(boxes, local, (b) => localHub.has(b.hub.name));
}

/**
 * This machine's hub, with the ids adopted into its state, when a control box
 * elsewhere listed an SSH-forward box. Resolved on its own: the listing leaves
 * this machine's hub out when it runs no box of its own, the usual case here.
 */
async function forwardLinkHub(listing: BoxListing): Promise<ForwardLinkHub | undefined> {
  const wanted = listing.boxes.some(
    (b) => b.hub.name !== 'local' && (b.sshForwardLinks ?? isSshForwardProvider(b.provider)),
  );
  if (!wanted) return undefined;
  const { resolveHubTargets } = await import('../control-plane/hub-targets.js');
  const entries = await resolveHubTargets().catch(() => []);
  const here = entries.find((e) => e.name === 'local' && e.onThisMachine && e.token);
  if (!here?.token) return undefined;
  const state = await readState().catch(() => ({ boxes: [] }));
  return {
    target: { url: here.url, apiKey: here.token },
    adopted: adoptedIndex(state.boxes),
  };
}

/** The staleness footer for a listing served from the offline cache. */
function staleNote(listing: HubListing): string {
  if (listing.stale !== true) return '';
  if (listing.reason === 'unauthorized') {
    return `\n${hubUnauthorizedHint(listing.hubUrl, 'remote')}`;
  }
  if (listing.reason === 'no-token') {
    return '\ncontrol box configured but no API key — hub boxes not shown. Run `agentbox hub login`, or set AGENTBOX_HUB_API_KEY.';
  }
  // Name the hub: with a control box, `ls` shows two, and an unnamed note under
  // one read as this Mac's hub being down.
  const which = listing.hub.mode === 'remote' ? 'control box' : "this Mac's hub";
  return listing.fetchedAt !== undefined
    ? `\n${which} unreachable — showing its boxes as of ${cacheAge(listing.fetchedAt)}`
    : `\n${which} unreachable — no cached boxes to show`;
}

/** The listing the last {@link buildListText} rendered, for the exit code. */
let lastListing: BoxListing | undefined;

/** True when a hub refused this computer: `ls` then exits non-zero. */
function refused(listing: BoxListing | undefined): boolean {
  return listing?.sources.some((s) => s.reason === 'unauthorized') ?? false;
}

async function buildListText(all: boolean, live: boolean): Promise<string> {
  const { boxes, projectRoot, scoped, listing } = await scopedBoxes(all, live);
  lastListing = listing;
  const indexed = await locallyIndexed(boxes, listing.sources);
  const forwardLinks = await forwardLinkHub(listing);
  const [only] = listing.sources;
  // One hub: today's output, unchanged.
  const body =
    listing.sources.length === 1 && only
      ? await renderSection(only, indexed, scoped, projectRoot, false, forwardLinks)
      : (
          await Promise.all(
            listing.sources.map(async (source) => {
              const rows = indexed.filter((b) => b.hub.name === source.hub.name);
              const section = await renderSection(
                source,
                rows,
                false,
                projectRoot,
                true,
                forwardLinks,
              );
              return `${sectionHeading(source)}\n${section}`;
            }),
          )
        ).join('\n\n');
  // Refused, not empty: "no boxes — run agentbox create" would be a lie here.
  if (listing.sources.length === 1 && only?.reason === 'unauthorized') return body;
  if (!scoped || boxes.length === 0) return body;
  const here = boxes.find((b) => b.projectRoot === projectRoot);
  const name =
    (here && hubBoxProjectName(here)) ?? projectBaseName({ folder: projectRoot, fallback: '/' });
  return `Project: ${name}\n${body}`;
}

/** A section's heading when `ls` shows more than one hub. */
export function sectionHeading(source: Pick<HubListing, 'hub'>): string {
  return hubHeading(source.hub);
}

/**
 * One hub's table and its own notes. `inSection`: one of several hubs, so an
 * empty hub says so in one line rather than suggesting a create.
 */
async function renderSection(
  source: HubListing,
  boxes: ListedHubBox[],
  scoped: boolean,
  projectRoot: string,
  inSection = false,
  forwardLinks?: ForwardLinkHub,
): Promise<string> {
  // Only a control box elsewhere answers with a loopback port that is not ours.
  const links = source.hub.name === 'local' ? undefined : { local: forwardLinks };
  if (source.reason === 'unauthorized') return staleNote(source).trimStart();
  const note = staleNote(source);
  if (boxes.length === 0) {
    if (inSection) return `no boxes${note}`;
    if (scoped) {
      return `no boxes in this project (${projectRoot}) — run \`agentbox create\`, or \`agentbox list --global\` to see all${note}`;
    }
    return `no boxes — run \`agentbox create\` to make one${note}`;
  }
  return renderTable(boxes, process.stdout, source.target, links) + note;
}

export const listCommand = withWatchOptions(
  new Command('list')
    .alias('ls')
    .description('List agent boxes in the current project (-g for all)')
    .option('-j, --json', 'machine-readable JSON output')
    .option('-g, --global', 'include boxes from all projects')
    .option(
      '--live',
      'ask the hub to probe live cloud state via the provider SDK (slower; default: last host-known state)',
    )
    .option('--cmux', 'compact output for the cmux dock sidebar (narrow, 2 lines per box)')
    .option(
      '--herdr',
      'compact output for the Herdr boxes overlay (like --cmux; box names link to the box web app)',
    ),
).action(async (opts: ListOptions) => {
  if (opts.json && opts.watch) {
    log.error('cannot combine --json with --watch');
    process.exit(2);
  }
  const all = opts.global ?? false;
  const live = opts.live ?? false;
  if (opts.cmux || opts.herdr) {
    // Compact sidebar/overlay view: no watch chrome, a colored 2-lines-per-box
    // body, always global (see buildCmuxText). Colour is dropped on
    // non-TTY/NO_COLOR. The Herdr overlay additionally links box names to
    // `agentbox://web/<id>` so a Ctrl+click opens the box web app.
    const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
    const linkNames = !!opts.herdr;
    if (opts.watch) {
      await watchRender(() => buildCmuxText(live, color, linkNames), opts.interval, {
        hideStatusLine: true,
      });
      return;
    }
    process.stdout.write((await buildCmuxText(live, color, linkNames)) + '\n');
    return;
  }
  if (opts.watch) {
    // The cmux dock has no checkbox widget, so the project-vs-global scope is a
    // live toggle inside the watch view: `g` flips it, a checkbox header shows
    // the current state. `scoped` is mutable so the toggle takes effect.
    let scoped = all;
    const checkbox = (): string => `[${scoped ? 'x' : ' '}] all projects   ·   press g to toggle\n`;
    await watchRender(async () => checkbox() + (await buildListText(scoped, live)), opts.interval, {
      onKey: (k) => {
        if (k === 'g') {
          scoped = !scoped;
          return 'redraw';
        }
        return 'ignore';
      },
    });
    return;
  }
  if (opts.json) {
    const { boxes, listing } = await scopedBoxes(all, live);
    process.stdout.write(JSON.stringify(boxes, null, 2) + '\n');
    for (const source of listing.sources) {
      if (source.reason !== 'unauthorized') continue;
      process.stderr.write(`${hubUnauthorizedHint(source.hubUrl, 'remote')}\n`);
      process.exitCode = 1;
    }
    return;
  }
  process.stdout.write((await buildListText(all, live)) + '\n');
  // A hub that refused this computer is a failure, not an empty list: scripts
  // (and the tray) must see a non-zero exit, not "no boxes".
  if (refused(lastListing)) process.exitCode = 1;
});
