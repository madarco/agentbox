import type { BoxesBackend } from '../../app/(boxes)/lib/backend-types';
import type { HostSessionsBackend } from '../../app/(history)/lib/history-host';
import type { AccountBackend, AccountLoginBackend } from '../../app/(subscriptions)/lib/types';
import type { HubSkillsBackend } from '../../app/(skills)/lib/hub-skills';
import type { BoxMcpBackend } from '../../app/(mcp)/lib/box-mcp-backend';
import type { ApprovalsBackend } from '../../app/(approvals)/lib/backend-types';
import type {
  CheckoutBackend,
  MultiRepoProjectsBackend,
  ProjectsBackend,
  RepoProjectsBackend,
} from '../../app/(projects)/lib/backend-types';
import type {
  ManagerBackend,
  TimelineBackend,
  WorkspaceBackend,
} from '../../app/(workspaces)/lib/backend-types';

export type * from '../../app/(workspaces)/lib/backend-types';
// The system domain's types live with it (app/(system)/lib/backend-types.ts).
import type {
  OpenTargetInfo,
  OpenTargetsReport,
  OpenTargets,
  PruneResultView,
  PruneGeneralView,
  CloudOrphanView,
  PruneCloudView,
  PruneView,
  RemoteDockerHostView,
  GitIdentityView,
  GitIdentityBackend,
  GitAccessInstallation,
  GitAccessApp,
  GitAccessView,
  GitAccessBackend,
  GitAccountsListView,
  GitAccountCheckView,
  GitAccountAddView,
  GitAccountRemoveView,
  GitAccountLoginView,
  GitAccountsBackend,
  SystemBackend,
} from '../../app/(system)/lib/backend-types';
export type {
  OpenTargetInfo,
  OpenTargetsReport,
  OpenTargets,
  PruneResultView,
  PruneGeneralView,
  CloudOrphanView,
  PruneCloudView,
  PruneView,
  RemoteDockerHostView,
  GitIdentityView,
  GitIdentityBackend,
  GitAccessInstallation,
  GitAccessApp,
  GitAccessView,
  GitAccessBackend,
  GitAccountsListView,
  GitAccountCheckView,
  GitAccountAddView,
  GitAccountRemoveView,
  GitAccountLoginView,
  GitAccountsBackend,
};

import type { RemovalSlice } from '../../app/(iam)/lib/removal';
export type * from '../../app/(boxes)/lib/backend-types';
export type * from '../../app/(projects)/lib/backend-types';

// The host-facing backend. Assembled in lib/hub-backend.ts (Node-only, imports
// the sandbox/relay toolchain) and constructed by the custom server, which sets
// it on `globalThis.__AGENTBOX_HUB_BACKEND`. Next server code (source.ts,
// the procedures) reaches it ONLY through that global, so the heavy Node/docker
// packages never enter Next's bundle. This is a pure-type module (no runtime
// imports) so both the implementation and the ambient global can share it.
export interface HubBackend
  extends
    BoxesBackend,
    WorkspaceBackend,
    ManagerBackend,
    TimelineBackend,
    CheckoutBackend,
    ProjectsBackend,
    MultiRepoProjectsBackend,
    RepoProjectsBackend,
    AccountBackend,
    AccountLoginBackend,
    SystemBackend,
    HubSkillsBackend,
    BoxMcpBackend,
    ApprovalsBackend,
    HostSessionsBackend,
    RemovalSlice {}

export type AccountResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'invalid_request' | 'not_found' | 'conflict' | 'forbidden'; error: string };
