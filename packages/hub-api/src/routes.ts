// A flat view of the contract: every procedure with its REST method and path
// and its RPC path. The hub's gate and the tests read it, so a public procedure
// cannot be added without the proxy's public list noticing.
import { isContractProcedure, type AnyContractRouter } from '@orpc/contract';
import type { HubApiMeta } from './base.js';

export interface ContractRoute {
  /** `devices.code` */
  name: string;
  method: string;
  /** The REST path under `/api/v1`, e.g. `/devices/{id}`. */
  path: string;
  /** The RPC path under `/api/rpc`, e.g. `/devices/code`. */
  rpcPath: string;
  access: NonNullable<HubApiMeta['access']> | 'gated';
  /** Left out of the published OpenAPI document (`HubApiMeta.unlisted`). */
  unlisted: boolean;
}

export function contractRoutes(router: AnyContractRouter, prefix: string[] = []): ContractRoute[] {
  if (isContractProcedure(router)) {
    const def = router['~orpc'];
    const meta = def.meta as HubApiMeta;
    return [
      {
        name: prefix.join('.'),
        method: def.route.method ?? 'POST',
        path: def.route.path ?? `/${prefix.join('/')}`,
        rpcPath: `/${prefix.join('/')}`,
        access: meta.access ?? 'gated',
        unlisted: meta.unlisted === true,
      },
    ];
  }
  return Object.entries(router).flatMap(([k, child]) =>
    contractRoutes(child as AnyContractRouter, [...prefix, k]),
  );
}
