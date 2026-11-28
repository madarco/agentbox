'use client';

// Providers settings — install (credentials) + bake (image) a sandbox provider
// entirely over the public REST API. This is a PURE HTTP CLIENT: every mutation
// is a `fetch('/api/v1/...')`, never a server action, so it keeps working when
// the hub runs remotely (see docs/hub-provider-install-plan.md). Bake progress
// streams over the same per-job SSE the create modal uses, via JobLogStream.

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import { useStore } from '@/lib/boxes/store';
import type { ProviderOption } from '@/lib/boxes/types';
import { JobLogStream } from '../../boxes/components/job-log-stream';
import { RemoteDockerHosts } from './remote-docker-hosts';

interface CredField {
  key: string;
  label: string;
  placeholder?: string;
  optional?: boolean;
  /** False for an identifier (a team or project id) that needs no masking. */
  secret?: boolean;
}

/**
 * Credential fields for a provider row, from the descriptor the API serves.
 *
 * This replaced a hardcoded per-provider table, which is what let a registered
 * community provider render a correct form: the hub sends `credentials.fields`
 * for built-ins and plugins alike. `PLACEHOLDERS` is cosmetic only — an example
 * value AgentBox happens to know for a built-in — and its absence just means a
 * plain input.
 *
 * A field with `optional` is one the form drops when left empty (blank means
 * "leave as-is", never "clear"; clearing is a CLI `config unset`).
 */
const PLACEHOLDERS: Record<string, string> = {
  'e2b.apiKey': 'e2b_…',
  'daytona.apiKey': 'dtn_…',
  'hetzner.token': 'project read+write token',
  'vercel.token': 'vercel token',
  'vercel.teamId': 'team_… (blank keeps the saved one)',
  'vercel.projectId': 'prj_… (blank keeps the saved one)',
  'digitalocean.token': 'personal access token (read+write)',
  'digitalocean.project': 'name or UUID — blank leaves it unchanged',
};

/** Where to get a provider's credentials, shown at the top of its dialog. Cosmetic, like PLACEHOLDERS. */
const CRED_HELP: Record<string, { url: string; linkText: string; steps: string[] }> = {
  vercel: {
    url: 'https://vercel.com/account/settings/tokens',
    linkText: 'vercel.com/account/settings/tokens',
    steps: [
      'Scope the token to the team that owns your project, or to Full Account.',
      "A token scoped to one team also needs that team's ID, from the team's Settings, General.",
      "The project ID is in the project's Settings, General.",
    ],
  },
};

function credFields(p: ProviderOption): CredField[] {
  return (p.credentials?.fields ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    placeholder: PLACEHOLDERS[`${p.id}.${f.key}`] ?? f.hint,
    optional: f.optional,
    secret: f.secret,
  }));
}

export function ProvidersSection() {
  const { state } = useStore();
  // Base freshness (`baseStatus`) is off the getData()/SSE hot path — fetch it
  // once here via the opt-in endpoint and merge onto the store providers, so a
  // baked-but-stale provider can nag "needs re-bake". A refresh (after a bake)
  // re-runs this effect since `state.providers` changes identity.
  const [freshness, setFreshness] = useState<
    Record<string, Pick<ProviderOption, 'baseStatus' | 'baseStaleReason'>>
  >({});
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/v1/providers?freshness=1', { credentials: 'same-origin' });
        if (!res.ok) return;
        // The success envelope returns the collection directly (see api/v1/lib/envelope.ok).
        const j = (await res.json()) as { providers?: ProviderOption[] };
        if (cancelled) return;
        const map: Record<string, Pick<ProviderOption, 'baseStatus' | 'baseStaleReason'>> = {};
        for (const p of j.providers ?? []) {
          map[p.id] = { baseStatus: p.baseStatus, baseStaleReason: p.baseStaleReason };
        }
        setFreshness(map);
      } catch {
        // Freshness is best-effort; leave the badge on its non-stale state.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state.providers]);
  return (
    // Anchor target: the System page links here ("Bake in Settings") so a stale
    // row leads to the control that fixes it.
    <Card id="providers" className="scroll-mt-6 divide-y divide-border/60 overflow-hidden">
      {state.providers.map((p) => (
        <ProviderRow key={p.id} provider={{ ...p, ...freshness[p.id] }} />
      ))}
    </Card>
  );
}

function statusBadge(p: ProviderOption) {
  if (p.configured) {
    // Baked but the runtime build context has changed since — surface a re-bake nag.
    if (p.baseStatus === 'stale') {
      return (
        <Badge className="badge-warn gap-1.5 normal-case" title={p.baseStaleReason}>
          stale — re-bake
        </Badge>
      );
    }
    // Docker: configured stays true (create self-heals) but the base image
    // hasn't been built yet — the first create will bake it.
    if (p.baseStatus === 'unprepared') {
      return <Badge className="gap-1.5 normal-case">needs bake</Badge>;
    }
    return (
      <Badge className="badge-run gap-1.5 normal-case">
        <span className="badge-dot" />
        ready
      </Badge>
    );
  }
  if (p.hasCredentials) return <Badge className="gap-1.5 normal-case">needs bake</Badge>;
  // A control-box row whose credential state we could not read. "needs
  // credentials" would be a specific claim about a machine we did not reach.
  if (p.hasCredentials === undefined && p.origin === 'hub') {
    return <Badge className="gap-1.5 normal-case">unknown</Badge>;
  }
  return <Badge className="gap-1.5 normal-case">needs credentials</Badge>;
}

// remote-docker's badge counts registered host aliases (null = still loading).
function hostCountBadge(n: number | null) {
  if (n === null) return <Badge className="gap-1.5 normal-case">…</Badge>;
  if (n === 0) return <Badge className="gap-1.5 normal-case">no hosts</Badge>;
  return (
    <Badge className="badge-run gap-1.5 normal-case">
      <span className="badge-dot" />
      {n} {n === 1 ? 'host' : 'hosts'}
    </Badge>
  );
}

// A fixed-length dot mask shown in a field that already has a saved value — a
// placeholder signal (the API never returns the real secret), never submitted.
const MASK = '••••••••••••';

function ProviderRow({ provider: p }: { provider: ProviderOption }) {
  const router = useRouter();
  const fields = credFields(p);
  const [credsOpen, setCredsOpen] = useState(false);
  // remote-docker's host list: always collapsed until its row is clicked.
  const [showForm, setShowForm] = useState(false);
  // A bake in flight: from a live job (p.jobId, survives navigation) or one we
  // just started here.
  const [jobId, setJobId] = useState<string | null>(p.jobId ?? null);
  const [baking, setBaking] = useState(false);
  const [bakeError, setBakeError] = useState<string | null>(null);
  // remote-docker has no credential and no single base image — it manages a set
  // of SSH host aliases, each baked on its own. The row nests that UI instead of
  // the credential form + provider Bake button, and its badge counts hosts.
  const isRD = p.id === 'remote-docker';
  const [hostCount, setHostCount] = useState<number | null>(null);

  const bake = async (): Promise<void> => {
    setBaking(true);
    setBakeError(null);
    try {
      const res = await fetch(`/api/v1/providers/${encodeURIComponent(p.id)}/prepare`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        // Re-bake an already-configured provider with force; first bake is plain.
        body: JSON.stringify(p.configured ? { force: true } : {}),
      });
      const j = (await res.json().catch(() => null)) as {
        jobId?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !j?.jobId) {
        setBakeError(j?.error?.message ?? `request failed (${res.status})`);
        return;
      }
      setJobId(j.jobId);
    } catch (err) {
      setBakeError(err instanceof Error ? err.message : String(err));
    } finally {
      setBaking(false);
    }
  };

  // This row describes the CONTROL BOX, because that is where boxes on this
  // provider are created and baked. Credentials and bakes there are its own
  // hub's to manage, so the row is a read-only mirror with a link out — the
  // alternative (proxying every action through this hub) would make two UIs
  // responsible for one machine's state.
  const onHub = p.origin === 'hub';
  // A bake needs credentials only when the provider actually takes some. Gating
  // on `id === 'docker'` left every credential-free plugin unbakeable.
  const canBake = fields.length === 0 || p.hasCredentials;
  const hasFields = fields.length > 0;
  // Only remote-docker expands (its host list); credentials open in a dialog.
  const expandable = !onHub && isRD;

  return (
    <div className="flex flex-col gap-3 p-4 px-5">
      {/* remote-docker: the whole header row toggles its host list. */}
      <div
        className={cn('flex items-center gap-3', expandable && 'cursor-pointer')}
        onClick={expandable ? () => setShowForm((s) => !s) : undefined}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[14px] font-semibold">
            {p.label}
            {isRD ? hostCountBadge(hostCount) : statusBadge(p)}
            {onHub ? (
              <Badge
                className="gap-1.5 normal-case"
                title="Boxes on this provider are created and baked on the control box, so this is its state — not this machine's."
              >
                control box
              </Badge>
            ) : null}
          </div>
          {isRD ? (
            <div className="mt-0.5 text-[12.5px] text-muted-foreground">
              No login — connects over your own SSH.
            </div>
          ) : p.reason ? (
            <div className="mt-0.5 text-[12.5px] text-muted-foreground">{p.reason}</div>
          ) : null}
        </div>
        {onHub ? (
          <a
            href={p.hubUrl ? `${p.hubUrl}/settings` : undefined}
            target="_blank"
            rel="noreferrer"
            className="flex-none text-[12.5px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            Manage on the control box ↗
          </a>
        ) : isRD ? null : (
          <div className="flex flex-none items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {hasFields ? (
              <Button
                type="button"
                size="sm"
                variant={p.hasCredentials ? 'ghost' : 'outline'}
                aria-label={`${p.label} credentials`}
                onClick={() => setCredsOpen(true)}
              >
                <Icons.key className="size-3.5" />
                {p.hasCredentials ? 'Credentials' : 'Add credentials'}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant={p.configured ? 'outline' : 'default'}
              disabled={!canBake || baking || !!jobId}
              onClick={() => void bake()}
              title={canBake ? undefined : 'Add credentials first'}
            >
              <Icons.refresh className="size-3.5" />
              {jobId ? 'Baking…' : baking ? 'Starting…' : p.configured ? 'Re-bake' : 'Bake image'}
            </Button>
          </div>
        )}
        {expandable ? (
          <Icons.chevR
            className={cn(
              'size-4 flex-none text-muted-foreground transition-transform',
              showForm && 'rotate-90',
            )}
          />
        ) : null}
      </div>

      {isRD ? (
        // Mounted always so it fetches on mount and feeds the collapsed count
        // badge; only shown when the row is expanded.
        <div className={cn(!showForm && 'hidden')}>
          <RemoteDockerHosts onCount={setHostCount} />
        </div>
      ) : null}

      {credsOpen ? (
        <CredentialsDialog
          provider={p}
          fields={fields}
          onClose={() => setCredsOpen(false)}
          onSaved={() => {
            setCredsOpen(false);
            router.refresh(); // hasCredentials flips in getData
          }}
        />
      ) : null}

      {bakeError ? <div className="text-xs text-red-400">{bakeError}</div> : null}

      {jobId ? (
        <JobLogStream
          jobId={jobId}
          endpoint={`/api/v1/jobs/${encodeURIComponent(jobId)}/logs`}
          onDone={() => {
            setJobId(null);
            router.refresh(); // configured flips true in getData
          }}
        />
      ) : null}
    </div>
  );
}

function CredentialsDialog({
  provider: p,
  fields,
  onClose,
  onSaved,
}: {
  provider: ProviderOption;
  fields: CredField[];
  onClose: () => void;
  onSaved: () => void;
}) {
  // Required fields re-mask when emptied; optional ones (e.g. vercel team/project) don't.
  const maskableKeys = new Set(fields.filter((f) => !f.optional).map((f) => f.key));
  const help = CRED_HELP[p.id];
  const [values, setValues] = useState<Record<string, string>>({});
  // Start required fields masked when the provider already has credentials.
  const [masked, setMasked] = useState<Record<string, boolean>>(() =>
    p.hasCredentials
      ? Object.fromEntries(fields.filter((f) => !f.optional).map((f) => [f.key, true]))
      : {},
  );
  const [savingCreds, setSavingCreds] = useState(false);
  const [credError, setCredError] = useState<string | null>(null);

  const saveCreds = async (): Promise<void> => {
    setSavingCreds(true);
    setCredError(null);
    try {
      const body: Record<string, string> = {};
      for (const f of fields) {
        if (masked[f.key]) continue; // the dot mask is a placeholder, not a value
        const v = (values[f.key] ?? '').trim();
        if (v) body[f.key] = v;
      }
      const res = await fetch(`/api/v1/providers/${encodeURIComponent(p.id)}/credentials`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setCredError(j?.error?.message ?? `request failed (${res.status})`);
        return;
      }
      onSaved();
    } catch (err) {
      setCredError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCreds(false);
    }
  };

  return (
    <Dialog onClose={savingCreds ? () => {} : onClose}>
      <DialogHeader>
        <DialogIcon>
          <Icons.key />
        </DialogIcon>
        <div>
          <DialogTitle>{p.label} credentials</DialogTitle>
          <DialogDescription>
            {p.hasCredentials
              ? 'saved values stay unless you type a new one'
              : 'stored on this hub'}
          </DialogDescription>
        </div>
      </DialogHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void saveCreds();
        }}
      >
        <DialogBody className="flex flex-col gap-3">
          {help ? (
            <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-[12px] text-muted-foreground">
              <div>
                Create a token at{' '}
                <a
                  href={help.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-foreground underline underline-offset-2"
                >
                  {help.linkText} ↗
                </a>
              </div>
              {help.steps.map((step) => (
                <div key={step}>{step}</div>
              ))}
            </div>
          ) : null}
          {fields.map((f, i) => (
            <div key={f.key} className="flex flex-col gap-1">
              <label
                htmlFor={`cred-${p.id}-${f.key}`}
                className="text-[11.5px] font-medium text-muted-foreground"
              >
                {f.label}
                {f.optional ? ' (optional)' : ''}
              </label>
              <Input
                id={`cred-${p.id}-${f.key}`}
                type={f.secret === false ? 'text' : 'password'}
                autoComplete="off"
                autoFocus={i === 0 && !masked[f.key]}
                disabled={savingCreds}
                value={masked[f.key] ? MASK : (values[f.key] ?? '')}
                placeholder={f.placeholder}
                onFocus={() => {
                  // Clear the "already saved" mask on focus so a fresh value can be typed.
                  if (masked[f.key]) {
                    setMasked((m) => ({ ...m, [f.key]: false }));
                    setValues((v) => ({ ...v, [f.key]: '' }));
                  }
                }}
                onBlur={() => {
                  // Restore the mask if a previously-saved field was left empty.
                  if (
                    maskableKeys.has(f.key) &&
                    p.hasCredentials &&
                    !(values[f.key] ?? '').trim()
                  ) {
                    setMasked((m) => ({ ...m, [f.key]: true }));
                  }
                }}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                className="font-mono text-xs"
              />
            </div>
          ))}
          {credError ? <div className="text-xs text-red-400">{credError}</div> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={savingCreds} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={savingCreds}>
            {savingCreds ? 'Saving…' : 'Save credentials'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
