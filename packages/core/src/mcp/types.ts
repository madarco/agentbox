import type { TenantScope } from '../tenant.js';
import type { SkillSelection } from '../box-record.js';
import type { MemoryOrigin } from '../history/types.js';
import type { McpServerDef } from './server-def.js';

/** A human approval the MCP server asks for (a `memory_propose`). */
export interface McpApprovalRequest {
  /** The question, one line. */
  message: string;
  /** A second line of context. */
  detail?: string;
  /** Longer text a client may show (the proposed content, truncated). */
  summary?: string;
  /** The approval's command label (`memory_propose` when absent). */
  command?: string;
  /**
   * A human must answer, even for a box with `autoApproveHostActions`: a skill
   * proposal or install, which no box may approve for itself.
   */
  noAutoApprove?: boolean;
  /**
   * A read-only action (a `readOnlyHint: true` MCP tool): the box's
   * `autoApproveSafeHostActions` may answer it.
   */
  safe?: boolean;
  /** Unanswered after this long = no. Default: a day. */
  ttlMs?: number;
  /** Aborted = the caller stopped waiting: the approval is withdrawn as a no. */
  signal?: AbortSignal;
}

/**
 * Which library skills a box's MCP caller may see (hub-skills Phase 7): the
 * same context `skills.get` resolves with, built from the registration only.
 */
export interface McpBoxSkills {
  boxId: string;
  /** The box's repo key, for project bindings. */
  projectKey?: string;
  /** The box's workspace, looked up only when workspace bindings exist. */
  workspaceId?: () => Promise<string | undefined>;
  /** The create flags (`--skills`, `--skip-skills`, `--no-skills`). */
  selection?: SkillSelection;
  /** The box's owner: their own library skills join the team ones. */
  ownerUserId?: string;
}

/**
 * What a box's MCP caller may see and do, built by the relay from the box's
 * registration (docs/agent-history-plan.md, Phase 6). `repoKey` null = the
 * box's repo is unknown, so it sees no sessions and no memory.
 */
export interface McpBoxScope {
  kind: 'box';
  /** The box's organization; the default when absent. */
  tenant?: TenantScope;
  boxId: string;
  boxName: string;
  repoKey: string | null;
  /** Stamped on a memory version the box's proposal creates. */
  origin: MemoryOrigin;
  /**
   * Ask the box's approvals (the relay's prompt mailbox). Resolves when a
   * human answers, or with false at the TTL; callers do not await it.
   */
  approve(req: McpApprovalRequest): Promise<boolean>;
  /** Redact proposed bytes with the host's secret values, as `memory.put` does. */
  redact(bytes: Uint8Array): Promise<Uint8Array>;
  /** Absent on a relay that can't tell (then the box sees no library skills). */
  skills?: McpBoxSkills;
}

/** The hub's MCP server, called by the relay with one JSON-RPC message. */
export type McpBoxHandler = (scope: McpBoxScope, message: unknown) => Promise<unknown>;

/**
 * A library server proxied for a box (`hub` placement, Phase 2; `pc`, Phase 3):
 * one JSON-RPC message in, at most one out. The relay has already checked that
 * the server exists, is enabled and is bound to the box, and aborts `signal` at
 * the server's forward timeout.
 */
export type McpProxyHandler = (
  scope: McpBoxScope,
  def: McpServerDef,
  message: unknown,
  opts: {
    signal: AbortSignal;
    /**
     * Which client connection in the box sent it (one per agent process). Its
     * request ids are its own, so a server shared by several clients keys them
     * by this. Absent from an older box: one client assumed.
     */
    client?: string;
  },
) => Promise<unknown>;

/** What became of a proxied `tools/call`. */
export type McpCallDecision = 'allowed' | 'approved' | 'refused' | 'denied';

/**
 * One audited `tools/call` of a proxied server (`hub` or `pc` placement):
 * never its arguments or result. `why` is the policy rule behind the decision
 * (`McpToolPolicyResult['why']`), `unknown-tool`, or `pc-grant` (the PC's own
 * tool policy refused it).
 */
export interface McpCallAudit {
  server: string;
  tool: string;
  decision: McpCallDecision;
  why: string;
  durationMs: number;
  /** The server failed (transport or upstream), not the tool. */
  error?: string;
}
