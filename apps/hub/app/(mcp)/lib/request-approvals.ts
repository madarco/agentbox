// Pending project requests as approvals (docs/mcp-servers-plan.md, Phase 4):
// each is parked in the relay's prompt mailbox under the pseudo box id
// `mcp-request:<id>`, tagged with the reporting organization like a create
// job's approval, so the approvals page, the tray and `agentbox` footers list
// it with no code of their own. A yes there is the answer route's approve, a no
// its remembered no; a dismissal leaves the request pending.
import type { McpLibraryStore } from '@agentbox/core';
import type { McpRequestView } from '@agentbox/hub-api';
import type { RelayServerHandle } from '@agentbox/relay';
import { answerMcpRequest, pendingMcpRequests } from './requests';

type Mailbox = Pick<RelayServerHandle, 'prompts' | 'subscribers'>;

export const MCP_REQUEST_BOX_PREFIX = 'mcp-request:';

export interface McpRequestApprovalsDeps {
  store: () => McpLibraryStore | null | undefined;
  log: (line: string) => void;
}

function promptText(v: McpRequestView): { message: string; detail: string } {
  const project = v.projectLabel ? `${v.projectLabel} (${v.project})` : v.project;
  const keys =
    v.secretKeys.length > 0 ? ` Keys to set in the library after: ${v.secretKeys.join(', ')}.` : '';
  const conflict = v.conflict ? ` A yes is refused now: ${v.conflict}.` : '';
  return {
    message: `${project} asks for MCP server ${v.name}`,
    detail: `${v.summary}. From ${v.origin}. Yes adds it to the hub library and binds it to this project's boxes; no is remembered until the request changes.${keys}${conflict}`,
  };
}

export class McpRequestApprovals {
  private mailbox: Mailbox | null = null;
  /** request id -> the prompt id parked for it. */
  private readonly parked = new Map<string, string>();
  /** Prompt ids this class withdrew: their settlement is not an answer. */
  private readonly withdrawn = new Set<string>();
  private syncing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: McpRequestApprovalsDeps) {}

  attach(mailbox: Mailbox): void {
    this.mailbox = mailbox;
    void this.sync();
  }

  /** Park every pending request that has no prompt; withdraw prompts of answered ones. */
  sync(): Promise<void> {
    const run = this.syncing.then(() => this.syncOnce());
    this.syncing = run.catch((err: unknown) => {
      this.deps.log(
        `mcp requests: approvals sync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return this.syncing;
  }

  private async syncOnce(): Promise<void> {
    const mailbox = this.mailbox;
    const store = this.deps.store();
    if (!mailbox || !store) return;
    const pending = await pendingMcpRequests(store);
    const live = new Set(pending.map((p) => p.view.id));
    for (const [reqId, promptId] of this.parked) {
      if (live.has(reqId)) continue;
      this.parked.delete(reqId);
      this.withdrawn.add(promptId);
      if (mailbox.prompts.resolve(promptId, 'n', true)) {
        mailbox.subscribers.broadcast(`${MCP_REQUEST_BOX_PREFIX}${reqId}`, 'prompt-resolved', {
          id: promptId,
        });
      }
    }
    for (const { view, organizationId } of pending) {
      if (this.parked.has(view.id)) continue;
      this.park(mailbox, view, organizationId);
    }
  }

  private park(mailbox: Mailbox, v: McpRequestView, organizationId?: string): void {
    const boxId = `${MCP_REQUEST_BOX_PREFIX}${v.id}`;
    const promptId = `mcp-request-${v.id}`;
    const { message, detail } = promptText(v);
    const ev = {
      id: promptId,
      kind: 'confirm' as const,
      message,
      detail,
      defaultAnswer: 'n' as const,
      context: { command: `mcp request ${v.name}` },
    };
    this.parked.set(v.id, promptId);
    const settled = mailbox.prompts.add(boxId, ev, organizationId ? { organizationId } : {});
    mailbox.subscribers.broadcast(boxId, 'prompt-ask', ev);
    void settled.then(async (r) => {
      if (this.parked.get(v.id) === promptId) this.parked.delete(v.id);
      if (this.withdrawn.delete(promptId) || r.cancelled === true) return;
      const store = this.deps.store();
      if (!store) return;
      try {
        await answerMcpRequest(store, v.id, { approve: r.answer === 'y' });
        this.deps.log(
          `mcp requests: ${v.project} ${v.name} ${r.answer === 'y' ? 'approved' : 'declined'}`,
        );
      } catch (err) {
        this.deps.log(
          `mcp requests: answering ${v.project} ${v.name} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await this.sync();
    });
  }
}
