/**
 * The create request a staged clone turns into — the second half of
 * `POST /api/v1/boxes/:id/clone`.
 *
 * Pure and separate from the route for the same reason `controlPlaneCreateRequest`
 * is: the interesting part of that route is *which create* it asks for, and a
 * Next route handler is not reachable from a unit test (no `@/` alias at test
 * runtime). Keeping the decision here means the two things that are easy to drop
 * silently — the foreground lane and the resolved `persistent` — are asserted.
 */
import type { CreateBoxInput, PrepareCloneResult } from '../../../lib/boxes/backend-types';

/** The `prepareClone` fields this builder reads. */
export type StagedClone = Extract<PrepareCloneResult, { ok: true }>;

/**
 * `gitIdentity` is the clone requester's (the route's body), never the source
 * box's: the person cloning is the one who will commit. Absent, the create's
 * own precedence applies (the hub default, then the folder's git config).
 */
export function cloneCreateInput(
  prepared: StagedClone,
  gitIdentity?: { name: string; email: string },
): CreateBoxInput {
  return {
    projectId: prepared.projectId,
    provider: prepared.provider,
    // A clone never carries the agent's config volume or credential — the new
    // box onboards fresh either way. What it DOES carry is the agent itself,
    // when that agent is a service: a bot's box is the bot, so an agentless
    // copy of its workspace is a directory rather than a second bot. A TUI
    // agent stays 'none' — there is no identity to reproduce, and the user
    // runs `agentbox claude <box>` when they want one.
    agent: prepared.agent ?? 'none',
    name: prepared.name,
    // FOREGROUND, always. A clone is one caller-initiated action whose caller is
    // blocked on the job stream this route hands back, so it belongs in the
    // ungated lane — exactly where the CLI put it before the create moved behind
    // the API. Without it a clone queues behind background `-i` jobs and can sit
    // there indefinitely while the user watches a spinner.
    foreground: true,
    // Only when the hub HAS an opinion: `prepareClone` returns undefined when
    // neither the request nor the source box said anything, and sending `false`
    // there would override the hub's own `box.persistent`.
    opts: {
      // What the source box was (skills, LLM proxy, accounts, borrowed logins,
      // limits, size…), decided field by field in `clone-carry.ts`. Logins are
      // re-read from the host, never copied from the source box.
      ...prepared.carried,
      // The resolved always-on flag wins over the source's (explicit input).
      ...(prepared.persistent !== undefined ? { persistent: prepared.persistent } : {}),
      // A clone has no human to ask, and `carry:` is a `required` prompt — so
      // without this every clone of a project that declares one is refused. The
      // grant is inherited rather than invented: the source box was approved for
      // this same project's block, which is the rule `resyncCarryFiles` already
      // applies when it re-copies within an existing grant.
      carryYes: true,
      ...(gitIdentity ? { gitIdentity } : {}),
    },
  };
}
