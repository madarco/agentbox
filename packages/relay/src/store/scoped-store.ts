import type { TenantScope } from '@agentbox/core';
import { boxOwner, BoxOfAnotherOrganizationError } from '../box-tenant.js';
import type { Store } from './store.js';

/**
 * `store` as one organization sees it: every call is made with `scope`,
 * whatever scope or filter the caller names. What a device token gets behind
 * the admin surfaces that take the caller's word for it (`/admin/store`,
 * `/remote/boxes`).
 */
export function scopedStore(store: Store, scope: TenantScope): Store {
  const s: Store = {
    registerBox: async (reg) => {
      const owner = await boxOwner(store, reg.boxId);
      // An upsert by id: never over another organization's box.
      if (owner && owner.organizationId !== scope.organizationId) {
        throw new BoxOfAnotherOrganizationError();
      }
      return store.registerBox(reg, scope);
    },
    getBox: (id) => store.getBox(id, scope),
    authenticateBox: (token) => store.authenticateBox(token, scope),
    listBoxes: () => store.listBoxes(scope),
    forgetBox: (id) => store.forgetBox(id, scope),
    countBoxes: () => store.countBoxes(scope),
    boxTenant: async (id) => {
      const tenant = await store.boxTenant?.(id);
      return tenant?.organizationId === scope.organizationId ? tenant : undefined;
    },
    appendEvent: (input) => store.appendEvent(input, scope),
    listEvents: (since, boxId) => store.listEvents(since, boxId, scope),
    countEvents: () => store.countEvents(scope),
    setStatus: async (id, name, index, status) => {
      const tenant = await store.boxTenant?.(id);
      if (tenant && tenant.organizationId !== scope.organizationId) return;
      return store.setStatus(id, name, index, status, scope);
    },
    getStatus: (id) => store.getStatus(id, scope),
    deleteStatus: (id) => store.deleteStatus(id, scope),
    listStatuses: () => store.listStatuses(scope),
    createPrompt: (row) => store.createPrompt(row, scope),
    getPrompt: (id) => store.getPrompt(id, scope),
    answerPrompt: (id, answer, cancelled) => store.answerPrompt(id, answer, cancelled, scope),
    listPendingPrompts: (id) => store.listPendingPrompts(id, scope),
    setPromptResult: (id, result) => store.setPromptResult(id, result, scope),
  };
  // Left out where the store leaves it out: the routes answer 501 on absence.
  if (store.enqueueCreateJob) s.enqueueCreateJob = (job) => store.enqueueCreateJob!(job, scope);
  if (store.getCreateJob) s.getCreateJob = (id) => store.getCreateJob!(id, scope);
  if (store.listCreateJobs) s.listCreateJobs = (opts) => store.listCreateJobs!(opts, scope);
  return s;
}
