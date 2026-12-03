// The `github` step of a removal (`(iam)/lib/removal.ts`): the person's
// GitHub App user link is dropped from the hub, and every git account they
// added is deleted. An account from before accounts named who added them is
// hub-wide: it is listed, not deleted, for the remover to judge.
import type { PlannedItem, RemovalStepDef } from '../../(iam)/lib/removal';

export interface GitHubRemovalDeps {
  hasLink(userId: string): Promise<boolean>;
  removeLink(userId: string): Promise<boolean>;
  /** The hub's git accounts, or null when the feature is off here. */
  gitAccounts(): Promise<{ host: string; login: string; addedByUserId?: string }[] | null>;
  removeGitAccount(host: string, login: string): Promise<{ ok: boolean; error?: string }>;
}

export const GITHUB_GRANT_NOTE =
  "GitHub keeps their authorization of the GitHub App until it expires or they revoke it under GitHub Settings > Applications: revoking it needs the App's client secret, which the hub does not hold.";

export function githubRemovalStep(deps: GitHubRemovalDeps): RemovalStepDef {
  return {
    name: 'github',
    title: 'GitHub',
    order: 40,
    notes: [GITHUB_GRANT_NOTE],
    async plan(t) {
      const items: PlannedItem[] = [];
      if (await deps.hasLink(t.userId)) {
        items.push({ id: 'link', label: 'Their GitHub App user link' });
      }
      for (const a of (await deps.gitAccounts()) ?? []) {
        if (a.addedByUserId === t.userId) {
          items.push({
            id: `git:${a.host}/${a.login}`,
            label: `Git account @${a.login} on ${a.host}`,
          });
        } else if (!a.addedByUserId) {
          items.push({
            id: `git:${a.host}/${a.login}`,
            label: `Git account @${a.login} on ${a.host}`,
            skipped:
              'hub-wide: it was added before accounts named who added them; remove it in Settings if it was theirs',
          });
        }
      }
      return items;
    },
    async run(t, item) {
      if (item.id === 'link') {
        return (await deps.removeLink(t.userId))
          ? 'removed from the hub (GitHub keeps the grant, see the note)'
          : 'already gone';
      }
      const rest = item.id.slice('git:'.length);
      const at = rest.indexOf('/');
      const r = await deps.removeGitAccount(rest.slice(0, at), rest.slice(at + 1));
      if (!r.ok) throw new Error(r.error ?? 'could not remove it');
      return 'deleted';
    },
  };
}

/** The hub's own deps. */
export async function hubGitHubRemovalDeps(): Promise<GitHubRemovalDeps> {
  const [{ githubLinks }, relay] = await Promise.all([
    import('./github-service'),
    import('@agentbox/relay'),
  ]);
  const backend = () => {
    const b = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!b) throw new Error('the hub backend is not up');
    return b;
  };
  return {
    hasLink: async (userId) => (await githubLinks().read(userId)) !== null,
    removeLink: (userId) => githubLinks().remove(userId),
    async gitAccounts() {
      const file = relay.activeGitAccountsFile();
      return file ? relay.readGitAccountsSync(file).accounts : null;
    },
    async removeGitAccount(host, login) {
      const r = await backend().removeGitAccount(host, login);
      if (r.ok) return { ok: true };
      return r.code === 'not_found' ? { ok: true } : { ok: false, error: r.error };
    },
  };
}
