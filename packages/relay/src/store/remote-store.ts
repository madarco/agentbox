import type { TenantFilter, TenantScope } from '@agentbox/core';
import type { BoxStatusSnapshot } from '../status-store.js';
import type { BoxRegistration, GitRpcResult, RelayEvent } from '../types.js';
import type { PromptRow, Store } from './store.js';
import type { StoreRpcResponse } from './store-rpc.js';

/**
 * A {@link Store} backed by a remote hosted control plane over HTTP. A federated
 * laptop relay uses this so its registry / prompts / events / status live
 * centrally (one cross-machine view) while it still executes host-local actions
 * locally. Each method is one admin-bearer `POST /admin/store {method, args}`.
 *
 * `fetch` (Node 20+) is used directly; inject one for tests.
 */
export interface RemoteStoreOptions {
  /** Base URL of the hosted control plane (e.g. https://plane.example.com). */
  baseUrl: string;
  /** Admin bearer for `/admin/store`. */
  adminToken: string;
  fetchImpl?: typeof fetch;
}

export class RemoteStore implements Store {
  private readonly url: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  /** The plane answered that it does not know `boxTenant`. */
  private noBoxTenant = false;

  constructor(opts: RemoteStoreOptions) {
    this.url = `${opts.baseUrl.replace(/\/$/, '')}/admin/store`;
    this.token = opts.adminToken;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async call<R>(method: string, args: unknown[]): Promise<R> {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ method, args }),
    });
    if (!res.ok) {
      throw new Error(`remote store ${method} → ${String(res.status)}`);
    }
    const body = (await res.json()) as StoreRpcResponse;
    return body.result as R;
  }

  registerBox(reg: BoxRegistration, scope?: TenantScope): Promise<void> {
    return this.call('registerBox', [reg, scope]);
  }
  getBox(boxId: string, filter?: TenantFilter): Promise<BoxRegistration | undefined> {
    return this.call<BoxRegistration | null>('getBox', [boxId, filter]).then((r) => r ?? undefined);
  }
  authenticateBox(token: string, filter?: TenantFilter): Promise<BoxRegistration | null> {
    return this.call('authenticateBox', [token, filter]);
  }
  listBoxes(filter?: TenantFilter): Promise<BoxRegistration[]> {
    return this.call('listBoxes', [filter]);
  }
  forgetBox(boxId: string, filter?: TenantFilter): Promise<boolean> {
    return this.call('forgetBox', [boxId, filter]);
  }
  boxTenant(boxId: string): Promise<TenantScope | undefined> {
    if (this.noBoxTenant) return Promise.resolve(undefined);
    return this.call<TenantScope | null>('boxTenant', [boxId]).then(
      (r) => r ?? undefined,
      (err: unknown) => {
        // 400 = an op this plane does not know: one from before organizations.
        if (!(err instanceof Error) || !err.message.endsWith('→ 400')) throw err;
        this.noBoxTenant = true;
        return undefined;
      },
    );
  }
  countBoxes(filter?: TenantFilter): Promise<number> {
    return this.call('countBoxes', [filter]);
  }

  appendEvent(
    input: Omit<RelayEvent, 'id' | 'receivedAt'>,
    scope?: TenantScope,
  ): Promise<RelayEvent> {
    return this.call('appendEvent', [input, scope]);
  }
  listEvents(since: number, boxId?: string, filter?: TenantFilter): Promise<RelayEvent[]> {
    return this.call('listEvents', [since, boxId, filter]);
  }
  countEvents(filter?: TenantFilter): Promise<number> {
    return this.call('countEvents', [filter]);
  }

  setStatus(
    boxId: string,
    name: string,
    projectIndex: number | undefined,
    status: BoxStatusSnapshot,
    scope?: TenantScope,
  ): Promise<void> {
    return this.call('setStatus', [boxId, name, projectIndex, status, scope]);
  }
  getStatus(boxId: string, filter?: TenantFilter): Promise<BoxStatusSnapshot | undefined> {
    return this.call<BoxStatusSnapshot | null>('getStatus', [boxId, filter]).then(
      (r) => r ?? undefined,
    );
  }
  deleteStatus(boxId: string, filter?: TenantFilter): Promise<void> {
    return this.call('deleteStatus', [boxId, filter]);
  }
  listStatuses(
    filter?: TenantFilter,
  ): Promise<Array<{ boxId: string; status: BoxStatusSnapshot }>> {
    return this.call('listStatuses', [filter]);
  }

  createPrompt(row: PromptRow, scope?: TenantScope): Promise<void> {
    return this.call('createPrompt', [row, scope]);
  }
  getPrompt(promptId: string, filter?: TenantFilter): Promise<PromptRow | null> {
    return this.call('getPrompt', [promptId, filter]);
  }
  answerPrompt(
    promptId: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    filter?: TenantFilter,
  ): Promise<boolean> {
    return this.call('answerPrompt', [promptId, answer, cancelled, filter]);
  }
  listPendingPrompts(boxId: string, filter?: TenantFilter): Promise<PromptRow[]> {
    return this.call('listPendingPrompts', [boxId, filter]);
  }
  setPromptResult(promptId: string, result: GitRpcResult, filter?: TenantFilter): Promise<void> {
    return this.call('setPromptResult', [promptId, result, filter]);
  }
}
