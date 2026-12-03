// The `subscriptions` step of a removal (`(iam)/lib/removal.ts`): every
// account the person owns is deleted from the hub, before any box is touched,
// so no fan-out can renew a login of theirs. Through the hub's own account
// backend (row, secret, custody copies, import mappings, volume, defaults
// naming it), never the relay's custody route, which refuses a device another
// person's copies. Then their custody slot, their choices and the hub-side
// copies of their default logins.
//
// Which accounts are theirs is `accountOwnedBy` as phase 6 defined it: a row
// with no owner is the first owner's. So removing the hub's first owner also
// deletes the owner-less rows and the hub's `default` login backups; the
// preview names them.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { accountOwnedBy, isDefaultAccount, type AccountsFile } from '@agentbox/core';
import type { PlannedItem, RemovalStepDef } from '../../(iam)/lib/removal';

export interface SubscriptionRemovalDeps {
  accounts(): Promise<AccountsFile>;
  removeAccount(
    agent: string,
    id: string,
  ): Promise<{ ok: true } | { ok: false; code: string; error: string }>;
  /** Agents whose `default` login the hub holds a backup of: agent -> backup path. */
  defaultBackups(): Promise<Record<string, string>>;
  /** Custody paths under `prefix`. Null when this hub has no custody store. */
  custodyList(prefix: string): Promise<string[] | null>;
  custodyDelete(path: string): Promise<void>;
  forgetChoices(userId: string): Promise<boolean>;
  /** `STATE_DIR`: `users/<id>/credentials` holds a person's materialized default logins. */
  stateDir: string;
  removeFile(path: string): Promise<void>;
}

/** The row's `createdAt` rides the id: the delete checks it is still that row. */
const account = (agent: string, id: string, createdAt: string): string =>
  `account:${agent}/${id}@${createdAt}`;

export function subscriptionsRemovalStep(deps: SubscriptionRemovalDeps): RemovalStepDef {
  return {
    name: 'subscriptions',
    title: 'Subscriptions',
    order: 20,
    notes: [
      "Deleting a subscription here does not sign it out at the provider (Anthropic, OpenAI, ...): the person's own login stays valid until they sign out there or it expires.",
    ],
    async plan(t) {
      if (!t.firstOwnerId) return [];
      const file = await deps.accounts();
      const items: PlannedItem[] = [];
      for (const row of file.accounts) {
        if (isDefaultAccount(row.id)) continue;
        if (!accountOwnedBy(row, t.userId, t.firstOwnerId)) continue;
        const shown = row.personalDefault
          ? `${row.agent}: ${t.name}'s default login`
          : `${row.agent}/${row.name ?? row.id}${row.ownerUserId ? '' : ' (from before owners)'}`;
        items.push({ id: account(row.agent, row.id, row.createdAt), label: shown });
      }
      if (t.userId === t.firstOwnerId) {
        for (const [agent, path] of Object.entries(await deps.defaultBackups())) {
          items.push({
            id: `default:${agent}`,
            label: `${agent}: the hub's default login (${path}), the first owner's`,
          });
        }
      }
      items.push({ id: 'custody', label: `Custody slot users/${t.userId}/` });
      items.push({ id: 'choices', label: 'Their account choices for new boxes' });
      items.push({ id: 'copies', label: "The hub's copies of their default logins" });
      return items;
    },
    async run(t, item) {
      if (item.id.startsWith('account:')) {
        const rest = item.id.slice('account:'.length);
        const at = rest.indexOf('@');
        const [agent, id] = rest.slice(0, at).split('/') as [string, string];
        const createdAt = rest.slice(at + 1);
        // Forced past the in-use check, so only the very row that was theirs:
        // an id freed and taken again since is someone's new account.
        const row = (await deps.accounts()).accounts.find((a) => a.agent === agent && a.id === id);
        if (!row) return 'already gone';
        if (row.createdAt !== createdAt || !accountOwnedBy(row, t.userId, t.firstOwnerId)) {
          return { skipped: `${agent}/${id} is another account now; left alone` };
        }
        const r = await deps.removeAccount(agent, id);
        if (r.ok) return 'deleted';
        if (r.code === 'not_found') return 'already gone';
        throw new Error(r.error);
      }
      if (item.id.startsWith('default:')) {
        const agent = item.id.slice('default:'.length);
        const path = (await deps.defaultBackups())[agent];
        if (!path) return 'already gone';
        await deps.removeFile(path);
        return `deleted ${path}; a login of the hub machine's own user (outside agentbox) is left as it is`;
      }
      if (item.id === 'custody') {
        const paths = await deps.custodyList(`users/${t.userId}/`);
        if (paths === null) return { skipped: 'this hub keeps no custody' };
        for (const p of paths) await deps.custodyDelete(p);
        return `deleted ${String(paths.length)} entr${paths.length === 1 ? 'y' : 'ies'}`;
      }
      if (item.id === 'choices') {
        return (await deps.forgetChoices(t.userId)) ? 'forgotten' : 'none';
      }
      if (item.id === 'copies') {
        await deps.removeFile(join(deps.stateDir, 'users', t.userId, 'credentials'));
        return 'deleted';
      }
      return { skipped: 'unknown item' };
    },
  };
}

/** `rm -rf` that is fine with a missing path. */
export const removePath = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true });
