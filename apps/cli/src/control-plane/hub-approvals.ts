/**
 * `hub approvals list|answer` across every hub this machine works with: the
 * configured hub, plus this machine's own hub when a control box elsewhere is
 * configured (a vz box raises its approvals on the hub that owns it, which is
 * not the control box). docs/plans/local-hub-exception-plan.md, Phase 2.
 */
import { HubApiError, type HubApiApproval } from './hub-api-client.js';
import { hubHeading, type HubClientEntry, type HubName } from './hub-targets.js';

/** One hub's pending approvals, or why they could not be read. */
export interface HubApprovals {
  hub: { name: HubName; url: string };
  active: boolean;
  approvals: HubApiApproval[];
  /** Box id to box name, for the listing. */
  names: Map<string, string>;
  /** Present (possibly `undefined`: no client) when the hub could not be read. */
  error?: unknown;
}

/**
 * Every hub's pending approvals, asked in parallel. An inactive local hub that
 * owns no boxes here and does not answer is left out: it has nothing pending.
 */
export async function listApprovalsPerHub(
  hubs: readonly HubClientEntry[],
): Promise<HubApprovals[]> {
  const results = await Promise.all(
    hubs.map(async (h): Promise<HubApprovals | null> => {
      const base = { hub: { name: h.name, url: h.url }, active: h.active };
      const failed = (error: unknown): HubApprovals | null =>
        h.active || h.owns ? { ...base, approvals: [], names: new Map(), error } : null;
      if (!h.client) return failed(undefined);
      try {
        // One call returns every pending approval; the box list once for names.
        const [approvals, boxes] = await Promise.all([
          h.client.listApprovals(),
          h.client.listBoxes().catch(() => []),
        ]);
        return { ...base, approvals, names: new Map(boxes.map((b) => [b.id, b.name ?? b.task])) };
      } catch (err) {
        return failed(err);
      }
    }),
  );
  return results.filter((r): r is HubApprovals => r !== null);
}

function approvalLines(r: HubApprovals): string[] {
  return r.approvals.map((a) => `${a.id}  [${r.names.get(a.boxId) ?? a.boxId}]  ${a.message}`);
}

/**
 * The text `hub approvals list` prints. One hub: its lines, as before there were
 * two. Several: a section per hub, headed `This Mac` / `Control box <host>`.
 * Empty string when there is nothing pending anywhere.
 */
export function renderApprovals(results: readonly HubApprovals[]): string {
  const failed = (r: HubApprovals): boolean => 'error' in r;
  if (results.length <= 1) return results[0] ? approvalLines(results[0]).join('\n') : '';
  if (results.every((r) => !failed(r) && r.approvals.length === 0)) return '';
  return results
    .map((r) => {
      const why = r.error instanceof Error ? `: ${r.error.message}` : '';
      const body = failed(r)
        ? `  (unreachable${why})`
        : r.approvals.length === 0
          ? '  (none)'
          : approvalLines(r)
              .map((l) => `  ${l}`)
              .join('\n');
      return `${hubHeading(r.hub)}\n${body}`;
    })
    .join('\n\n');
}

/**
 * `--json`: the flat approval array. With more than one hub each approval also
 * carries `hub` (`local` | `remote`), so `answer` and scripts can tell them apart.
 */
export function approvalsJson(results: readonly HubApprovals[]): unknown[] {
  if (results.length <= 1) return results[0]?.approvals ?? [];
  return results.flatMap((r) => r.approvals.map((a) => ({ ...a, hub: r.hub.name })));
}

/**
 * Answer `id` on the hub that holds it: the configured hub first, then this
 * machine's. Null when no hub has it. A failure other than `not_found` on the
 * configured hub is thrown; on the local hub it means the hub is not up, so it
 * holds nothing.
 */
export async function answerOnHoldingHub(
  hubs: readonly HubClientEntry[],
  id: string,
  answer: 'y' | 'n',
): Promise<{ hub: HubClientEntry; opened: string | undefined } | null> {
  for (const hub of hubs) {
    if (!hub.client) continue;
    try {
      const opened = await hub.client.answerApprovalOpeningLinks(id, answer);
      return { hub, opened };
    } catch (err) {
      if (err instanceof HubApiError && err.code === 'not_found') continue;
      if (hub.active) throw err;
    }
  }
  return null;
}
