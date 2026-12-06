// GET /system — "what is running here, and do I need to re-bake?". Reports the
// hub's version + build/channel/source, the deploy record (when this machine is
// an exposed/deployed control box), each provider's baked-base record with its
// fingerprint and freshness, and the box-image build-context manifest (what
// skills / agents / config are baked in). Read-only.
//
// Freshness comes from the in-process host backend (backend.providersWithFreshness).
// The prepared-state reads, deploy record, and build-context manifest come from
// `globalThis.__AGENTBOX_HUB_SYSTEM` — set by server.ts, which reads them from
// @agentbox/sandbox-core in its OWN scope. This module must NOT import
// @agentbox/sandbox-core directly: it depends on execa (serverExternalPackages),
// and a route-level runtime import ERR_MODULE_NOT_FOUNDs in the standalone build
// (turbopack emits a mangled execa external). The seam mirrors __AGENTBOX_HUB_CUSTODY.
import { hubProfile } from '@/lib/auth-config';
import type { HubBackend } from '@/lib/boxes/backend-types';
import type { ProviderOption } from '@/lib/boxes/types';
import { describeHubBuild, isBaked, type ProviderBake } from './system-info';

// Providers that bake a single base snapshot. remote-docker is excluded — it bakes
// per host alias (no single base record), so it belongs on the settings page, not
// the "is the base fresh?" table. vz runs only on a hub on an Apple silicon Mac,
// so its rows (vz, vz-macos, vz-omarchy) show only once this hub has that base (OPTIONAL_BASE_PROVIDERS).
const BASE_PROVIDERS: readonly string[] = [
  'docker',
  'daytona',
  'hetzner',
  'vercel',
  'e2b',
  'digitalocean',
];
const OPTIONAL_BASE_PROVIDERS: readonly string[] = ['vz', 'vz-macos', 'vz-omarchy'];
const PROVIDER_LABELS: Record<string, string> = {
  docker: 'Docker',
  daytona: 'Daytona',
  hetzner: 'Hetzner',
  vercel: 'Vercel',
  e2b: 'E2B',
  digitalocean: 'DigitalOcean',
  vz: 'Apple VZ',
  'vz-macos': 'Apple VZ macOS',
  'vz-omarchy': 'Omarchy on Apple VZ',
};

type DeployRecordView = NonNullable<
  ReturnType<NonNullable<typeof globalThis.__AGENTBOX_HUB_SYSTEM>['deployRecord']>
>;

export async function systemView(backend: HubBackend | null) {
  const version = process.env.AGENTBOX_CLI_VERSION ?? null;
  const commit = process.env.AGENTBOX_CLI_COMMIT ?? null;

  // The system seam (@agentbox/sandbox-core reads, in server.ts scope). Absent on
  // the plane / Postgres path — the route then degrades: no deploy record, nothing
  // baked, an empty image manifest, exactly like custody's not-enabled path.
  const sys = globalThis.__AGENTBOX_HUB_SYSTEM;
  const record = sys?.deployRecord() ?? null;
  const build = describeHubBuild({ version, source: record?.source ?? null });

  // Freshness (baseStatus/baseStaleReason) is only available on the in-process
  // host backend — same limitation as GET /providers?freshness=1. Absent → the
  // prepared record alone tells us baked-or-not, just not fresh-or-stale.
  const freshness = new Map<
    string,
    Pick<ProviderOption, 'baseStatus' | 'baseStaleReason' | 'bakeDiff' | 'origin' | 'hubUrl'>
  >();
  if (backend) {
    try {
      for (const p of await backend.providersWithFreshness()) {
        freshness.set(p.id, {
          baseStatus: p.baseStatus,
          baseStaleReason: p.baseStaleReason,
          bakeDiff: p.bakeDiff,
          origin: p.origin,
          hubUrl: p.hubUrl,
        });
      }
    } catch {
      // Best-effort — leave freshness empty; the bake records still render.
    }
  }

  const rows = [
    ...BASE_PROVIDERS,
    ...OPTIONAL_BASE_PROVIDERS.filter((id) =>
      isBaked(freshness.get(id)?.baseStatus, (sys?.preparedBase(id) ?? null) !== null),
    ),
  ];
  const providers: ProviderBake[] = rows.map((id) => {
    const prepared = sys?.preparedBase(id) ?? null;
    const f = freshness.get(id);
    // Freshness (when the in-process backend computed it) is authoritative about
    // whether the base exists: only `unprepared` means no stored base. `unknown`
    // still has a stored fingerprint — baked, just not freshness-verifiable — so
    // it stays baked and keeps its metadata. Absent freshness (the plane read
    // path) → fall back to whether a bake record exists. See isBaked().
    // A control-box row's readiness came from THAT machine. Its per-bake
    // metadata lives there too, so the local prepared record is dropped rather
    // than shown beside a status it does not belong to.
    const onHub = f?.origin === 'hub';
    const baked = onHub ? isBaked(f?.baseStatus, false) : isBaked(f?.baseStatus, prepared !== null);
    const rec = !onHub && baked ? prepared : null;
    return {
      id,
      label: PROVIDER_LABELS[id] ?? id,
      baked,
      fingerprint: rec?.fingerprint,
      cliVersion: rec?.cliVersion,
      bakedAt: rec?.bakedAt,
      imageRef: rec?.imageRef,
      baseStatus: f?.baseStatus,
      baseStaleReason: f?.baseStaleReason,
      bakeDiff: f?.bakeDiff,
      origin: f?.origin,
      hubUrl: f?.hubUrl,
    };
  });

  return {
    hub: { version, commit, profile: hubProfile(), apiVersion: 'v1' },
    build,
    deploy: deployView(record),
    providers,
    hostCarried: sys?.hostCarried() ?? [],
    boxImage: sys?.boxImage() ?? null,
  };
}

// The page's deploy panel: the non-sensitive fields only (the seam already
// whitelisted them; here we just drop the build `source`, which feeds `build`).
function deployView(record: DeployRecordView | null): {
  provider?: string;
  url?: string;
  publicUrl?: string;
  tunnel?: string;
  autostart?: boolean;
  port?: number;
  bind?: string;
} | null {
  if (!record) return null;
  return {
    provider: record.provider,
    url: record.url,
    publicUrl: record.publicUrl,
    tunnel: record.tunnel,
    autostart: record.autostart,
    port: record.port,
    bind: record.bind,
  };
}
