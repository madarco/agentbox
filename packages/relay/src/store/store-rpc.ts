import type { TenantFilter, TenantScope } from '@agentbox/core';
import type { BoxStatusSnapshot } from '../status-store.js';
import type { BoxRegistration, GitRpcResult, RelayEvent } from '../types.js';
import type { PromptRow, Store } from './store.js';

/**
 * A tiny RPC envelope over the {@link Store} interface, so a federated laptop
 * relay can back its state with a remote (hosted) Store over HTTP. The hosted
 * plane exposes `POST /admin/store` (admin-gated) and applies the op via
 * {@link applyStoreOp}; {@link RemoteStore} is the client that posts these.
 *
 * Generic-but-typed: a single switch keeps the dispatch type-safe (no `any`)
 * and the method names are an explicit allow-list — the endpoint can never
 * invoke an arbitrary property of the store object.
 */
export interface StoreRpcRequest {
  method: string;
  args: unknown[];
}

export interface StoreRpcResponse {
  /** Method return value (already JSON-safe — every Store method returns plain data). */
  result: unknown;
}

/** True when `method` is a dispatchable Store op. */
export function isStoreRpcMethod(method: string): boolean {
  return STORE_RPC_METHODS.has(method);
}

const STORE_RPC_METHODS = new Set<string>([
  'registerBox',
  'getBox',
  'authenticateBox',
  'listBoxes',
  'forgetBox',
  'countBoxes',
  'boxTenant',
  'appendEvent',
  'listEvents',
  'countEvents',
  'setStatus',
  'getStatus',
  'deleteStatus',
  'listStatuses',
  'createPrompt',
  'getPrompt',
  'answerPrompt',
  'listPendingPrompts',
  'setPromptResult',
]);

/** A trailing scope argument; JSON turns an omitted one into null. */
function scopeArg(v: unknown): TenantScope | undefined {
  return (v ?? undefined) as TenantScope | undefined;
}
function filterArg(v: unknown): TenantFilter | undefined {
  return (v ?? undefined) as TenantFilter | undefined;
}

/**
 * Apply a store op by name with typed argument coercion. Throws on unknown
 * method. The trailing scope or filter travels like any other argument: the
 * caller holds the admin token, so it already speaks for every organization.
 */
export function applyStoreOp(store: Store, method: string, args: unknown[]): Promise<unknown> {
  switch (method) {
    case 'registerBox':
      return store.registerBox(args[0] as BoxRegistration, scopeArg(args[1]));
    case 'getBox':
      return store.getBox(args[0] as string, filterArg(args[1]));
    case 'authenticateBox':
      return store.authenticateBox(args[0] as string, filterArg(args[1]));
    case 'listBoxes':
      return store.listBoxes(filterArg(args[0]));
    case 'forgetBox':
      return store.forgetBox(args[0] as string, filterArg(args[1]));
    case 'countBoxes':
      return store.countBoxes(filterArg(args[0]));
    case 'boxTenant':
      return store.boxTenant?.(args[0] as string) ?? Promise.resolve(undefined);
    case 'appendEvent':
      return store.appendEvent(args[0] as Omit<RelayEvent, 'id' | 'receivedAt'>, scopeArg(args[1]));
    case 'listEvents':
      return store.listEvents(
        args[0] as number,
        (args[1] ?? undefined) as string | undefined,
        filterArg(args[2]),
      );
    case 'countEvents':
      return store.countEvents(filterArg(args[0]));
    case 'setStatus':
      return store.setStatus(
        args[0] as string,
        args[1] as string,
        args[2] as number | undefined,
        args[3] as BoxStatusSnapshot,
        scopeArg(args[4]),
      );
    case 'getStatus':
      return store.getStatus(args[0] as string, filterArg(args[1]));
    case 'deleteStatus':
      return store.deleteStatus(args[0] as string, filterArg(args[1]));
    case 'listStatuses':
      return store.listStatuses(filterArg(args[0]));
    case 'createPrompt':
      return store.createPrompt(args[0] as PromptRow, scopeArg(args[1]));
    case 'getPrompt':
      return store.getPrompt(args[0] as string, filterArg(args[1]));
    case 'answerPrompt':
      return store.answerPrompt(
        args[0] as string,
        args[1] as 'y' | 'n',
        (args[2] ?? undefined) as boolean | undefined,
        filterArg(args[3]),
      );
    case 'listPendingPrompts':
      return store.listPendingPrompts(args[0] as string, filterArg(args[1]));
    case 'setPromptResult':
      return store.setPromptResult(args[0] as string, args[1] as GitRpcResult, filterArg(args[2]));
    default:
      throw new Error(`unknown store op: ${method}`);
  }
}
