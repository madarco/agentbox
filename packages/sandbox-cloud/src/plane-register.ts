/**
 * Register a control-plane cloud box on the hosted plane (not the laptop relay).
 *
 * A classic-cloud box is registered on the laptop's loopback relay (which then
 * runs a CloudBoxPoller to drain its /bridge). A control-plane box instead
 * forwards its /rpc straight to the plane, so it must be registered *on the
 * plane* — with its **origin URL**, which the plane needs to mint a repo-scoped
 * GitHub-App push token (`leaseTokenResult` mints from the registered origin,
 * never from box params). Uses the plane's admin bearer over HTTPS, mirroring
 * `apps/cli/src/control-plane/ensure-repo-installed.ts`.
 */
import { execa } from 'execa';
import type { LlmProxyRecord, SkillSelection, TenantScope } from '@agentbox/core';
import { ownerStampOf } from '@agentbox/core';
import { registrationOrigin } from '@agentbox/sandbox-core';

export interface RegisterBoxWithPlaneArgs {
  controlPlaneUrl: string;
  adminToken: string;
  boxId: string;
  token: string;
  name: string;
  originUrl: string;
  backend: string;
  /**
   * Provider-native sandbox id. Persisted on the plane registration so a PC can
   * adopt the box (`agentbox hub pull`) — the SSH key material is keyed by this
   * id on disk — and a reap can find its custody `boxes/<sandboxId>/` subtree.
   */
  sandboxId?: string;
  /**
   * Registered worktrees (containerPath/branch/sanctionedBranch). The plane's
   * lease gate auto-allows only the box's sanctioned `agentbox/*` branch, and
   * it reads that from the REGISTRATION (host-authoritative), never from box
   * params — without this a control-plane box's `git push` blocks on a human
   * approval that auto-approve should have covered.
   */
  worktrees?: Array<{
    containerPath: string;
    hostMainRepo: string;
    branch: string;
    sanctionedBranch?: string;
    /** This repo's own remote (credential-free) and its key; see `BoxWorktree`. */
    originUrl?: string;
    repoKey?: string;
    /** See `GitWorktreeRecord.listed`. */
    listed?: boolean;
  }>;
  bridgeToken?: string;
  previewUrl?: string;
  previewToken?: string;
  createdAt?: string;
  projectIndex?: number;
  autoApproveHostActions?: boolean;
  autoApproveSafeHostActions?: boolean;
  /** Library skill selection from the create flags (`BoxRecord.skills`). */
  skills?: SkillSelection;
  /** Library MCP server selection from the create flags (`BoxRecord.mcp`). */
  mcp?: SkillSelection;
  /** See `CreateBoxRequest.tenant` in @agentbox/core. */
  tenant?: TenantScope;
  /** See `CreateBoxRequest.ownerUserId` in @agentbox/core. */
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
  /**
   * Public VM IP/host for direct-SSH backends. A PC adopting this box
   * (`agentbox hub adopt`) rebuilds its SSH target from this — the registration
   * is the only thing it has, and asking the provider API would need the box's
   * cloud credentials. Omitted by SDK-reached backends.
   */
  publicHost?: string;
  /** Daytona sandbox class, so a PC adopting the box branches exec/pause right. */
  sandboxClass?: string;
  /** Resolved image/snapshot ref the box booted from. */
  image?: string;
  /** In-box WebProxy port. */
  webPort?: number;
  /** Agent the box was created for, so an adopting PC can relaunch the right one. */
  agent?: string;
  /** Every agent the box runs (`BoxRecord.agents`). */
  agents?: string[];
  /**
   * Named LLM account per agent (`BoxRecord.accounts`). A registration REPLACES
   * the stored one, so a re-register without it would drop the box's accounts.
   */
  accounts?: Record<string, string>;
  /** The hub egress proxy (`BoxRecord.llmProxy`), so an adopting PC keeps it. */
  llmProxy?: LlmProxyRecord;
  /** Custody `projects/<slug>` key linking the box to its seed material. */
  projectSlug?: string;
  /**
   * Host folder the box was seeded from. When it is a real checkout on this
   * machine (not a control box's per-job clone), this machine is stamped as the
   * box's origin machine.
   */
  workspacePath?: string;
  /** Repo key computed by the requesting machine (CreateBoxRequest.repoKey). */
  repoKey?: string;
  /** The PC the box is built for (CreateBoxRequest.requester). */
  requester?: { machineId: string; label?: string; folder?: string };
  /** The multi-repo project a hub built the box for (CreateBoxRequest.projectId). */
  projectId?: string;
}

/** Read the host workspace's `origin` remote URL (the box's push target). */
export async function readGitOriginUrl(workspacePath: string): Promise<string | undefined> {
  const r = await execa('git', ['-C', workspacePath, 'remote', 'get-url', 'origin'], {
    reject: false,
  });
  const url = (r.stdout ?? '').trim();
  return r.exitCode === 0 && url.length > 0 ? url : undefined;
}

/** POST /admin/register-box on the plane with the admin bearer. Throws on non-2xx. */
export async function registerBoxWithPlane(args: RegisterBoxWithPlaneArgs): Promise<void> {
  const url = `${args.controlPlaneUrl.replace(/\/$/, '')}/admin/register-box`;
  const origin = await registrationOrigin({
    originUrl: args.originUrl,
    folder: args.workspacePath,
    repoKey: args.repoKey ?? null,
    requester: args.requester ?? null,
  });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.adminToken}`,
    },
    body: JSON.stringify({
      ...origin,
      boxId: args.boxId,
      token: args.token,
      name: args.name,
      kind: 'cloud',
      backend: args.backend,
      sandboxId: args.sandboxId,
      originUrl: args.originUrl,
      worktrees: args.worktrees,
      bridgeToken: args.bridgeToken,
      previewUrl: args.previewUrl,
      previewToken: args.previewToken,
      createdAt: args.createdAt,
      projectIndex: args.projectIndex,
      autoApproveHostActions: args.autoApproveHostActions,
      autoApproveSafeHostActions: args.autoApproveSafeHostActions,
      ...(args.skills ? { skills: args.skills } : {}),
      ...(args.mcp ? { mcp: args.mcp } : {}),
      ...(args.tenant ? { tenant: args.tenant } : {}),
      ...ownerStampOf(args),
      publicHost: args.publicHost,
      ...(args.sandboxClass ? { sandboxClass: args.sandboxClass } : {}),
      image: args.image,
      webPort: args.webPort,
      agent: args.agent,
      ...(args.agents && args.agents.length > 0 ? { agents: args.agents } : {}),
      ...(args.accounts && Object.keys(args.accounts).length > 0
        ? { accounts: args.accounts }
        : {}),
      ...(args.llmProxy ? { llmProxy: args.llmProxy } : {}),
      projectSlug: args.projectSlug,
      ...(args.projectId ? { projectId: args.projectId } : {}),
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`plane register-box → ${String(res.status)}: ${text}`);
  }
}
