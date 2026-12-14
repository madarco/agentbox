// The hub's one GitHub link store, and the resolver every git and gh spawn of
// this process asks (see `@agentbox/relay`'s github-credentials). Kept on
// `globalThis` so the Next routes and the hub server share one instance, and
// with it one in-memory device sign-in per person.
import {
  GitHubAppLeaser,
  GitHubCredentials,
  githubAppHost,
  installGitHubCredentials,
  loadGitHubAppConfig,
  type GitHubAppConfig,
} from '@agentbox/relay/control-plane';
import { hasUsers, userNames } from '../../(iam)/lib/people';
import { GitHubLinks } from './github-link';

const SLOT = Symbol.for('agentbox.hub.githubLinks');
type Slot = { [SLOT]?: GitHubLinks };

export function githubLinks(): GitHubLinks {
  const g = globalThis as Slot;
  g[SLOT] ??= new GitHubLinks({ app: () => loadGitHubAppConfig() });
  return g[SLOT];
}

/**
 * Build the resolver for this hub. Exported for tests; the server installs it
 * with {@link installHubGitHubCredentials}.
 */
export function hubGitHubCredentials(
  app: GitHubAppConfig | null,
  deps: { hasUsers?: () => boolean; links?: GitHubLinks } = {},
): GitHubCredentials {
  const links = deps.links ?? githubLinks();
  return new GitHubCredentials({
    leaser: app ? new GitHubAppLeaser(app) : null,
    appHost: app ? githubAppHost(app) : 'github.com',
    hasUsers: deps.hasUsers ?? hasUsers,
    userLink: async (userId) => {
      const rec = await links.read(userId);
      if (!rec) return null;
      const token = await links.accessToken(userId).catch(() => null);
      return { login: rec.login, ...(token ? { token } : {}) };
    },
    userName: async (userId) => (await userNames([userId])).get(userId) ?? null,
    // Built after this resolver, so read at call time.
    adoptOwner: async (ref) =>
      (await globalThis.__AGENTBOX_HUB_BACKEND?.adoptGitAccountOwner?.(ref)) ?? { adopted: false },
  });
}

/**
 * Turn the resolver on for this process: a control box (`hub expose`, a deployed
 * hub). A hub without users and without an App then behaves exactly as before
 * (accounts, then the default credential), so this is safe to install on every
 * control box. Returns what it decided, for the boot log.
 */
export function installHubGitHubCredentials(isControlBox: boolean): string {
  if (!isControlBox) {
    installGitHubCredentials(null);
    return 'off';
  }
  const app = loadGitHubAppConfig();
  installGitHubCredentials(hubGitHubCredentials(app));
  return app
    ? `GitHub App ${app.appId} (${githubAppHost(app)})${app.clientId ? ', user links on' : ', no client id: user links off'}`
    : 'no GitHub App';
}
