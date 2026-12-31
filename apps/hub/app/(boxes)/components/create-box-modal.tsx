'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import {
  defaultAgentFor,
  defaultProviderFor,
  usableProvider,
} from '@/app/(projects)/lib/project-defaults';
import { sizeAfterLocationChange, sizeChoicesFor } from '@/app/(system)/lib/region-sizes';
import { Icons, type Icon } from '@/components/icons';
import { DisabledTip } from '@/components/disabled-tip';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useDenied, useIdentity } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';
import {
  parseRestoreKey,
  readableStamp,
  restorableBackups,
  restoreKeyOf,
  type BotBackups,
} from './bots';
import type { CreateBoxInput } from '@/lib/boxes/backend-types';
import { useStore } from '@/lib/boxes/store';
import type { AgentOption, Project, ProviderOption } from '@/lib/boxes/types';
import { cn } from '@/lib/utils';
import { JobLogStream, type JobLoginState } from './job-log-stream';
import { PromptView, type PromptRequest } from './prompt-view';

/** Mirror of @agentbox/core's PromptAnswer (kept out of the Next bundle). */
interface PromptAnswer {
  id: string;
  value: string;
}

type Agent = CreateBoxInput['agent'];

// Select value that swaps the size dropdown for a free-text field. Only offered
// when the provider declares a `sizeHint` — its absence means the list is closed
// (vercel's parser throws on anything outside it), so a custom value there could
// only ever produce a failed create.
const CUSTOM_SIZE = '__custom__';
// Same, for the location picker, gated on `regionHint`.
const CUSTOM_LOCATION = '__custom__';

// Docker is always available; used when the server sent no provider list (the
// hosted/Postgres path, where host readiness isn't known).
const DOCKER_ONLY: ProviderOption[] = [{ id: 'docker', label: 'Docker (local)', configured: true }];

// Providers whose platform session cap makes an always-on box impossible — the
// API refuses `opts.persistent: true` on them (see PERSISTENT_UNSUPPORTED in
// packages/core/src/persistent.ts). Repeated here rather than imported so the
// heavy packages stay out of the Next bundle, like PROVIDERS/OpenInApp.
const PERSISTENT_CAPPED = new Set(['e2b', 'vercel']);

// The agents built into this release, rendered until GET /api/v1/agents answers
// (and if it can't). The endpoint is the authority — it also carries agents
// registered with `agentbox agent add`, which no list here can name — so this is
// only what to paint before it lands.
const BUILTIN_AGENTS: AgentOption[] = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
  { id: 'antigravity', label: 'Antigravity' },
];

/** One row of GET /api/v1/skill-bindings/resolve. */
interface SkillPreviewRow {
  name: string;
  description: string;
  included: boolean;
  from: 'box' | 'project' | 'workspace' | 'global' | 'default' | 'flags';
  /** MCP rows only. */
  placement?: 'box' | 'hub' | 'pc';
}

const MCP_PLACEMENT_LABEL = { box: 'Box', hub: 'Hub', pc: 'PC' } as const;

/**
 * `opts.skills` / `opts.mcp` from a picker the user changed. Unticking alone
 * becomes a skip list, so the bindings keep deciding everything else (an entry
 * added later still arrives); ticking one the bindings leave out needs the
 * explicit list, which wins over every binding.
 */
function pickedSelection(
  rows: SkillPreviewRow[],
  checked: (row: SkillPreviewRow) => boolean,
): { none?: boolean; include?: string[]; exclude?: string[] } | undefined {
  const chosen = rows.filter(checked).map((r) => r.name);
  if (chosen.length === 0) return { none: true };
  if (rows.some((r) => checked(r) && !r.included)) return { include: chosen };
  const dropped = rows.filter((r) => !checked(r) && r.included).map((r) => r.name);
  return dropped.length > 0 ? { exclude: dropped } : undefined;
}

// Button + modal to create a box. Pass `project` to lock it (project page /
// per-project row); pass `projects` for a picker (no fixed project).
export function CreateBoxButton({
  project,
  projects,
  variant,
  size,
  className,
  label,
  icon: Ic,
  initialRestore,
  runFor,
}: {
  project?: Project;
  projects?: Project[];
  variant?: 'default' | 'outline';
  size?: 'sm';
  className?: string;
  /** Button text. Defaults to "Create box". */
  label?: string;
  icon?: Icon;
  /**
   * Open with Start-from already on this backup (`restoreKeyOf(bot, stamp)`).
   *
   * This is what lets the project page's bot listing hand off to THIS form
   * instead of carrying a second restore implementation: one modal, reachable
   * from wherever a restore is discovered.
   */
  initialRestore?: string;
  /** Open with Run for on this member (a member page's "Start a box as"). */
  runFor?: string;
}) {
  const [open, setOpen] = useState(false);
  const denied = useDenied('createBoxes');
  if (denied) {
    return (
      <DisabledTip reason={denied}>
        <Button variant={variant} size={size} className={className} disabled>
          {Ic ? <Ic /> : <Icons.plus />}
          {label ?? 'Create box'}
        </Button>
      </DisabledTip>
    );
  }
  return (
    <>
      <Button variant={variant} size={size} className={className} onClick={() => setOpen(true)}>
        {Ic ? <Ic /> : <Icons.plus />}
        {label ?? 'Create box'}
      </Button>
      {open ? (
        <CreateBoxModal
          project={project}
          projects={projects ?? (project ? [project] : [])}
          initialRestore={initialRestore}
          runFor={runFor}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** What a box created with no agent offers instead. `screen`: the provider's boxes have a desktop. */
export function NoAgentNote({ screen }: { screen: boolean }) {
  return screen ? (
    <p className="font-mono text-xs text-muted-foreground">
      The box is created and left running with no agent — open its screen with Show Screen or{' '}
      <span className="text-secondary-foreground">agentbox screen</span>, or attach later from a
      terminal (<span className="text-secondary-foreground">agentbox shell</span>).
    </p>
  ) : (
    <p className="font-mono text-xs text-muted-foreground">
      The box is created and left running with no agent — attach later from a terminal or SSH (
      <span className="text-secondary-foreground">agentbox shell</span>).
    </p>
  );
}

function CreateBoxModal({
  project,
  projects,
  initialRestore,
  runFor: initialRunFor,
  onClose,
}: {
  project?: Project;
  projects: Project[];
  initialRestore?: string;
  runFor?: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const { state } = useStore();
  // The create picker's provider list is fetched (with remote-docker hosts expanded
  // into `docker:<alias>` options); until it lands we render the store list so the
  // form paints instantly. See the effect below.
  const [fetchedProviders, setFetchedProviders] = useState<ProviderOption[] | null>(null);
  const providers = fetchedProviders ?? (state.providers.length ? state.providers : DOCKER_ONLY);
  const [pending, startTransition] = useTransition();
  const [projectId, setProjectId] = useState(project?.id ?? projects[0]?.id ?? '');
  const [agent, setAgent] = useState<Agent>('claude');
  // Run for: the member the box is for (its owner), on a hub with users. Me by
  // default; the list loads only where someone else could be picked.
  const me = useIdentity();
  const [members, setMembers] = useState<{ userId: string; name: string }[] | null>(null);
  const [runFor, setRunFor] = useState<string>(initialRunFor ?? me?.user.id ?? '');
  useEffect(() => {
    if (!me) return;
    let live = true;
    hubRpc.iam
      .members()
      .then((res) => {
        if (live) setMembers(res.members.map((m) => ({ userId: m.userId, name: m.name })));
      })
      // Without the list the field stays hidden and the box is mine, as before.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [me]);
  // Whether the user has touched the picker for the CURRENTLY selected project.
  // Until they do, the field tracks what that project last created with; both
  // pins reset on a project switch so the new project's memory applies.
  // The project whose remembered defaults have been applied. Seeding is latched
  // on it so a background refresh cannot overwrite what the user is looking at.
  const [seededFor, setSeededFor] = useState<string | null>(null);
  // The user chose a provider for this project: the catalog must not move it.
  const providerPicked = useRef(false);
  // The agent catalog (GET /api/v1/agents). Null until it lands — the built-ins
  // paint meanwhile so the form doesn't flash an empty picker.
  const [fetchedAgents, setFetchedAgents] = useState<AgentOption[] | null>(null);
  // Named LLM accounts of this hub's machine (GET /api/v1/accounts), for the
  // per-agent account picker. Empty until it lands — and on a hub without the
  // endpoint, where the picker simply never shows.
  const [namedAccounts, setNamedAccounts] = useState<
    Array<{ agent: string; id: string; kind: string; hasSecret: boolean }>
  >([]);
  // '' = no opinion: the hub resolves `<agent>.account`, else the default login.
  const [accountChoice, setAccountChoice] = useState('');
  const agents = fetchedAgents ?? BUILTIN_AGENTS;
  // May hold a bare provider id or a `docker:<alias>` remote-docker host spec.
  const [provider, setProvider] = useState<string>('docker');
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [fromBranch, setFromBranch] = useState('');
  const [branches, setBranches] = useState<string[] | null>(null);
  const [runSetup, setRunSetup] = useState(false);
  // "Start from": a fresh workspace, or one specific bot backup of this project.
  //
  // Restore lives in THIS form rather than its own because it is the same
  // decision as a create — which project, which provider, what to call it — with
  // a different starting point. ONE select, not a bot picker plus a backup
  // picker: a backup is identified by both halves, so splitting them made the
  // common case (one bot, one recent backup) two decisions where there is none.
  const [bots, setBots] = useState<BotBackups[]>([]);
  // `"<bot>/<stamp>"` (see `restoreKeyOf`), or '' for a plain create.
  const [restoreKey, setRestoreKey] = useState(initialRestore ?? '');
  // Overrides the two refusals a restore can hit: the source box still running,
  // and a destination another box (or an earlier attempt) already occupies. Off
  // by default and shown only once a backup is picked — it is an override, not a
  // setting, so it should never sit on a plain create.
  const [restoreForce, setRestoreForce] = useState(false);
  /**
   * The project the `initialRestore` seed belongs to. The bots effect clears the
   * selection when it runs for a DIFFERENT project, so a bare "has run once"
   * boolean broke under React StrictMode, whose dev-only mount→cleanup→mount
   * wiped the seed on the second run and opened the modal on "New workspace".
   */
  const seededRestoreFor = useRef(initialRestore ? (project?.id ?? projects[0]?.id ?? '') : null);
  // Always-on box, as a TRI-STATE: null means "no opinion", which is what the
  // API wants for the common case. It matters because the default is not a
  // constant — a service agent's box is always-on (`resolveCreatePersistent`),
  // so a fixed `false` here would render the toggle off for OpenClaw and then
  // create an always-on box anyway.
  const [persistentChoice, setPersistentChoice] = useState<boolean | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // VM size. '' = the provider's own default; CUSTOM_SIZE swaps in a free-text
  // field. There is no cross-provider size grammar (hetzner takes `cx43`,
  // vercel a vCPU count, daytona `cpu-mem-disk` GB), so the choices come
  // entirely from the provider's descriptor and reset when it changes.
  const [size, setSize] = useState('');
  const [customSize, setCustomSize] = useState('');
  // For a provider that fixes resources at bake time (daytona, e2b): whether
  // THIS size would be discarded by a plain create. Null = not asked yet.
  const [sizeRebake, setSizeRebake] = useState<{ required: boolean; reason?: string } | null>(null);
  // Location. '' = Automatic: no location is sent, so the hub's configured or
  // the provider's default placement applies and hetzner may fail over within
  // the zone. A chosen one is sent as a pin. Choices come from the descriptor's
  // `regions`, never from `regions[0]` as a default.
  const [location, setLocation] = useState('');
  const [customLocation, setCustomLocation] = useState('');
  // The provider's live-catalog answer to "does this size exist there?".
  // Null = not asked (no location chosen) or nothing to say.
  const [placement, setPlacement] = useState<{ offered: boolean; reason?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  // Questions the hub says this create needs approved, asked one at a time, and
  // the answers gathered so far. Empty when there is nothing to ask.
  const [prompts, setPrompts] = useState<PromptRequest[]>([]);
  const [answers, setAnswers] = useState<PromptAnswer[]>([]);
  // Gates this hub could not run (a control box cannot read this machine's
  // files) — shown so a dropped `carry:` block is never silent.
  const [unavailable, setUnavailable] = useState<{ topic: string; reason: string }[]>([]);
  const [jobStatus, setJobStatus] = useState<string>('streaming');
  const [loginPhase, setLoginPhase] = useState<JobLoginState['phase'] | null>(null);
  // Two-phase create: when the provider's base image needs baking, a prepare
  // job runs first (bakeJobId) and the create fires on its `end: done`.
  const [bakeJobId, setBakeJobId] = useState<string | null>(null);
  // Cloud-provider stale base: the footer swaps to a rebuild-vs-use-existing
  // choice (mirrors the CLI wizard's stale-base prompt).
  const [staleChoice, setStaleChoice] = useState(false);
  // Base freshness is off the getData() hot path — fetched once via the
  // opt-in endpoint and merged onto the store providers (same pattern as
  // the settings ProvidersSection).
  const [freshness, setFreshness] = useState<Record<
    string,
    Pick<ProviderOption, 'baseStatus' | 'baseStaleReason' | 'jobId'>
  > | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // `hosts=expand` lists each remote-docker host as a `docker:<alias>` option;
        // `freshness=1` carries base-image staleness for the two-phase bake logic.
        const j = await hubRpc.system.providers.list({ freshness: '1', hosts: 'expand' });
        if (cancelled) return;
        const list = j.providers as ProviderOption[];
        setFetchedProviders(list);
        const map: Record<
          string,
          Pick<ProviderOption, 'baseStatus' | 'baseStaleReason' | 'jobId'>
        > = {};
        for (const p of list) {
          map[p.id] = {
            baseStatus: p.baseStatus,
            baseStaleReason: p.baseStaleReason,
            jobId: p.jobId,
          };
        }
        setFreshness(map);
      } catch {
        // Best-effort: without freshness the create simply bakes inline (docker self-heals).
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The selected project's restorable bot backups. Refetched per project, and
  // silently empty on failure: no backups and an unreachable listing look the
  // same to this form (no Start-from row), and a create must never be blocked by
  // a feature the user did not ask for.
  useEffect(() => {
    let cancelled = false;
    // Cleared BEFORE the fetch, not after it answers: carrying the previous
    // project's bots for the round-trip would offer a backup belonging to a
    // different project, and picking it would restore into this one.
    //
    // The seeded project is the exception: it must not wipe an `initialRestore`
    // the caller opened this modal with, which is the whole point of that prop.
    setBots([]);
    if (seededRestoreFor.current === projectId) {
      seededRestoreFor.current = null; // honoured once; a later revisit clears as normal
    } else {
      setRestoreKey('');
    }
    if (!projectId) return;
    void (async () => {
      try {
        const { bots: found } = await hubRpc.projects.bots({ id: projectId });
        if (cancelled) return;
        setBots(((found ?? []) as BotBackups[]).filter((b) => b.backups.some((x) => x.state)));
      } catch {
        // Best-effort — the create is unaffected.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // The agent list, from the registry rather than a table here — that is what
  // lets an `agentbox agent add` plugin agent be chosen at all. A hub older than
  // the endpoint 404s and the built-ins stand.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const j = await hubRpc.system.agents();
        if (cancelled || j.agents.length === 0) return;
        // The selection is clamped against this catalog by the defaults effect
        // below — 'claude' is only a guess until the catalog arrives, and a host
        // can run a build that doesn't ship it.
        setFetchedAgents(j.agents);
      } catch {
        // Best-effort: the built-in list still lets the user create a box.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { accounts } = await hubRpc.accounts.list({});
        if (!cancelled) setNamedAccounts(accounts.filter((a) => a.id !== 'default'));
      } catch {
        // Best-effort: without it the box runs on the configured account.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  // A choice belongs to one agent: switching agents forgets it.
  useEffect(() => setAccountChoice(''), [agent]);
  const agentAccounts = namedAccounts.filter((a) => a.agent === agent && a.hasSecret);

  const selected = projects.find((p) => p.id === projectId) ?? project;
  // A multi-repo project's repos, all ticked; unticking sends the rest as
  // `repos`, and the box stays in the project (multi-repo plan §4.3).
  const projectRepos = selected?.kind === 'multi-repo' ? (selected.repos ?? []) : [];
  const [untickedRepos, setUntickedRepos] = useState<{ project: string; urls: string[] }>({
    project: '',
    urls: [],
  });
  const unticked = untickedRepos.project === projectId ? untickedRepos.urls : [];
  const tickedRepos = projectRepos.filter((r) => !unticked.includes(r.url));
  const noRepoTicked = projectRepos.length > 0 && tickedRepos.length === 0;

  // The library skills a box of this project gets from the hub's skill bindings
  // (GET /api/v1/skill-bindings/resolve). `skillPicks` stays null until the user
  // changes a box, so an untouched picker sends nothing and the bindings decide.
  const [skillPreview, setSkillPreview] = useState<SkillPreviewRow[] | null>(null);
  const [skillPicks, setSkillPicks] = useState<Record<string, boolean> | null>(null);
  const skillRepo = selected?.originUrl ?? '';
  // A box created for someone else gets that person's own entries, not the caller's.
  const previewOwner = me && runFor && runFor !== me.user.id ? runFor : '';
  const skillWorkspace = selected?.workspaceId ?? '';
  useEffect(() => {
    let cancelled = false;
    setSkillPreview(null);
    setSkillPicks(null);
    void (async () => {
      try {
        const j = await hubRpc.skills.resolve({
          ...(previewOwner ? { ownerUserId: previewOwner } : {}),
          ...(skillRepo ? { repo: skillRepo } : {}),
          ...(skillWorkspace ? { workspaceId: skillWorkspace } : {}),
        });
        if (!cancelled && j.library && j.skills.length > 0) {
          setSkillPreview(j.skills.map((r) => ({ ...r, description: r.description ?? '' })));
        }
      } catch {
        // Best-effort: without it the box gets what the bindings resolve to.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, skillRepo, skillWorkspace, previewOwner]);
  const skillChecked = (row: SkillPreviewRow): boolean => skillPicks?.[row.name] ?? row.included;
  // The library MCP servers, the same way (`kind=mcp`), mapped to `opts.mcp`.
  const [mcpPreview, setMcpPreview] = useState<SkillPreviewRow[] | null>(null);
  const [mcpPicks, setMcpPicks] = useState<Record<string, boolean> | null>(null);
  useEffect(() => {
    let cancelled = false;
    setMcpPreview(null);
    setMcpPicks(null);
    void (async () => {
      try {
        const j = await hubRpc.skills.resolve({
          kind: 'mcp',
          ...(previewOwner ? { ownerUserId: previewOwner } : {}),
          ...(skillRepo ? { repo: skillRepo } : {}),
          ...(skillWorkspace ? { workspaceId: skillWorkspace } : {}),
        });
        if (!cancelled && j.library && j.skills.length > 0) {
          setMcpPreview(j.skills.map((r) => ({ ...r, description: '' })));
        }
      } catch {
        // Best-effort: without it the box gets what the bindings resolve to.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, skillRepo, skillWorkspace, previewOwner]);
  const mcpChecked = (row: SkillPreviewRow): boolean => mcpPicks?.[row.name] ?? row.included;
  // The backup Start-from names, or null for a plain create. Everything a
  // restore decides for you branches on this.
  const restoring = (() => {
    const parsed = restoreKey ? parseRestoreKey(restoreKey) : null;
    if (!parsed) return null;
    const bot = bots.find((b) => b.bot === parsed.bot);
    const backup = bot && restorableBackups(bot).find((x) => x.stamp === parsed.stamp);
    return bot && backup ? { bot: bot.bot, stamp: backup.stamp } : null;
  })();
  // The create defaults for THIS project, clamped to what the live catalogs
  // offer (a remembered provider can be unconfigured or gone, a remembered
  // plugin agent can be uninstalled). Plain strings, deliberately: the store
  // hands us a fresh `projects` array on every SSE tick, so an effect keyed on
  // the array would re-run — and re-seed over the user's pick — every poll.
  const desiredProvider = defaultProviderFor(selected, providers);
  const desiredAgent = defaultAgentFor(selected, agents);
  const providerUsable = usableProvider(provider, providers);
  const agentUsable = agent === 'none' || agents.some((a) => a.id === agent);

  // Seed each picker ONCE per project selection, and re-seed only when the
  // current value stops being selectable (the catalogs arrive after the first
  // paint). The latch is what keeps the form still: `desired*` is recomputed
  // from `projects`, which the store replaces on every SSE tick, so without it
  // a create recorded elsewhere for this project — a CLI run, the tray, another
  // tab — would flip the pickers under a user who is mid-form. `setState` with
  // an unchanged value bails out, so an unusable `desired*` cannot loop.
  useEffect(() => {
    if (seededFor !== projectId || !providerUsable) {
      providerPicked.current = false;
      setProvider(desiredProvider);
      setAgent(desiredAgent as Agent);
      setSeededFor(projectId);
      return;
    }
    if (!agentUsable) setAgent(desiredAgent as Agent);
    // `desired*` is deliberately NOT a dependency: it is READ when the latch
    // opens, never followed.
  }, [projectId, seededFor, providerUsable, agentUsable]);

  // The store list that seeds the first paint names neither the hub's default nor
  // its `docker:<alias>` hosts, and the seed is usable, so the latch would keep it.
  // Seed once more from the fetched catalog.
  const catalogLoaded = fetchedProviders !== null;
  useEffect(() => {
    if (catalogLoaded && !providerPicked.current) setProvider(desiredProvider);
  }, [catalogLoaded]);

  // `provider` state always holds a concrete id (init 'docker'), but its TYPE is optional.
  const providerId = provider ?? 'docker';
  const providerOption = providers.find((p) => p.id === providerId);
  // Set when any provider row came from a control box — the note below the picker
  // points there rather than leaving the disabled options unexplained.
  const controlBoxUrl = providers.find((p) => p.origin === 'hub' && p.hubUrl)?.hubUrl;
  const providerFreshness = freshness?.[providerId];
  // A `docker:<alias>` remote-docker spec is never capped, so the bare id is
  // the right thing to test.
  const persistentCapped = PERSISTENT_CAPPED.has(providerId);
  // Mirrors `resolveCreatePersistent`: an untouched toggle shows what the API
  // will do, not a guess. `surface` is absent on a catalog served without host
  // scope, which reads as unknown — and unknown falls back to off, the answer
  // for every agent this hub can name.
  const persistentByDefault = agents.find((a) => a.id === agent)?.surface === 'service';
  const persistent = (persistentChoice ?? persistentByDefault) && !persistentCapped;
  const chosenSize = (size === CUSTOM_SIZE ? customSize : size).trim();
  const chosenLocation = (location === CUSTOM_LOCATION ? customLocation : location).trim();
  // A region that does not offer the provider's sizes (hetzner's cx line is
  // EU-only) declares its own list; its first entry is what a create there
  // with no size gets, so "default" names it.
  const { choices: sizeChoices, regionDefault } = sizeChoicesFor(providerOption, chosenLocation);
  // An in-flight bake job counts as "bake needed" too — the create must wait on it.
  // Never for a restore: the restore route enqueues its own create job, and this
  // form runs no bake phase for it — so promising a rebuild would be a claim the
  // button does not honour. A restore defaults to the provider the bundle was
  // captured on, which already has a base.
  const bakeNeeded =
    !restoring &&
    !!providerFreshness &&
    (!!providerFreshness.jobId ||
      providerFreshness.baseStatus === 'unprepared' ||
      providerFreshness.baseStatus === 'stale');

  // A size is a literal value for ONE backend, so carrying `cx43` over to vercel
  // would only fail at provision. Reset on every provider change.
  useEffect(() => {
    setSize('');
    setCustomSize('');
    setSizeRebake(null);
    setLocation('');
    setCustomLocation('');
    setPlacement(null);
  }, [providerId]);

  // A picked size the new location's list does not carry would only fail the
  // create: go back to that location's default. A custom value is the user's.
  // Keyed on the location only: a size change must not undo itself.
  useEffect(() => {
    setSize((prev) => sizeAfterLocationChange(prev, sizeChoices, CUSTOM_SIZE));
  }, [chosenLocation]);

  // Not every size exists in every location (hetzner's cx line is EU-only), so
  // once a location is chosen ask the hub, which asks the provider's live
  // catalog. An empty size is checked as the default the create would use.
  // Advisory and debounced like the bake check above.
  // A bake-time size (daytona, e2b) is not what the create sends, so the check
  // asks about the base the create would boot, not about that size.
  const sizeForPlacement = providerOption?.sizeAppliesAt === 'bake' ? '' : chosenSize;
  useEffect(() => {
    // Drop the previous answer at once: it was about another size or location.
    setPlacement(null);
    if (chosenLocation.length === 0) return;
    let cancelled = false;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const j = await hubRpc.system.providers.sizeCheck({
            params: { id: providerId },
            body: {
              size: sizeForPlacement,
              location: chosenLocation,
              ...(agent !== 'none' ? { agent } : {}),
              ...(projectId ? { projectId } : {}),
            },
          });
          if (cancelled) return;
          setPlacement(
            typeof j.offered === 'boolean' ? { offered: j.offered, reason: j.offeredReason } : null,
          );
        } catch {
          // Advisory only: the create itself reports a refused placement.
        }
      })();
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [providerId, sizeForPlacement, chosenLocation, agent, projectId]);

  // Daytona and e2b fix CPU/memory when the base is baked and discard anything
  // else at create, so ask the hub whether THIS size needs a re-bake first.
  // Debounced because a custom value is typed a character at a time.
  useEffect(() => {
    if (providerOption?.sizeAppliesAt !== 'bake' || chosenSize.length === 0) {
      setSizeRebake(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void (async () => {
        try {
          const j = await hubRpc.system.providers.sizeCheck({
            params: { id: providerId },
            body: { size: chosenSize },
          });
          if (cancelled) return;
          setSizeRebake({ required: !!j.rebakeRequired, reason: j.reason });
        } catch {
          // Advisory only — a failed check must not block the create. Worst
          // case the backend warns at provision, exactly as the CLI does.
        }
      })();
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [providerId, chosenSize, providerOption?.sizeAppliesAt]);

  // Load the selected project's branches for the base-branch picker, and default
  // the base + setup-wizard toggle from the project. Re-runs when the project
  // changes. Ignored once the build job has started (the form is gone).
  useEffect(() => {
    if (!projectId || jobId) return;
    setRunSetup(selected?.needsSetup ?? false);
    // The provider/agent seed is latched on `projectId` (see the effect above),
    // so a switch re-seeds from the project being switched TO — what it last
    // used, or docker/claude when it has no memory. That keeps the old
    // behaviour's promise: a cloud provider picked for one project never
    // silently carries to the next.
    let cancelled = false;
    setBranches(null);
    setFromBranch(selected?.currentBranch ?? '');
    void hubRpc.projects.branches({ id: projectId }).then(
      (res) => {
        if (cancelled) return;
        setBranches(res.branches);
        // Default to the repo's current HEAD when it's in the list.
        if (res.current && res.branches.includes(res.current)) setFromBranch(res.current);
      },
      () => {
        if (!cancelled) setBranches([]);
      },
    );
    return () => {
      cancelled = true;
    };
    // `selected` is derived from projectId (+ the static projects prop), so keying
    // the effect on projectId/jobId is sufficient.
  }, [projectId, jobId]);

  /**
   * Create was pressed. Ask the host-boundary questions FIRST — before any bake
   * — then run the normal bake-or-create decision. Asking after the bake would
   * put a required `carry:` question minutes into a build the user has been
   * watching, under a card that still says "Building base image".
   */
  const submit = () => {
    setError(null);
    if (!projectId) {
      setError('pick a project');
      return;
    }
    // A restore leaves this form early and by a different door. It skips the
    // preflight too: those gates were answered when the ORIGINAL box was made,
    // and the hub's restore route inherits that grant the same way clone does.
    if (restoring) {
      startTransition(async () => {
        await submitRestore(restoring);
      });
      return;
    }
    startTransition(async () => {
      const asked = await askPreflight();
      // Questions shown: `answerPrompt` calls `proceed()` once they are answered.
      if (!asked) proceed();
    });
  };

  /**
   * Post the restore and hand its create job to the same log stream a create
   * uses — the hub stages the bundle's workspace and enqueues an ordinary create,
   * so from here on the two are the same thing.
   *
   * `force` is off by default and opt-in per attempt. Without it there was no way
   * out of the browser at all: `stageRestoreWorkspace` refuses a non-empty
   * destination, and ANY failed create after a successful stage — a capped
   * `persistent`, a bad provider — leaves one behind, so every later attempt at
   * the same bot died on "is not empty".
   */
  const submitRestore = async (target: { bot: string; stamp: string }) => {
    try {
      const { jobId: restoreJob } = await hubRpc.projects.restore({
        params: { id: projectId },
        body: {
          bot: target.bot,
          stamp: target.stamp,
          name: name.trim() || undefined,
          provider,
          ...(restoreForce ? { force: true } : {}),
        },
      });
      if (restoreJob) setJobId(restoreJob);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * Fetch the create-time questions. Returns true when there are some to show.
   * Advisory: a hub too old to serve the route still creates boxes, and a
   * `required` prompt is refused by the create itself rather than slipping
   * through silently.
   */
  const askPreflight = async (): Promise<boolean> => {
    setUnavailable([]);
    try {
      const j = await hubRpc.projects.createPreflight({
        params: { id: projectId },
        body: { agent, provider },
      });
      setUnavailable(j.unavailable);
      if (j.prompts.length > 0) {
        setPrompts(j.prompts as PromptRequest[]);
        setAnswers([]);
        return true;
      }
    } catch {
      /* advisory; fall through to creating */
    }
    return false;
  };

  /**
   * Everything after the questions: bake first when needed, else create.
   *
   * `collected` is threaded rather than read from state because the no-bake path
   * runs in the SAME tick as the `setAnswers` that produced it, and would
   * otherwise post the create with the previous render's answers. The bake path
   * re-enters through `startCreate` a job later, by which time state has caught
   * up — so its default is the state value.
   */
  const proceed = (collected: PromptAnswer[] = answers) => {
    // A size the base has to be re-baked at is the same two-phase flow as a
    // missing base, minus the stale-base question (the user just asked for
    // this, so there is nothing to confirm).
    if (sizeRebake?.required && !bakeNeeded) {
      startBake();
      return;
    }
    if (bakeNeeded) {
      // Docker auto-bakes (its base self-heals — same rule as the CLI); a
      // stale CLOUD base gets the CLI wizard's rebuild-vs-use-existing choice.
      // An in-flight bake is never re-asked — the create just waits on it.
      // Not asked when the SIZE is what forces the bake: "use existing image"
      // would boot at the baked size and silently drop what was just picked.
      if (
        !sizeRebake?.required &&
        providerId !== 'docker' &&
        providerFreshness?.baseStatus === 'stale' &&
        !providerFreshness.jobId
      ) {
        setStaleChoice(true);
        return;
      }
      startBake();
      return;
    }
    startCreate(collected);
  };

  // Phase 1: bake the provider's base image (or attach to an in-flight bake).
  // `startCreate` fires from the bake stream's `end: done`.
  const startBake = () => {
    setError(null);
    const inFlight = providerFreshness?.jobId;
    if (inFlight) {
      setBakeJobId(inFlight);
      return;
    }
    startTransition(async () => {
      try {
        const { jobId: bakeJob } = await hubRpc.system.providers.prepare({
          params: { id: providerId },
          // No force by default: a fresh-again base becomes a fast no-op job; a
          // stale fingerprint still triggers the rebuild.
          //
          // A SIZE change is the exception and needs force. It does not move the
          // build-context fingerprint, so the base still reads as fresh and the
          // bake would no-op — leaving the box at the old size with nothing to
          // show for the wait.
          body: {
            ...(chosenSize.length > 0 ? { size: chosenSize } : {}),
            ...(sizeRebake?.required ? { force: true } : {}),
          },
        });
        setBakeJobId(bakeJob);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  /**
   * Post the create. The questions were already asked and answered in `submit`,
   * so this fires straight after a bake (from the bake stream's `end: done`)
   * without stopping to prompt.
   */
  const startCreate = (collected: PromptAnswer[] = answers) => {
    setError(null);
    startTransition(async () => {
      await submitCreate(collected);
    });
  };

  /** Post the create with whatever answers were collected. */
  const submitCreate = async (promptAnswers: PromptAnswer[]) => {
    const body: Parameters<typeof hubRpc.boxes.create>[0]['body'] = {
      projectId,
      ...(unticked.length > 0 && tickedRepos.length > 0
        ? { repos: tickedRepos.map((r) => ({ url: r.url, path: r.path })) }
        : {}),
      agent,
      provider,
      ...(me && runFor && runFor !== me.user.id ? { ownerUserId: runFor } : {}),
      name: name.trim() || undefined,
      prompt: agent === 'none' ? undefined : prompt.trim() || undefined,
      // Only pin an explicit base when it differs from the current branch; leaving the current
      // branch selected bases the box on the host's literal HEAD (like `agentbox create` with no
      // --from-branch) and skips a redundant fetch. Uncommitted + untracked files carry over either way.
      fromBranch:
        fromBranch.trim() && fromBranch.trim() !== selected?.currentBranch
          ? fromBranch.trim()
          : undefined,
      setupWizard: agent !== 'none' && runSetup,
      // Both options land in ONE `opts`: two conditional `{ opts: ... }`
      // spreads would overwrite each other, silently dropping `persistent`
      // whenever a size was also picked.
      //
      // `persistent` is omitted unless asked for — sending `false` would
      // override the hub's own `box.persistent`, turning "no opinion" into an
      // opt-out. `size` goes only to providers that apply one per create;
      // daytona and e2b reject it there and got theirs baked in above.
      ...(() => {
        const opts: {
          persistent?: boolean;
          size?: string;
          location?: string;
          locationPinned?: boolean;
          promptAnswers?: PromptAnswer[];
          accounts?: Record<string, string>;
          skills?: { none?: boolean; include?: string[]; exclude?: string[] };
          mcp?: { none?: boolean; include?: string[]; exclude?: string[] };
        } = {};
        // Only an explicit pick: silence lets the hub apply `<agent>.account`.
        // Never with a restore, which hides the picker: the bundle decides.
        if (accountChoice && agent !== 'none' && !restoring) {
          opts.accounts = { [agent]: accountChoice };
        }
        // The user's answers to the preflight questions. Each id is matched
        // against the question the create actually asks, so a stale one is
        // refused rather than applied to a different question.
        if (promptAnswers.length > 0) opts.promptAnswers = promptAnswers;
        // Only a set the user changed (pickedSelection). Never with a restore
        // (the bundle decides).
        if (skillPreview && skillPicks && !restoring) {
          const sel = pickedSelection(skillPreview, skillChecked);
          if (sel) opts.skills = sel;
        }
        if (mcpPreview && mcpPicks && !restoring) {
          const sel = pickedSelection(mcpPreview, mcpChecked);
          if (sel) opts.mcp = sel;
        }
        // Sent only when it differs from what the API would derive on its own.
        // Silence is not `false`: it lets the hub's `box.persistent` decide,
        // and for a service agent it is what keeps the box always-on.
        //
        // A capped provider is the case where silence is WRONG. e2b and vercel
        // refuse `persistent: true`, and for a service agent the API derives
        // exactly that — so omitting the field made every OpenClaw create on
        // those providers fail, with the toggle sitting disabled and unable to
        // say otherwise. It has to opt out explicitly, which is what the CLI's
        // `--no-persistent` does.
        if (persistentCapped) {
          if (persistentByDefault) opts.persistent = false;
        } else if (persistent !== persistentByDefault) {
          opts.persistent = persistent;
        }
        if (chosenSize.length > 0 && providerOption?.sizeAppliesAt !== 'bake') {
          opts.size = chosenSize;
        }
        // A location the user picked is a pin: the box goes there or the create
        // fails, never a silent failover. Automatic sends nothing.
        if (chosenLocation.length > 0 && providerOption?.regions?.length) {
          opts.location = chosenLocation;
          opts.locationPinned = true;
        }
        return Object.keys(opts).length > 0 ? { opts } : {};
      })(),
    };
    try {
      setJobId((await hubRpc.boxes.create({ body })).jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setPrompts([]);
    router.refresh(); // surface the box as `creating`
  };

  /** Record one answer; the last one submits the create. */
  const answerPrompt = (value: string) => {
    const current = prompts[0];
    if (!current) return;
    const next = [...answers, { id: current.id, value }];
    const remaining = prompts.slice(1);
    // Any answer that abandons the create ends it here rather than sending a
    // decision the backend would only refuse.
    if (value === 'cancel') {
      setPrompts([]);
      setAnswers([]);
      return;
    }
    setAnswers(next);
    setPrompts(remaining);
    // Threaded, not read back from state: this runs in the same tick as the
    // `setAnswers` above.
    if (remaining.length === 0) proceed(next);
  };

  return (
    // Widen the dialog while the build log streams so long lines are readable.
    <Dialog onClose={onClose} className={jobId || bakeJobId ? 'max-w-[900px]' : 'max-w-[560px]'}>
      <DialogHeader>
        <DialogIcon>
          <Icons.box />
        </DialogIcon>
        <div>
          <DialogTitle>
            {prompts.length > 0
              ? 'Create box'
              : !jobId && bakeJobId
                ? 'Building base image'
                : 'Create box'}
          </DialogTitle>
          <DialogDescription>
            {selected ? selected.name : 'Start a box in a project'}
          </DialogDescription>
        </div>
        {/* Live job state next to the close button: pulsating while working, a pill when settled. */}
        {jobId || bakeJobId ? (
          <div className="ml-auto mr-8 flex-none pt-0.5">
            <JobStatusBadge status={jobStatus} loginPhase={loginPhase} />
          </div>
        ) : null}
      </DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        {/* Gates this hub could not run. Shown above everything else so a
            dropped `carry:` block is visible before the box is committed to,
            not discovered later inside a box missing its files. */}
        {unavailable.length > 0 && !jobId && !bakeJobId ? (
          <div className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
            {unavailable.map((u) => (
              <div key={u.topic}>
                <span className="font-medium text-amber-200">{u.topic}</span>
                <span className="text-muted-foreground"> — {u.reason}</span>
              </div>
            ))}
          </div>
        ) : null}
        {prompts.length > 0 ? (
          // One question at a time: answering the last one starts the create.
          <PromptView
            // Keyed so a queued second prompt gets a FRESH component
            // rather than inheriting the first one's state; harmless
            // while PromptView is stateless, required the moment it is not.
            key={prompts[0]!.id}
            request={prompts[0]!}
            onAnswer={answerPrompt}
            disabled={pending}
          />
        ) : jobId ? (
          <JobLogStream
            jobId={jobId}
            onStatus={setJobStatus}
            onDone={() => router.refresh()}
            onLogin={(l) => setLoginPhase(l?.phase ?? null)}
          />
        ) : bakeJobId ? (
          // Phase 1: the base-image bake streams here; `end: done` fires the create,
          // which swaps this for the create job's stream above.
          <>
            <p className="font-mono text-xs text-muted-foreground">
              Building the {providerOption?.label ?? providerId} base image — one-time, can take
              several minutes. The box is created automatically when it finishes.
            </p>
            <JobLogStream
              jobId={bakeJobId}
              onStatus={setJobStatus}
              onDone={(status) => {
                if (status === 'done') startCreate();
                else setError(`base image build ${status}`);
              }}
            />
            {error ? <div className="font-mono text-xs text-destructive">{error}</div> : null}
          </>
        ) : prompts.length > 0 ? null : (
          <>
            {!project ? (
              <Field label="Project">
                <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                  {projects.length === 0 ? (
                    <option value="">No projects — add one first</option>
                  ) : null}
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {bots.length > 0 ? (
              <Field label="Start from">
                <Select value={restoreKey} onChange={(e) => setRestoreKey(e.target.value)}>
                  <option value="">New workspace</option>
                  {bots.flatMap((b) =>
                    restorableBackups(b).map((backup) => (
                      <option
                        key={restoreKeyOf(b.bot, backup.stamp)}
                        value={restoreKeyOf(b.bot, backup.stamp)}
                      >
                        {b.bot} &mdash; {readableStamp(backup.stamp)}
                        {backup.stamp === b.latest ? ' (latest)' : ''}
                      </option>
                    )),
                  )}
                </Select>
                {restoring ? (
                  <>
                    <p className="mt-1.5 text-[11.5px] leading-normal text-muted-foreground">
                      Restores <span className="font-mono">{restoring.bot}</span> with{' '}
                      <strong>the same identity</strong> &mdash; same auth token, same pairings,
                      same history. Refused while the box this backup came from is still running:
                      two live gateways cannot share one identity.
                    </p>
                    <label className="mt-2 flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={restoreForce}
                        onChange={(e) => setRestoreForce(e.target.checked)}
                        className="mt-0.5 h-4 w-4 flex-none accent-primary"
                      />
                      <span className="text-[11.5px] leading-normal text-muted-foreground">
                        Restore anyway if the source box is still running, or the destination is not
                        empty
                      </span>
                    </label>
                  </>
                ) : null}
              </Field>
            ) : null}
            {projectRepos.length > 1 && !restoring ? (
              // A group, not <Field>: that is a <label>, and the checkboxes
              // have their own.
              <div role="group" aria-label="Repos" className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-secondary-foreground">Repos</span>
                <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
                  {projectRepos.map((r) => (
                    <label key={r.url} className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={!unticked.includes(r.url)}
                        onChange={(e) =>
                          setUntickedRepos({
                            project: projectId,
                            urls: e.target.checked
                              ? unticked.filter((u) => u !== r.url)
                              : [...unticked, r.url],
                          })
                        }
                        className="mt-0.5 h-4 w-4 flex-none accent-primary"
                      />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-xs font-medium text-secondary-foreground">
                          /workspace/{r.path}
                          {r.primary ? (
                            <span className="ml-1.5 font-mono text-muted-foreground">
                              (primary)
                            </span>
                          ) : null}
                        </span>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {r.url}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
                {noRepoTicked ? (
                  <p className="text-xs text-destructive">Pick at least one repo.</p>
                ) : null}
              </div>
            ) : null}
            <Field label="Provider">
              <Select
                value={provider}
                onChange={(e) => {
                  providerPicked.current = true;
                  setProvider(e.target.value);
                }}
              >
                {providers.map((p) => (
                  <option
                    key={p.id}
                    // A control-box provider is disabled even when it IS set up
                    // there: this hub is a mirror of that machine, not a second
                    // way to drive it. The CLI routes such creates to the
                    // control box; from here, its own UI is the place.
                    disabled={!p.configured || p.origin === 'hub'}
                    title={
                      p.origin === 'hub'
                        ? `Create these on the control box${p.hubUrl ? ` (${p.hubUrl})` : ''}`
                        : p.reason
                    }
                    value={p.id}
                  >
                    {p.label}
                    {p.origin === 'hub'
                      ? ' — create on the control box'
                      : p.configured
                        ? ''
                        : ' — not configured'}
                  </option>
                ))}
              </Select>
            </Field>
            {controlBoxUrl ? (
              <p className="-mt-2 text-xs text-muted-foreground">
                Cloud boxes are created on your control box.{' '}
                <a
                  href={`${controlBoxUrl}/boxes`}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  Open it ↗
                </a>
              </p>
            ) : null}
            {bakeNeeded ? (
              <p
                className="-mt-2 font-mono text-xs text-amber-600 dark:text-amber-400"
                title={providerFreshness?.baseStaleReason}
              >
                {providerFreshness?.jobId
                  ? 'A base-image build is already running — the box will be created when it finishes.'
                  : providerFreshness?.baseStatus === 'unprepared'
                    ? 'First use of this provider: the base image will be downloaded or built first (can take 5–10 minutes).'
                    : 'The base image is out of date and will be rebuilt first (can take 5–10 minutes).'}
              </p>
            ) : null}
            {/* Base branch picker: the box forks its per-box branch from this ref.
                Hidden on the hosted path (no local repo → empty branch list), and
                for a restore, which has no base ref at all: the bundle's workspace
                IS the new box's project and nothing is forked from the host repo. */}
            {restoring ? null : branches === null ? (
              <Field label="Base branch">
                <Select value="" disabled>
                  <option value="">Loading branches…</option>
                </Select>
              </Field>
            ) : branches.length > 0 ? (
              <Field label="Base branch">
                <Select value={fromBranch} onChange={(e) => setFromBranch(e.target.value)}>
                  {/* Empty = the repo's current HEAD when it isn't a named ref. */}
                  {selected?.currentBranch && !branches.includes(selected.currentBranch) ? (
                    <option value="">{selected.currentBranch} (current)</option>
                  ) : null}
                  {branches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                      {b === selected?.currentBranch ? ' (current)' : ''}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {/* No Agent row for a restore: the bundle records whose identity it
                holds, so a picker here would let the user choose an agent the
                restore then ignores. */}
            {restoring ? null : (
              <Field label="Agent">
                <Select value={agent} onChange={(e) => setAgent(e.target.value as Agent)}>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {/* Flag an agent this machine has no config or saved login for.
                        Still selectable — the box installs it on demand — but say
                        so, since it will start out asking the user to sign in. */}
                      {a.installed === false ? `${a.label} — not set up on this host` : a.label}
                    </option>
                  ))}
                  <option value="none">Empty — just create the box</option>
                </Select>
              </Field>
            )}
            {!restoring && agent !== 'none' && agentAccounts.length > 0 ? (
              <Field label="Account">
                <Select value={accountChoice} onChange={(e) => setAccountChoice(e.target.value)}>
                  <option value="">Default (or this project&apos;s {agent}.account)</option>
                  {agentAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.id} ({a.kind})
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {!restoring && me && members && members.length > 1 ? (
              <Field label="Run for">
                <Select value={runFor} onChange={(e) => setRunFor(e.target.value)}>
                  {members.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.userId === me.user.id ? `${m.name} (me)` : m.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label="Name (optional)">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="auto" />
            </Field>
            {/* Never for a restore: the bundle brings its own workspace and its
                own agentbox.yaml, and there is no first turn to seed — the
                restored box runs a daemon, not a conversation. */}
            {selected?.needsSetup && agent !== 'none' && !restoring ? (
              <label className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={runSetup}
                  onChange={(e) => setRunSetup(e.target.checked)}
                  className="mt-0.5 h-4 w-4 flex-none accent-primary"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium text-secondary-foreground">
                    Run setup wizard
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    This project has no agentbox.yaml — the agent explores the repo and proposes one
                    on its first turn.
                  </span>
                </span>
              </label>
            ) : null}
            {agent === 'none' && !restoring ? (
              <NoAgentNote screen={providerOption?.capabilities?.nativeScreen === true} />
            ) : null}
            {/* Advanced: size, location + initial prompt, collapsed to keep the form lean.
                Same two rows as the tray's Advanced section — keep them in step. */}
            <div className="flex flex-col gap-4">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="flex cursor-pointer items-center gap-1.5 self-start text-xs font-medium text-secondary-foreground transition-colors hover:text-foreground"
              >
                <Icons.chevR
                  className={cn('size-3.5 transition-transform', showAdvanced && 'rotate-90')}
                />
                Advanced
              </button>
              {showAdvanced ? (
                <>
                  {/* Size. Entirely descriptor-driven: the choices, the grammar
                      hint, and whether a change needs a re-bake all come from
                      the provider, so a community plugin gets the same picker
                      by declaring `sizes`. Absent for docker, whose knobs are
                      box.memory / box.cpus. */}
                  {providerOption && sizeChoices.length ? (
                    <div className="flex flex-col gap-1.5">
                      <Field label="Size">
                        <Select
                          value={size}
                          onChange={(e) => {
                            setSize(e.target.value);
                            if (e.target.value !== CUSTOM_SIZE) setCustomSize('');
                          }}
                        >
                          <option value="">
                            {regionDefault ? `Default here (${regionDefault})` : 'Provider default'}
                          </option>
                          {sizeChoices.map((s) => (
                            <option key={s.key} value={s.key}>
                              {s.label}
                            </option>
                          ))}
                          {providerOption.sizeHint ? (
                            <option value={CUSTOM_SIZE}>Custom…</option>
                          ) : null}
                        </Select>
                      </Field>
                      {size === CUSTOM_SIZE ? (
                        <Input
                          value={customSize}
                          onChange={(e) => setCustomSize(e.target.value)}
                          placeholder={providerOption.sizeHint}
                          autoFocus
                        />
                      ) : null}
                      {sizeRebake?.required ? (
                        // The provider's own sentence names the baked size, which is
                        // detail rather than a decision — it rides the tooltip.
                        <p className="font-mono text-xs text-amber-500" title={sizeRebake.reason}>
                          {providerOption.label} fixes the size at bake time, so the base image is
                          rebuilt first
                          {providerOption.bake?.approxMinutes
                            ? ` (about ${providerOption.bake.approxMinutes} min)`
                            : ''}
                          .
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {/* Location. Descriptor-driven like Size: shown only when the
                      provider declares `regions`, Custom only with a
                      `regionHint`. Automatic = send nothing. */}
                  {providerOption?.regions?.length ? (
                    <div className="flex flex-col gap-1.5">
                      <Field label="Location">
                        <Select
                          value={location}
                          onChange={(e) => {
                            setLocation(e.target.value);
                            if (e.target.value !== CUSTOM_LOCATION) setCustomLocation('');
                          }}
                        >
                          <option value="">Automatic</option>
                          {providerOption.regions.map((r) => (
                            <option key={r.key} value={r.key}>
                              {r.label}
                            </option>
                          ))}
                          {providerOption.regionHint ? (
                            <option value={CUSTOM_LOCATION}>Custom…</option>
                          ) : null}
                        </Select>
                      </Field>
                      {location === CUSTOM_LOCATION ? (
                        <Input
                          value={customLocation}
                          onChange={(e) => setCustomLocation(e.target.value)}
                          placeholder={providerOption.regionHint}
                          autoFocus
                        />
                      ) : null}
                      {placement && !placement.offered ? (
                        <p className="font-mono text-xs text-amber-500">
                          {placement.reason ?? `Not available in ${chosenLocation}.`}
                        </p>
                      ) : placement?.offered ? (
                        <p className="font-mono text-xs text-secondary-foreground">
                          {sizeForPlacement
                            ? `${sizeForPlacement} is available in ${chosenLocation}.`
                            : `A box can be created in ${chosenLocation}.`}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {/* Library skills, prefilled from the hub's skill bindings for
                      this project and workspace. */}
                  {/* A group, not <Field>: that is a <label>, and nesting the
                      checkboxes' own labels inside it is invalid. */}
                  {skillPreview && !restoring ? (
                    <div role="group" aria-label="Skills" className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-secondary-foreground">Skills</span>
                      <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
                        {skillPreview.map((row) => (
                          <label key={row.name} className="flex items-start gap-2.5">
                            <input
                              type="checkbox"
                              checked={skillChecked(row)}
                              onChange={(e) =>
                                setSkillPicks((prev) => ({
                                  ...(prev ?? {}),
                                  [row.name]: e.target.checked,
                                }))
                              }
                              className="mt-0.5 h-4 w-4 flex-none accent-primary"
                            />
                            <span className="flex min-w-0 flex-col gap-0.5">
                              <span className="text-xs font-medium text-secondary-foreground">
                                {row.name}
                                {row.from !== 'default' ? (
                                  <span className="ml-1.5 font-mono text-muted-foreground">
                                    ({row.included ? 'on' : 'off'} by {row.from} binding)
                                  </span>
                                ) : null}
                              </span>
                              {row.description ? (
                                <span className="truncate font-mono text-xs text-muted-foreground">
                                  {row.description}
                                </span>
                              ) : null}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {/* Library MCP servers, prefilled the same way. */}
                  {mcpPreview && !restoring ? (
                    <div role="group" aria-label="MCP servers" className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-secondary-foreground">
                        MCP servers
                      </span>
                      <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
                        {mcpPreview.map((row) => (
                          <label key={row.name} className="flex items-start gap-2.5">
                            <input
                              type="checkbox"
                              checked={mcpChecked(row)}
                              onChange={(e) =>
                                setMcpPicks((prev) => ({
                                  ...(prev ?? {}),
                                  [row.name]: e.target.checked,
                                }))
                              }
                              className="mt-0.5 h-4 w-4 flex-none accent-primary"
                            />
                            <span className="text-xs font-medium text-secondary-foreground">
                              {row.name}
                              {row.placement ? (
                                <span className="ml-1.5 rounded border border-border px-1 py-px font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
                                  {MCP_PLACEMENT_LABEL[row.placement]}
                                </span>
                              ) : null}
                              {row.from !== 'default' ? (
                                <span className="ml-1.5 font-mono text-muted-foreground">
                                  ({row.included ? 'on' : 'off'} by {row.from} binding)
                                </span>
                              ) : null}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {agent !== 'none' ? (
                    <Field label="Initial prompt (optional)">
                      <Textarea
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        rows={3}
                        placeholder="Leave empty to just start the agent — attach later from a terminal or SSH."
                      />
                    </Field>
                  ) : null}
                  {/* Always-on box. Secondary on purpose: an expendable box is the
                      right default for coding work, and this is the exception. */}
                  <label
                    className={cn(
                      'flex items-start gap-2.5',
                      persistentCapped && 'cursor-not-allowed opacity-60',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={persistent}
                      disabled={persistentCapped}
                      onChange={(e) => setPersistentChoice(e.target.checked)}
                      className="mt-0.5 h-4 w-4 flex-none accent-primary"
                    />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-xs font-medium text-secondary-foreground">
                        Persistent
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {persistentCapped
                          ? `${providerOption?.label ?? providerId} caps how long a sandbox can live, so an always-on box is not possible there.`
                          : 'Keep this box always on and protected from pruning'}
                      </span>
                    </span>
                  </label>
                </>
              ) : null}
            </div>
            {error ? <div className="font-mono text-xs text-destructive">{error}</div> : null}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        {prompts.length > 0 ? (
          // The prompt's own choice buttons are the action here; a second
          // "Create" would let the user skip the question it is asking.
          <>
            <span className="mr-auto self-center font-mono text-xs text-muted-foreground">
              {prompts.length > 1
                ? `${String(prompts.length)} questions before this box is created`
                : 'One question before this box is created'}
            </span>
            <Button variant="outline" onClick={onClose} disabled={pending}>
              Cancel
            </Button>
          </>
        ) : jobId || bakeJobId ? (
          <>
            {jobStatus === 'streaming' ? (
              <span className="mr-auto self-center font-mono text-xs text-muted-foreground">
                {jobId
                  ? 'The box + agent start in the background — you can close this.'
                  : // The bake→create chain lives in this modal; closing it would
                    // finish the bake server-side but never fire the create.
                    'Keep this open — the box is created when the build finishes.'}
              </span>
            ) : null}
            <Button onClick={onClose}>Close</Button>
          </>
        ) : staleChoice ? (
          // Cloud stale base: the CLI wizard's rebuild-vs-use-existing choice.
          <>
            <span
              className="mr-auto self-center font-mono text-xs text-muted-foreground"
              title={providerFreshness?.baseStaleReason}
            >
              The {providerOption?.label ?? providerId} base image is out of date.
            </span>
            <Button variant="outline" onClick={() => setStaleChoice(false)} disabled={pending}>
              Cancel
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setStaleChoice(false);
                startCreate();
              }}
              disabled={pending}
            >
              Use existing image
            </Button>
            <Button
              onClick={() => {
                setStaleChoice(false);
                startBake();
              }}
              disabled={pending}
            >
              Rebuild &amp; create
            </Button>
          </>
        ) : (
          <>
            <Button variant="outline" onClick={onClose} disabled={pending}>
              Cancel
            </Button>
            <Button
              onClick={submit}
              disabled={pending || !projectId || (noRepoTicked && !restoring)}
            >
              {pending ? 'Starting…' : restoring ? 'Restore' : 'Create box'}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}

// The build-job state, shown as a status pill in the modal header. `badge-create`
// pulses (working); `badge-run` is the settled green (done); `badge-err` is red.
// A terminal job status always wins; only while the job is still running does a
// pending Claude re-login take over the pill (amber "Login required"), since the
// create is blocked on it.
function JobStatusBadge({
  status,
  loginPhase,
}: {
  status: string;
  loginPhase?: JobLoginState['phase'] | null;
}) {
  if (status === 'done') {
    return (
      <Badge className="badge-run">
        <span className="badge-dot" />
        Done
      </Badge>
    );
  }
  if (status === 'failed' || status === 'error' || status === 'cancelled') {
    return (
      <Badge className="badge-err">
        <span className="badge-dot" />
        Failed
      </Badge>
    );
  }
  // A failed re-login is terminal for the create too — show red immediately rather
  // than "Working…" during the brief window before the job status flips to failed.
  if (loginPhase === 'error') {
    return (
      <Badge className="badge-err">
        <span className="badge-dot" />
        Login failed
      </Badge>
    );
  }
  if (loginPhase === 'awaiting-code' || loginPhase === 'starting' || loginPhase === 'exchanging') {
    return (
      <Badge className="badge-create">
        <span className="badge-dot" />
        Login required
      </Badge>
    );
  }
  return (
    <Badge className="badge-create">
      <span className="badge-dot" />
      Working…
    </Badge>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-secondary-foreground">{label}</span>
      {children}
    </label>
  );
}
